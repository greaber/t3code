use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use t3_link_proto::frame::{FrameError, MAX_FRAME_BYTES, read_frame, write_frame, write_json_frame};
use t3_link_proto::priority::{StreamPriority, classify_rpc_tag};
use t3_link_proto::rpc::{
    DEFAULT_FRAME_PART_BYTES, FramePartJoiner, PONG_JSON, RpcEnvelope, parse_envelopes,
    rewrite_envelope_id, split_frame_parts, synthetic_failure_exit, synthetic_queued_command_exit,
};
use t3_link_proto::wire::StreamOpen;
use t3_link_store::ClusterStore;
use t3_link_transport::mux::{MuxRecvStream, MuxSendStream, MuxSession};
use tokio::sync::{Mutex, mpsc};

use crate::local_t3::LocalT3Bridge;

/// Spoke/hub-side handler for a single independent `StreamOpen::RpcStream`.
/// Reads the initial Effect RPC `Request` frame, runs it against local `t3 serve`,
/// streams `Chunk` + final `Exit` envelopes back on the same dedicated QUIC stream,
/// and forwards any `Ack` / `Interrupt` frames arriving from the caller.
pub async fn handle_inbound_rpc_stream(
    local_t3: Option<&LocalT3Bridge>,
    store: Option<&ClusterStore>,
    node_id: &str,
    rpc_tag: &str,
    priority: StreamPriority,
    ws_query: Option<&str>,
    mut send: MuxSendStream,
    mut recv: MuxRecvStream,
) {
    send.set_priority(priority);
    let req_bytes = match read_frame(&mut recv).await {
        Ok(b) => b,
        Err(_) => return,
    };
    let req_val: Value = match serde_json::from_slice(&req_bytes) {
        Ok(v) => v,
        Err(_) => return,
    };
    let orig_id = req_val
        .get("id")
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .unwrap_or_else(|| "0".to_owned());

    let Some(bridge) = local_t3 else {
        let err = synthetic_failure_exit(
            &orig_id,
            "NoLocalBackend",
            &format!("node '{node_id}' has no local t3 serve configured"),
        );
        let _ = write_json_frame(&mut send, &err, false).await;
        let _ = send.finish_stream().await;
        return;
    };

    let mut sub = match bridge.start_request(&req_val, ws_query).await {
        Ok(s) => s,
        Err(err) => {
            let exit = synthetic_failure_exit(
                &orig_id,
                "LocalBackendUnavailable",
                &format!("failed to reach local t3 serve on '{node_id}': {err}"),
            );
            let _ = write_json_frame(&mut send, &exit, false).await;
            let _ = send.finish_stream().await;
            return;
        }
    };

    let thread_id_for_cache = extract_thread_id(rpc_tag, req_val.get("payload"));

    loop {
        tokio::select! {
            maybe_resp = sub.rx.recv() => {
                let Some(resp) = maybe_resp else { break; };
                let restored = rewrite_envelope_id(&resp, &orig_id);
                if let Some(st) = store {
                    maybe_cache_rpc_response(st, node_id, rpc_tag, thread_id_for_cache.as_deref(), &restored);
                }
                let is_exit = restored.get("_tag").and_then(Value::as_str) == Some("Exit")
                    || restored.get("_tag").and_then(Value::as_str) == Some("Defect");
                let Ok(bytes) = serde_json::to_vec(&restored) else { break; };
                if write_frame(&mut send, &bytes, true).await.is_err() {
                    sub.interrupt().await;
                    return;
                }
                if is_exit {
                    break;
                }
            }
            inbound = read_frame(&mut recv) => {
                match inbound {
                    Ok(bytes) => {
                        if let Ok(ctrl) = serde_json::from_slice::<Value>(&bytes) {
                            let tag = ctrl.get("_tag").and_then(Value::as_str);
                            if tag == Some("Interrupt") {
                                sub.interrupt().await;
                                let _ = send.finish_stream().await;
                                return;
                            }
                            let _ = sub.send_control(&ctrl).await;
                        }
                    }
                    Err(FrameError::Eof) => {
                        // Caller finished its half after sending a unary Request; keep streaming reply.
                        break;
                    }
                    Err(_) => {
                        sub.interrupt().await;
                        return;
                    }
                }
            }
        }
    }

    // If caller half-closed after sending a unary request, finish draining remaining response frames.
    while let Some(resp) = sub.rx.recv().await {
        let restored = rewrite_envelope_id(&resp, &orig_id);
        if let Some(st) = store {
            maybe_cache_rpc_response(st, node_id, rpc_tag, thread_id_for_cache.as_deref(), &restored);
        }
        let is_exit = restored.get("_tag").and_then(Value::as_str) == Some("Exit")
            || restored.get("_tag").and_then(Value::as_str) == Some("Defect");
        let Ok(bytes) = serde_json::to_vec(&restored) else {
            break;
        };
        if write_frame(&mut send, &bytes, true).await.is_err() {
            break;
        }
        if is_exit {
            break;
        }
    }
    let _ = send.finish_stream().await;
}

/// Abstracts where a local client WebSocket sends each independent RPC request:
/// either directly to local `t3 serve` (MacBook / hub loopback fast-path) or over a `MuxSession`.
pub enum RpcTarget {
    Local(LocalT3Bridge),
    Remote {
        session: Option<MuxSession>,
        target_node: String,
    },
}

/// Accepts an Effect RPC WebSocket on `127.0.0.1` (from Electron / web / Android) and demultiplexes
/// every `Request` onto its **own prioritized QUIC bidirectional stream**—completely eliminating
/// head-of-line blocking under packet loss while keeping the local WS open across WAN blips.
pub async fn serve_client_ws_demux<F>(
    socket: WebSocket,
    target_node: String,
    ws_query: Option<String>,
    store: Option<ClusterStore>,
    resolve_target: F,
) where
    F: Fn(&str) -> RpcTarget + Send + Sync + 'static,
{
    let use_frame_parts = ws_query
        .as_deref()
        .is_some_and(|q| q.split('&').any(|p| p == "frameParts=1"));
    let resolve_target = Arc::new(resolve_target);
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(512);

    let writer_task = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if use_frame_parts && text.len() > DEFAULT_FRAME_PART_BYTES {
                for part in split_frame_parts(&text, DEFAULT_FRAME_PART_BYTES) {
                    if ws_sink.send(Message::Text(part.into())).await.is_err() {
                        return;
                    }
                }
            } else if ws_sink.send(Message::Text(text.into())).await.is_err() {
                return;
            }
        }
    });

    // Maps active client `request_id` -> control sender carrying `Ack` / `Interrupt` frames
    // directly to that request's dedicated QUIC stream task.
    let active_streams: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut joiner = FramePartJoiner::new(MAX_FRAME_BYTES);

    while let Some(item) = ws_stream.next().await {
        let Ok(msg) = item else { break };
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
        };
        let whole = match joiner.push(&text) {
            Ok(Some(w)) => w,
            Ok(None) => continue,
            Err(_) => break,
        };
        let Ok(envelopes) = parse_envelopes(&whole) else {
            continue;
        };

        for env in envelopes {
            match env {
                // Answer pings on loopback so slow bulk WAN traffic or brief loss never triggers
                // false 2.5s dead-socket reconnect loops in client-runtime.
                RpcEnvelope::Ping => {
                    let _ = out_tx.try_send(PONG_JSON.to_owned());
                }
                RpcEnvelope::Pong => {}
                RpcEnvelope::Ack { request_id, raw } => {
                    let tx = active_streams.lock().await.get(&request_id).cloned();
                    if let Some(tx) = tx {
                        let _ = tx.try_send(raw);
                    }
                }
                RpcEnvelope::Interrupt { request_id, raw } => {
                    let tx = active_streams.lock().await.remove(&request_id);
                    if let Some(tx) = tx {
                        let _ = tx.try_send(raw);
                    }
                }
                RpcEnvelope::Request {
                    id,
                    tag,
                    command_id,
                    raw,
                } => {
                    let (ctrl_tx, ctrl_rx) = mpsc::channel::<Value>(64);
                    active_streams.lock().await.insert(id.clone(), ctrl_tx);

                    let out_tx = out_tx.clone();
                    let active_streams = Arc::clone(&active_streams);
                    let store = store.clone();
                    let ws_query = ws_query.clone();
                    let target = resolve_target(&target_node);
                    let node_label = target_node.clone();

                    tokio::spawn(async move {
                        run_single_client_rpc(
                            target,
                            &node_label,
                            &id,
                            &tag,
                            command_id.as_deref(),
                            raw,
                            ws_query.as_deref(),
                            store.as_ref(),
                            ctrl_rx,
                            &out_tx,
                        )
                        .await;
                        active_streams.lock().await.remove(&id);
                    });
                }
                _ => {}
            }
        }
    }

    // Interrupt any remaining subscriptions when the local client disconnects.
    let remaining: Vec<(String, mpsc::Sender<Value>)> =
        active_streams.lock().await.drain().collect();
    for (req_id, tx) in remaining {
        let _ = tx.try_send(serde_json::json!({
            "_tag": "Interrupt",
            "requestId": req_id,
        }));
    }
    drop(out_tx);
    let _ = writer_task.await;
}

#[allow(clippy::too_many_arguments)]
async fn run_single_client_rpc(
    target: RpcTarget,
    node_label: &str,
    req_id: &str,
    rpc_tag: &str,
    command_id: Option<&str>,
    raw_request: Value,
    ws_query: Option<&str>,
    store: Option<&ClusterStore>,
    mut ctrl_rx: mpsc::Receiver<Value>,
    out_tx: &mpsc::Sender<String>,
) {
    let thread_id_for_cache = extract_thread_id(rpc_tag, raw_request.get("payload"));

    match target {
        RpcTarget::Local(bridge) => {
            let mut sub = match bridge.start_request(&raw_request, ws_query).await {
                Ok(s) => s,
                Err(err) => {
                    send_offline_or_error(
                        store,
                        node_label,
                        req_id,
                        rpc_tag,
                        command_id,
                        &raw_request,
                        thread_id_for_cache.as_deref(),
                        &format!("local backend unavailable: {err}"),
                        out_tx,
                    )
                    .await;
                    return;
                }
            };
            loop {
                tokio::select! {
                    maybe_resp = sub.rx.recv() => {
                        let Some(resp) = maybe_resp else { break; };
                        let restored = rewrite_envelope_id(&resp, req_id);
                        if let Some(st) = store {
                            maybe_cache_rpc_response(st, node_label, rpc_tag, thread_id_for_cache.as_deref(), &restored);
                        }
                        let is_exit = restored.get("_tag").and_then(Value::as_str) == Some("Exit");
                        if let Ok(text) = serde_json::to_string(&restored)
                            && out_tx.send(text).await.is_err()
                        {
                            sub.interrupt().await;
                            return;
                        }
                        if is_exit {
                            break;
                        }
                    }
                    maybe_ctrl = ctrl_rx.recv() => {
                        let Some(ctrl) = maybe_ctrl else { break; };
                        if ctrl.get("_tag").and_then(Value::as_str) == Some("Interrupt") {
                            sub.interrupt().await;
                            break;
                        }
                        let _ = sub.send_control(&ctrl).await;
                    }
                }
            }
        }
        RpcTarget::Remote {
            session: None,
            target_node,
        } => {
            send_offline_or_error(
                store,
                &target_node,
                req_id,
                rpc_tag,
                command_id,
                &raw_request,
                thread_id_for_cache.as_deref(),
                &format!("hub temporarily unreachable for node '{target_node}'"),
                out_tx,
            )
            .await;
        }
        RpcTarget::Remote {
            session: Some(session),
            target_node,
        } => {
            let priority = classify_rpc_tag(rpc_tag);
            let (mut send, mut recv) = match session.open_bi(priority).await {
                Ok(pair) => pair,
                Err(err) => {
                    send_offline_or_error(
                        store,
                        &target_node,
                        req_id,
                        rpc_tag,
                        command_id,
                        &raw_request,
                        thread_id_for_cache.as_deref(),
                        &format!("failed to open stream to '{target_node}': {err}"),
                        out_tx,
                    )
                    .await;
                    return;
                }
            };
            let open = StreamOpen::RpcStream {
                target_node: target_node.clone(),
                rpc_tag: rpc_tag.to_owned(),
                priority,
                command_id: command_id.map(str::to_owned),
                ws_query: ws_query.map(str::to_owned),
            };
            let req_bytes = match serde_json::to_vec(&raw_request) {
                Ok(b) => b,
                Err(_) => return,
            };
            if write_json_frame(&mut send, &open, false).await.is_err()
                || write_frame(&mut send, &req_bytes, true).await.is_err()
            {
                send_offline_or_error(
                    store,
                    &target_node,
                    req_id,
                    rpc_tag,
                    command_id,
                    &raw_request,
                    thread_id_for_cache.as_deref(),
                    &format!("stream write failed targeting '{target_node}'"),
                    out_tx,
                )
                .await;
                return;
            }

            let forward_ctrl = tokio::spawn(async move {
                while let Some(ctrl) = ctrl_rx.recv().await {
                    let is_interrupt =
                        ctrl.get("_tag").and_then(Value::as_str) == Some("Interrupt");
                    if let Ok(bytes) = serde_json::to_vec(&ctrl)
                        && write_frame(&mut send, &bytes, false).await.is_err()
                    {
                        break;
                    }
                    if is_interrupt {
                        break;
                    }
                }
                let _ = send.finish_stream().await;
            });

            while let Ok(bytes) = read_frame(&mut recv).await {
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(st) = store {
                        maybe_cache_rpc_response(
                            st,
                            &target_node,
                            rpc_tag,
                            thread_id_for_cache.as_deref(),
                            &val,
                        );
                    }
                    let is_exit = val.get("_tag").and_then(Value::as_str) == Some("Exit")
                        || val.get("_tag").and_then(Value::as_str) == Some("Defect");
                    if let Ok(text) = String::from_utf8(bytes)
                        && out_tx.send(text).await.is_err()
                    {
                        break;
                    }
                    if is_exit {
                        break;
                    }
                }
            }
            forward_ctrl.abort();
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_offline_or_error(
    store: Option<&ClusterStore>,
    target_node: &str,
    req_id: &str,
    rpc_tag: &str,
    command_id: Option<&str>,
    raw_request: &Value,
    thread_id: Option<&str>,
    reason: &str,
    out_tx: &mpsc::Sender<String>,
) {
    if let (Some(st), Some(cid)) = (store, command_id)
        && let Ok(env_json) = serde_json::to_string(raw_request)
        && st.enqueue_outbox(cid, target_node, rpc_tag, &env_json).is_ok()
    {
        let queued = synthetic_queued_command_exit(req_id, cid, target_node);
        if let Ok(text) = serde_json::to_string(&queued) {
            let _ = out_tx.send(text).await;
        }
        return;
    }

    if let Some(st) = store
        && let Some(cached) = try_cached_rpc_response(st, target_node, rpc_tag, thread_id, req_id)
        && let Ok(text) = serde_json::to_string(&cached)
    {
        let _ = out_tx.send(text).await;
        return;
    }

    let exit = synthetic_failure_exit(req_id, "NodeAsleep", reason);
    if let Ok(text) = serde_json::to_string(&exit) {
        let _ = out_tx.send(text).await;
    }
}

pub fn extract_thread_id(rpc_tag: &str, payload: Option<&Value>) -> Option<String> {
    if rpc_tag != "orchestration.getThreadProjection" && rpc_tag != "orchestration.subscribeThread" {
        return None;
    }
    payload?
        .as_object()?
        .get("threadId")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

pub fn maybe_cache_rpc_response(
    store: &ClusterStore,
    node_id: &str,
    rpc_tag: &str,
    thread_id: Option<&str>,
    envelope: &Value,
) {
    let tag = envelope.get("_tag").and_then(Value::as_str);
    if rpc_tag == "orchestration.subscribeShell" && tag == Some("Chunk") {
        // Only cache full shell snapshots — never overwrite the snapshot with a single delta chunk.
        let has_snapshot = envelope
            .get("values")
            .and_then(Value::as_array)
            .is_some_and(|vals| {
                vals.iter()
                    .any(|item| item.get("kind").and_then(Value::as_str) == Some("snapshot"))
            });
        if has_snapshot && let Ok(json) = serde_json::to_string(envelope) {
            let _ = store.save_shell_snapshot(node_id, &json);
        }
    } else if rpc_tag == "orchestration.getThreadProjection" && tag == Some("Exit") {
        let is_ok = envelope
            .get("exit")
            .and_then(|e| e.get("_tag"))
            .and_then(Value::as_str)
            == Some("Success");
        if is_ok
            && let Some(tid) = thread_id
            && let Ok(json) = serde_json::to_string(envelope)
        {
            let _ = store.save_thread_snapshot(node_id, tid, &json);
        }
    } else if rpc_tag == "orchestration.subscribeThread" && tag == Some("Chunk") {
        if let Some(tid) = thread_id
            && let Some(values) = envelope.get("values").and_then(Value::as_array)
        {
            for item in values {
                if item.get("kind").and_then(Value::as_str) == Some("snapshot")
                    && let Some(proj) = item.get("projection")
                {
                    let wrapped = serde_json::json!({
                        "_tag": "Exit",
                        "requestId": "0",
                        "exit": { "_tag": "Success", "value": proj }
                    });
                    if let Ok(json) = serde_json::to_string(&wrapped) {
                        let _ = store.save_thread_snapshot(node_id, tid, &json);
                    }
                }
            }
        }
    }
}

pub fn try_cached_rpc_response(
    store: &ClusterStore,
    node_id: &str,
    rpc_tag: &str,
    thread_id: Option<&str>,
    req_id: &str,
) -> Option<Value> {
    if rpc_tag == "orchestration.subscribeShell" {
        let cached_json = store.get_shell_snapshot(node_id).ok().flatten()?.0;
        let parsed: Value = serde_json::from_str(&cached_json).ok()?;
        return Some(rewrite_envelope_id(&parsed, req_id));
    }
    if rpc_tag == "orchestration.getThreadProjection" {
        let tid = thread_id?;
        let cached_json = store.get_thread_snapshot(node_id, tid).ok().flatten()?.0;
        let parsed: Value = serde_json::from_str(&cached_json).ok()?;
        return Some(rewrite_envelope_id(&parsed, req_id));
    }
    if rpc_tag == "orchestration.subscribeThread" {
        let tid = thread_id?;
        let cached_json = store.get_thread_snapshot(node_id, tid).ok().flatten()?.0;
        let parsed: Value = serde_json::from_str(&cached_json).ok()?;
        let projection = parsed
            .get("exit")
            .and_then(|e| e.get("value"))
            .cloned()
            .unwrap_or(parsed);
        let seq = projection
            .get("snapshotSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        return Some(serde_json::json!({
            "_tag": "Chunk",
            "requestId": req_id,
            "values": [
                {
                    "kind": "snapshot",
                    "snapshotSequence": seq,
                    "projection": projection,
                },
                {
                    "kind": "synchronized"
                }
            ]
        }));
    }
    None
}

/// Replays one persisted outbox command envelope over `session` targeting `target_node`.
pub async fn replay_outbox_over_mux(
    session: &MuxSession,
    target_node: &str,
    rpc_tag: &str,
    command_id: &str,
    envelope_json: &str,
) -> anyhow::Result<()> {
    let (mut send, mut recv) = session.open_bi(StreamPriority::Interactive).await?;
    let open = StreamOpen::RpcStream {
        target_node: target_node.to_owned(),
        rpc_tag: rpc_tag.to_owned(),
        priority: StreamPriority::Interactive,
        command_id: Some(command_id.to_owned()),
        ws_query: None,
    };
    write_json_frame(&mut send, &open, false).await?;
    write_frame(&mut send, envelope_json.as_bytes(), true).await?;
    send.finish_stream().await?;

    let resp_bytes = read_frame(&mut recv).await?;
    let resp: Value = serde_json::from_slice(&resp_bytes)?;
    let ok = resp
        .get("exit")
        .and_then(|e| e.get("_tag"))
        .and_then(Value::as_str)
        == Some("Success");
    if ok {
        Ok(())
    } else {
        anyhow::bail!("remote rejected replayed command '{command_id}': {resp}")
    }
}
