use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use t3_link_proto::frame::MAX_FRAME_BYTES;
use t3_link_proto::rpc::{
    FramePartJoiner, PONG_JSON, RpcEnvelope, parse_envelopes, rewrite_envelope_id,
    synthetic_failure_exit,
};
use t3_link_proto::wire::RepoInfo;
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::http_proxy::{LocalHttpClient, execute_local_http};

struct ActiveLocalWs {
    out_tx: mpsc::Sender<String>,
    pending: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>,
}

/// Multiplexed loopback client to a single machine's local `t3 serve` WebSocket (`/ws`).
/// Multiple independent QUIC `RpcStream`s share this loopback connection using rewritten request IDs,
/// keeping local socket overhead at 1 while preserving full per-stream isolation over the WAN.
#[derive(Clone)]
pub struct LocalT3Bridge {
    base_url: String,
    token: Option<String>,
    http: LocalHttpClient,
    next_id: Arc<AtomicU64>,
    ws: Arc<Mutex<Option<Arc<ActiveLocalWs>>>>,
}

pub struct LocalRpcSubscription {
    pub local_id: String,
    pub rx: mpsc::Receiver<Value>,
    ws: Arc<ActiveLocalWs>,
}

impl LocalRpcSubscription {
    pub async fn send_control(&self, raw_envelope: &Value) -> bool {
        let rewritten = rewrite_envelope_id(raw_envelope, &self.local_id);
        let Ok(text) = serde_json::to_string(&rewritten) else {
            return false;
        };
        self.ws.out_tx.send(text).await.is_ok()
    }

    pub async fn interrupt(self) {
        self.ws.pending.lock().await.remove(&self.local_id);
        let msg = serde_json::json!({
            "_tag": "Interrupt",
            "requestId": self.local_id,
        });
        if let Ok(text) = serde_json::to_string(&msg) {
            let _ = self.ws.out_tx.send(text).await;
        }
    }
}

impl LocalT3Bridge {
    pub fn new(base_url: String, token: Option<String>, http: LocalHttpClient) -> Self {
        Self {
            base_url,
            token,
            http,
            next_id: Arc::new(AtomicU64::new(1)),
            ws: Arc::new(Mutex::new(None)),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    /// Probes `GET /.well-known/t3/environment` on local `t3 serve` to learn `environmentId` and `label`.
    pub async fn probe_environment(&self) -> Option<(String, Option<String>)> {
        let (status, _, body) = execute_local_http(
            &self.http,
            &self.base_url,
            self.token.as_deref(),
            "GET",
            "/.well-known/t3/environment",
            &[],
            Bytes::new(),
        )
        .await
        .ok()?;
        if status != 200 {
            return None;
        }
        let val: Value = serde_json::from_slice(&body).ok()?;
        let env_id = val
            .get("environmentId")
            .or_else(|| val.get("id"))
            .and_then(Value::as_str)?
            .to_owned();
        let label = val.get("label").and_then(Value::as_str).map(str::to_owned);
        Some((env_id, label))
    }

    /// Best-effort project discovery from `GET /api/orchestration/shell` if reachable.
    pub async fn probe_repos(&self) -> Vec<RepoInfo> {
        let Ok((200, _, body)) = execute_local_http(
            &self.http,
            &self.base_url,
            self.token.as_deref(),
            "GET",
            "/api/orchestration/shell",
            &[],
            Bytes::new(),
        )
        .await
        else {
            return Vec::new();
        };
        let Ok(val) = serde_json::from_slice::<Value>(&body) else {
            return Vec::new();
        };
        let Some(projects) = val.get("projects").and_then(Value::as_array) else {
            return Vec::new();
        };
        projects
            .iter()
            .filter_map(|p| {
                let obj = p.as_object()?;
                Some(RepoInfo {
                    project_id: obj.get("id")?.as_str()?.to_owned(),
                    title: obj
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Untitled")
                        .to_owned(),
                    workspace_root: obj.get("workspaceRoot")?.as_str()?.to_owned(),
                    canonical_key: obj
                        .get("repositoryIdentity")
                        .and_then(|r| r.get("canonicalKey"))
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                })
            })
            .collect()
    }

    async fn get_or_connect(&self, ws_query: Option<&str>) -> anyhow::Result<Arc<ActiveLocalWs>> {
        let mut guard = self.ws.lock().await;
        if let Some(active) = guard.as_ref()
            && !active.out_tx.is_closed()
        {
            return Ok(Arc::clone(active));
        }
        let active = self.connect_ws(ws_query).await?;
        *guard = Some(Arc::clone(&active));
        Ok(active)
    }

    async fn connect_ws(&self, ws_query: Option<&str>) -> anyhow::Result<Arc<ActiveLocalWs>> {
        let ws_base = self
            .base_url
            .trim_end_matches('/')
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);

        let ticket = self.try_mint_ws_ticket().await;
        let query = match (ws_query, ticket) {
            (Some(q), Some(t)) if !q.is_empty() => format!("{q}&ticket={t}"),
            (Some(q), None) if !q.is_empty() => q.to_owned(),
            (_, Some(t)) => format!("orchestrationProtocol=2&frameParts=1&ticket={t}"),
            (_, None) => "orchestrationProtocol=2&frameParts=1".to_owned(),
        };
        let url = format!("{ws_base}/ws?{query}");
        let mut req = url.into_client_request()?;
        if let Some(token) = self.token.as_deref() {
            req.headers_mut().insert(
                "authorization",
                format!("Bearer {token}").parse()?,
            );
        }

        let (ws_stream, _) = tokio_tungstenite::connect_async(req).await?;
        let (mut sink, mut stream) = ws_stream.split();

        let (out_tx, mut out_rx) = mpsc::channel::<String>(512);
        let pending: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let write_out_tx = out_tx.clone();
        let write_task = tokio::spawn(async move {
            while let Some(text) = out_rx.recv().await {
                if sink.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = Arc::clone(&pending);
        let ws_slot = Arc::clone(&self.ws);
        tokio::spawn(async move {
            let mut joiner = FramePartJoiner::new(MAX_FRAME_BYTES);
            while let Some(item) = stream.next().await {
                let Ok(msg) = item else { break };
                let text = match msg {
                    Message::Text(t) => t.to_string(),
                    Message::Close(_) => break,
                    _ => continue,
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
                        RpcEnvelope::Ping => {
                            let _ = write_out_tx.try_send(PONG_JSON.to_owned());
                        }
                        RpcEnvelope::Pong => {}
                        RpcEnvelope::Chunk { request_id, raw } => {
                            let tx = pending_reader.lock().await.get(&request_id).cloned();
                            if let Some(tx) = tx {
                                let _ = tx.send(raw).await;
                            }
                        }
                        RpcEnvelope::Exit { request_id, raw, .. } => {
                            let tx = pending_reader.lock().await.remove(&request_id);
                            if let Some(tx) = tx {
                                let _ = tx.send(raw).await;
                            }
                        }
                        RpcEnvelope::Defect { raw } => {
                            let mut map = pending_reader.lock().await;
                            for (_, tx) in map.drain() {
                                let _ = tx.send(raw.clone()).await;
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }

            write_task.abort();
            let mut map = pending_reader.lock().await;
            for (req_id, tx) in map.drain() {
                let _ = tx
                    .send(synthetic_failure_exit(
                        &req_id,
                        "LocalBackendDisconnected",
                        "local t3 serve WebSocket closed",
                    ))
                    .await;
            }
            let mut slot = ws_slot.lock().await;
            if let Some(cur) = slot.as_ref()
                && Arc::ptr_eq(&cur.pending, &pending_reader)
            {
                *slot = None;
            }
        });

        Ok(Arc::new(ActiveLocalWs { out_tx, pending }))
    }

    async fn try_mint_ws_ticket(&self) -> Option<String> {
        let token = self.token.as_deref()?;
        let (status, _, body) = execute_local_http(
            &self.http,
            &self.base_url,
            Some(token),
            "POST",
            "/api/auth/websocket-ticket/rpc",
            &[("content-type".into(), "application/json".into())],
            Bytes::from_static(b"{}"),
        )
        .await
        .ok()?;
        if status != 200 {
            return None;
        }
        let val: Value = serde_json::from_slice(&body).ok()?;
        val.get("ticket").and_then(Value::as_str).map(str::to_owned)
    }

    /// Sends one Effect RPC `Request` envelope on the shared loopback WS and returns a receiver
    /// yielding its `Chunk` and final `Exit` envelopes (rewritten still with `local_id`).
    pub async fn start_request(
        &self,
        request_envelope: &Value,
        ws_query: Option<&str>,
    ) -> anyhow::Result<LocalRpcSubscription> {
        let active = self.get_or_connect(ws_query).await?;
        let local_id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = mpsc::channel::<Value>(256);
        active.pending.lock().await.insert(local_id.clone(), tx);

        let rewritten = rewrite_envelope_id(request_envelope, &local_id);
        let text = serde_json::to_string(&rewritten)?;
        if active.out_tx.send(text).await.is_err() {
            active.pending.lock().await.remove(&local_id);
            anyhow::bail!("local t3 serve WebSocket send channel closed");
        }
        Ok(LocalRpcSubscription {
            local_id,
            rx,
            ws: active,
        })
    }
}
