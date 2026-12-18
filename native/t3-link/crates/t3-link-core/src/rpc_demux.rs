use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use t3_link_proto::frame::{FrameError, MAX_FRAME_BYTES, read_frame, write_frame, write_json_frame};
use t3_link_proto::priority::{StreamPriority, classify_rpc_tag};
use t3_link_proto::rpc::{
    DEFAULT_FRAME_PART_BYTES, FramePartJoiner, PONG_JSON, RpcEnvelope, is_streaming_rpc_tag,
    parse_envelopes, rewrite_envelope_id, split_frame_parts, synthetic_failure_exit,
    synthetic_queued_command_exit,
};
use t3_link_proto::wire::StreamOpen;
use t3_link_store::{ClusterStore, store::SnapshotWriter};
use t3_link_transport::mux::{MuxRecvStream, MuxSendStream, MuxSession};
use tokio::sync::{Mutex, mpsc};

use crate::local_t3::LocalT3Bridge;
use crate::mirror::{cache_shell_chunk, extract_shell_snapshot, extract_thread_projection};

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

    let cache = store.map(ClusterStore::snapshot_writer);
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
                if let Some(st) = cache {
                    cache_incoming_response(st, node_id, rpc_tag, thread_id_for_cache.as_deref(), &restored);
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
        if let Some(st) = cache {
            cache_incoming_response(
                st,
                node_id,
                rpc_tag,
                thread_id_for_cache.as_deref(),
                &restored,
            );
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
    let cache = store.map(ClusterStore::snapshot_writer);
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
                        let Some(resp) = maybe_resp else {
                            send_subscription_loss(rpc_tag, req_id, out_tx).await;
                            break;
                        };
                        let restored = rewrite_envelope_id(&resp, req_id);
                        if let Some(st) = cache {
                            cache_incoming_response(st, node_label, rpc_tag, thread_id_for_cache.as_deref(), &restored);
                        }
                        let is_exit = matches!(restored["_tag"].as_str(), Some("Exit" | "Defect"));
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
                    &format!("stream write failed targeting '{target_node}'"),
                    out_tx,
                )
                .await;
                return;
            }

            let forward_ctrl = async {
                forward_controls(&mut send, &mut ctrl_rx).await;
                let _ = send.finish_stream().await;
            };

            tokio::select! {
                biased;
                _ = forward_ctrl => {}
                _ = forward_remote_responses(
                    &mut recv, cache, &target_node, rpc_tag,
                    thread_id_for_cache.as_deref(), req_id, out_tx,
                ) => {}
            }
        }
    }
}

async fn forward_controls(
    send: &mut (impl tokio::io::AsyncWrite + Unpin),
    ctrl_rx: &mut mpsc::Receiver<Value>,
) {
    // The peer may finish reading immediately after writing its last chunk and
    // Exit. A late Ack can fail while valid replies are still buffered.
    let mut writable = true;
    while let Some(ctrl) = ctrl_rx.recv().await {
        if writable {
            writable = write_json_frame(send, &ctrl, false).await.is_ok();
        }
        if ctrl["_tag"] == "Interrupt" {
            break;
        }
    }
}

async fn send_subscription_loss(rpc_tag: &str, req_id: &str, out_tx: &mpsc::Sender<String>) {
    if is_streaming_rpc_tag(rpc_tag)
        || matches!(
            rpc_tag,
            "orchestration.syncThreads" | "subscribeServerConfig"
        )
    {
        let exit = synthetic_failure_exit(
            req_id,
            "UpstreamDisconnected",
            "Upstream subscription disconnected",
        );
        let _ = out_tx.send(exit.to_string()).await;
    }
}

// Older hubs fused their offline snapshot and completion marker. The server emits
// completion on a separate pull, after the initial snapshot has been acknowledged.
fn mark_legacy_cached_chunk(rpc_tag: &str, envelope: &mut Value) -> bool {
    if envelope["_tag"] != "Chunk" {
        return false;
    }
    let Some(items) = envelope["values"].as_array_mut() else {
        return false;
    };
    let [snapshot, marker] = items.as_slice() else {
        return false;
    };
    if snapshot["kind"] != "snapshot" || marker["kind"] != "synchronized" {
        return false;
    }
    let legacy = match rpc_tag {
        "orchestration.subscribeShell" => {
            snapshot["snapshot"].is_object()
                && snapshot.get("resolvedRepositoryIdentityRoots").is_none()
        }
        "orchestration.subscribeThread" => {
            snapshot["projection"].is_object()
                && snapshot.get("historyCursor").is_none()
                && snapshot.get("hasMoreHistory").is_none()
        }
        _ => false,
    };
    if !legacy {
        return false;
    }
    items[0]["cached"] = json!(true);
    items.pop();
    true
}

async fn forward_remote_responses(
    recv: &mut (impl tokio::io::AsyncRead + Unpin),
    cache: Option<SnapshotWriter<'_>>,
    target_node: &str,
    rpc_tag: &str,
    thread_id: Option<&str>,
    req_id: &str,
    out_tx: &mpsc::Sender<String>,
) {
    while let Ok(bytes) = read_frame(recv).await {
        let Ok(mut val) = serde_json::from_slice::<Value>(&bytes) else {
            break;
        };
        let text = if mark_legacy_cached_chunk(rpc_tag, &mut val) {
            val.to_string()
        } else {
            if let Some(st) = cache {
                cache_incoming_response(st, target_node, rpc_tag, thread_id, &val);
            }
            let Ok(text) = String::from_utf8(bytes) else {
                break;
            };
            text
        };
        let terminal = matches!(val["_tag"].as_str(), Some("Exit" | "Defect"));
        if out_tx.send(text).await.is_err() || terminal {
            return;
        }
    }
    send_subscription_loss(rpc_tag, req_id, out_tx).await;
}

#[allow(clippy::too_many_arguments)]
async fn send_offline_or_error(
    store: Option<&ClusterStore>,
    target_node: &str,
    req_id: &str,
    rpc_tag: &str,
    command_id: Option<&str>,
    raw_request: &Value,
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

    for response in offline_read_responses(store, target_node, req_id, rpc_tag, raw_request, reason)
    {
        if out_tx.send(response.to_string()).await.is_err() {
            break;
        }
    }
}

pub(crate) fn offline_read_responses(
    store: Option<&ClusterStore>,
    target_node: &str,
    req_id: &str,
    rpc_tag: &str,
    request: &Value,
    reason: &str,
) -> impl Iterator<Item = Value> {
    // A resume already has local rows, possibly with earlier history pages loaded.
    let cached = store
        .filter(|_| request["payload"].get("afterSequence").is_none())
        .and_then(|store| {
            let tid = extract_thread_id(rpc_tag, request.get("payload"));
            try_cached_rpc_response(store, target_node, rpc_tag, tid.as_deref(), req_id)
        });
    let failure = cached
        .as_ref()
        .is_none_or(|reply| reply["_tag"] != "Exit")
        .then(|| synthetic_failure_exit(req_id, "NodeAsleep", reason));
    cached.into_iter().chain(failure)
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
    cache_incoming_response(store.into(), node_id, rpc_tag, thread_id, envelope);
}

fn cache_incoming_response(
    store: SnapshotWriter<'_>,
    node_id: &str,
    rpc_tag: &str,
    thread_id: Option<&str>,
    envelope: &Value,
) {
    if rpc_tag == "orchestration.getThreadProjection" && envelope["_tag"] == "Exit" {
        if envelope["exit"]["_tag"] == "Success"
            && envelope["exit"]["value"]["cached"] != true
            && let Some(tid) = thread_id
        {
            let _ = store.save_thread_snapshot(node_id, tid, &envelope.to_string());
        }
        return;
    }
    if envelope["_tag"] != "Chunk" {
        return;
    }
    let Some(values) = envelope["values"].as_array() else {
        return;
    };
    match rpc_tag {
        "orchestration.subscribeShell" => cache_shell_chunk(store, node_id, values),
        "orchestration.subscribeThread" | "orchestration.syncThreads" => {
            for item in values {
                let tid = match (rpc_tag, item["kind"].as_str()) {
                    ("orchestration.subscribeThread", Some("snapshot")) => thread_id,
                    ("orchestration.syncThreads", Some("thread.snapshot")) => {
                        item["threadId"].as_str()
                    }
                    _ => None,
                };
                if let Some(tid) = tid
                    && item["cached"] != true
                    && item["projection"].is_object()
                    && item["snapshotSequence"].is_u64()
                {
                    let _ = store.save_thread_snapshot(node_id, tid, &item.to_string());
                }
            }
        }
        _ => {}
    }
}

pub fn try_cached_rpc_response(
    store: &ClusterStore,
    node_id: &str,
    rpc_tag: &str,
    thread_id: Option<&str>,
    req_id: &str,
) -> Option<Value> {
    let mut item = match rpc_tag {
        "orchestration.subscribeShell" => {
            let stored = store.get_shell_snapshot(node_id).ok()??.0;
            let snapshot = extract_shell_snapshot(&stored)?;
            json!({"kind": "snapshot", "snapshot": snapshot})
        }
        "orchestration.subscribeThread" => {
            let stored = store.get_thread_snapshot(node_id, thread_id?).ok()??.0;
            let mut item: Value = serde_json::from_str(&stored).ok()?;
            // A plain projection (including older Exit rows) has no reliable resume cursor.
            if !item["snapshotSequence"].is_u64() || !item["projection"].is_object() {
                return None;
            }
            item.as_object_mut()?.remove("threadId");
            item["kind"] = json!("snapshot");
            item
        }
        "orchestration.getThreadProjection" => {
            let stored = store.get_thread_snapshot(node_id, thread_id?).ok()??.0;
            let mut projection = extract_thread_projection(&stored)?;
            projection
                .as_object_mut()?
                .insert("cached".to_owned(), json!(true));
            return Some(json!({
                "_tag": "Exit", "requestId": req_id,
                "exit": {"_tag": "Success", "value": projection}
            }));
        }
        _ => return None,
    };
    item["cached"] = json!(true);
    Some(json!({"_tag": "Chunk", "requestId": req_id, "values": [item]}))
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

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: &str = "orchestration.subscribeShell";
    const THREAD: &str = "orchestration.subscribeThread";

    #[test]
    fn shell_cache_never_replays_metadata_as_a_full_snapshot_or_claims_sync() {
        let store = ClusterStore::open_in_memory().unwrap();
        let snapshot = json!({
            "schemaVersion": 1, "snapshotSequence": 40,
            "projects": [{"id": "p", "workspaceRoot": "/repo", "repositoryIdentity": null}],
            "threads": [{"id": "t"}], "archivedThreads": [{"id": "archived"}]
        });
        let metadata = json!({
            "kind": "snapshot", "resolvedRepositoryIdentityRoots": ["/repo"],
            "snapshot": {
                "schemaVersion": 1, "snapshotSequence": 40,
                "projects": [{"id": "p", "workspaceRoot": "/repo", "repositoryIdentity": {"canonicalKey": "key"}}],
                "threads": [], "archivedThreads": []
            }
        });
        let marked = json!({"_tag": "Chunk", "values": [metadata]});
        store
            .save_shell_snapshot("node", &marked.to_string())
            .unwrap();
        assert!(try_cached_rpc_response(&store, "node", SHELL, None, "1").is_none());
        let initial = json!({
            "_tag": "Chunk", "requestId": "9",
            "values": [{"kind": "snapshot", "snapshot": snapshot}, {"kind": "synchronized"}]
        });
        maybe_cache_rpc_response(&store, "node", SHELL, None, &initial);
        maybe_cache_rpc_response(&store, "node", SHELL, None, &marked);
        let mut delayed = initial.clone();
        delayed["values"][0]["snapshot"]["snapshotSequence"] = json!(35);
        delayed["values"][0]["snapshot"]["threads"] = json!([]);
        maybe_cache_rpc_response(&store, "node", SHELL, None, &delayed);
        let cached = try_cached_rpc_response(&store, "node", SHELL, None, "2").unwrap();
        let mut expected = snapshot;
        expected["projects"][0]["repositoryIdentity"] = json!({"canonicalKey": "key"});
        assert_eq!(
            cached,
            json!({
                "_tag": "Chunk", "requestId": "2",
                "values": [{"kind": "snapshot", "cached": true, "snapshot": expected}]
            })
        );
    }

    #[tokio::test]
    async fn offline_subscription_returns_a_bounded_window_only_for_a_cold_read_then_fails() {
        let store = ClusterStore::open_in_memory().unwrap();
        let snapshot = json!({
            "kind": "snapshot", "snapshotSequence": 40, "projection": {"thread": {"id": "t"}},
            "historyCursor": "opaque:c", "hasMoreHistory": true, "latestLocalTurnOrdinal": 18
        });
        let chunk = json!({"_tag": "Chunk", "values": [snapshot, {"kind": "synchronized"}]});
        maybe_cache_rpc_response(&store, "node", THREAD, Some("t"), &chunk);
        let mut stale = chunk.clone();
        stale["values"][0]["cached"] = json!(true);
        stale["values"][0]["snapshotSequence"] = json!(12);
        maybe_cache_rpc_response(&store, "node", THREAD, Some("t"), &stale);

        for resume in [None, Some(40), Some(55)] {
            let (out, mut replies) = mpsc::channel(4);
            let mut request = json!({"payload": {"threadId": "t", "acceptBoundedSnapshot": true}});
            if let Some(seq) = resume {
                request["payload"]["afterSequence"] = json!(seq);
            }
            send_offline_or_error(
                Some(&store),
                "node",
                "r",
                THREAD,
                None,
                &request,
                "offline",
                &out,
            )
            .await;
            let mut next = || serde_json::from_str::<Value>(&replies.try_recv().unwrap()).unwrap();
            if resume.is_none() {
                let mut expected = snapshot.clone();
                expected["cached"] = json!(true);
                assert_eq!(
                    next(),
                    json!({"_tag": "Chunk", "requestId": "r", "values": [expected]})
                );
            }
            assert_eq!(next(), synthetic_failure_exit("r", "NodeAsleep", "offline"));
            assert!(replies.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn a_late_ack_on_a_closed_request_half_does_not_drop_the_buffered_reply() {
        let (mut send, closed) = tokio::io::duplex(128);
        drop(closed);
        let (ctrl, mut controls) = mpsc::channel(2);
        ctrl.send(json!({"_tag":"Ack", "requestId":"2"}))
            .await
            .unwrap();
        let (out, mut replies) = mpsc::channel(4);
        let mut wire = vec![];
        let chunk = json!({"_tag":"Chunk","requestId":"2","values":[{"kind":"thread.snapshot"}]});
        let exit = json!({"_tag":"Exit","requestId":"2","exit":{"_tag":"Success"}});
        write_json_frame(&mut wire, &chunk, false).await.unwrap();
        write_json_frame(&mut wire, &exit, false).await.unwrap();
        let mut recv = wire.as_slice();
        let tag = "orchestration.syncThreads";
        tokio::select! {
            biased;
            _ = forward_controls(&mut send, &mut controls) => panic!("a failed Ack cancelled the response"),
            _ = forward_remote_responses(&mut recv, None, "n", tag, None, "2", &out) => {}
        }
        let mut next = || serde_json::from_str::<Value>(&replies.try_recv().unwrap()).unwrap();
        assert_eq!(next(), chunk);
        assert_eq!(next(), exit);
        assert!(replies.try_recv().is_err());
    }

    #[tokio::test]
    async fn abrupt_end_fails_the_subscription_once_and_a_new_stream_can_complete() {
        let (out, mut replies) = mpsc::channel(8);
        let live = json!({"_tag": "Chunk", "requestId": "1", "values": [{"kind": "synchronized"}]});
        let mut wire = vec![];
        write_json_frame(&mut wire, &live, false).await.unwrap();
        forward_remote_responses(
            &mut wire.as_slice(),
            None,
            "n",
            THREAD,
            Some("t"),
            "1",
            &out,
        )
        .await;
        out.send(PONG_JSON.to_owned()).await.unwrap();
        let mut next = || serde_json::from_str::<Value>(&replies.try_recv().unwrap()).unwrap();
        assert_eq!(next(), live);
        let failure = next();
        assert_eq!(failure["requestId"], "1");
        assert_eq!(failure["exit"]["_tag"], "Failure");
        assert_eq!(
            failure["exit"]["cause"][0]["error"]["_tag"],
            "UpstreamDisconnected"
        );
        assert_eq!(next()["_tag"], "Pong");
        for tag in ["subscribeServerConfig", "orchestration.syncThreads"] {
            send_subscription_loss(tag, "config", &out).await;
            assert_eq!(next()["exit"]["_tag"], "Failure");
        }

        for terminal in [
            json!({"_tag": "Exit", "requestId": "2", "exit": {"_tag": "Success"}}),
            json!({"_tag": "Defect", "defect": "error"}),
        ] {
            wire.clear();
            write_json_frame(&mut wire, &terminal, false).await.unwrap();
            forward_remote_responses(&mut wire.as_slice(), None, "n", SHELL, None, "2", &out).await;
            assert_eq!(next(), terminal);
        }
        assert!(replies.try_recv().is_err());
    }

    #[test]
    fn bounded_thread_and_enrichment_frames_are_not_legacy_hub_replies() {
        for (tag, snapshot) in [
            (
                SHELL,
                json!({"kind": "snapshot", "resolvedRepositoryIdentityRoots": [], "snapshot": {}}),
            ),
            (
                THREAD,
                json!({"kind": "snapshot", "snapshotSequence": 1, "projection": {},
                "historyCursor": null, "hasMoreHistory": false}),
            ),
        ] {
            let frame = json!({"_tag": "Chunk", "values": [snapshot, {"kind": "synchronized"}]});
            let mut forwarded = frame.clone();
            assert!(!mark_legacy_cached_chunk(tag, &mut forwarded));
            assert_eq!(forwarded, frame);
        }
    }

    #[tokio::test]
    async fn legacy_hub_combined_chunk_is_offline_and_cannot_warm_the_live_cache() {
        let store = ClusterStore::open_in_memory().unwrap();
        for (tag, snapshot) in [
            (
                SHELL,
                json!({"kind": "snapshot", "snapshot": {
                    "schemaVersion": 1, "snapshotSequence": 40, "projects": [], "threads": [], "archivedThreads": []
                }}),
            ),
            (
                THREAD,
                json!({"kind": "snapshot", "snapshotSequence": 0, "projection": {"thread": {"id": "t"}}}),
            ),
        ] {
            let legacy = json!({"_tag": "Chunk", "requestId": "r", "values": [snapshot, {"kind": "synchronized"}]});
            let mut wire = vec![];
            write_json_frame(&mut wire, &legacy, true).await.unwrap();
            let (out, mut replies) = mpsc::channel(4);
            forward_remote_responses(
                &mut wire.as_slice(),
                Some(store.snapshot_writer()),
                "n",
                tag,
                Some("t"),
                "r",
                &out,
            )
            .await;
            let mut next = || serde_json::from_str::<Value>(&replies.try_recv().unwrap()).unwrap();
            let mut expected = snapshot;
            expected["cached"] = json!(true);
            assert_eq!(next()["values"], json!([expected]));
            assert_eq!(next()["exit"]["_tag"], "Failure");
            assert!(store.get_shell_snapshot("n").unwrap().is_none());
            assert!(store.get_thread_snapshot("n", "t").unwrap().is_none());
        }
    }

    #[test]
    fn legacy_unary_projections_have_no_subscription_cursor() {
        let store = ClusterStore::open_in_memory().unwrap();
        let unary = "orchestration.getThreadProjection";
        let projection = json!({"thread": {"id": "t"}});
        let reply = json!({"_tag": "Exit", "requestId": "1", "exit": {"_tag": "Success", "value": projection}});
        maybe_cache_rpc_response(&store, "node", unary, Some("t"), &reply);
        assert!(try_cached_rpc_response(&store, "node", THREAD, Some("t"), "2").is_none());
        let cached = try_cached_rpc_response(&store, "node", unary, Some("t"), "3").unwrap();
        assert_eq!(cached["requestId"], "3");
        assert_eq!(cached["exit"]["value"]["thread"], projection["thread"]);
        assert_eq!(cached["exit"]["value"]["cached"], true);

        let stream = json!({"_tag": "Chunk", "values": [{
            "kind": "snapshot", "projection": projection, "snapshotSequence": 40,
            "historyCursor": "older", "hasMoreHistory": true
        }]});
        maybe_cache_rpc_response(&store, "node", THREAD, Some("t"), &stream);
        let mut delayed = stream.clone();
        delayed["values"][0]["snapshotSequence"] = json!(35);
        delayed["values"][0]["historyCursor"] = json!("stale");
        maybe_cache_rpc_response(&store, "node", THREAD, Some("t"), &delayed);
        maybe_cache_rpc_response(&store, "node", unary, Some("t"), &reply);
        let cached = try_cached_rpc_response(&store, "node", THREAD, Some("t"), "4").unwrap();
        assert_eq!(cached["values"][0]["historyCursor"], "older");
        assert_eq!(cached["values"][0]["snapshotSequence"], 40);
    }
}
