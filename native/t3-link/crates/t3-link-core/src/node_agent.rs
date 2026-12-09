use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use http::{HeaderMap, Method, StatusCode};
use serde::Serialize;
use t3_link_proto::frame::{read_json_frame, write_json_frame};
use t3_link_proto::priority::StreamPriority;
use t3_link_proto::wire::{ControlMessage, NodeDescriptor, NodeStatus, PeerRole, StreamOpen};
use t3_link_store::{ClusterStore, now_unix_ms};
use t3_link_transport::dialer::{DEFAULT_CONNECT_TIMEOUT, DialOptions, dial_hub};
use t3_link_transport::mux::MuxSession;
use t3_link_transport::quic::QuicClient;
use tokio::sync::{Notify, RwLock, watch};

use crate::config::NodeConfig;
use crate::exec::{
    ExecRequestBody, handle_local_exec_stream, run_local_exec_collected, run_remote_exec_collected,
};
use crate::http_proxy::{
    LocalHttpClient, MAX_HTTP_BODY_BYTES, build_axum_response, collect_headers, execute_local_http,
    forward_http_over_mux, handle_inbound_http_stream, new_local_http_client, plain_response,
    select_local_token,
};
use crate::local_t3::LocalT3Bridge;
use crate::rpc_demux::{
    RpcTarget, handle_inbound_rpc_stream, replay_outbox_over_mux, serve_client_ws_demux,
};

#[derive(Debug, Clone, Serialize)]
pub struct AgentStatus {
    pub node_id: String,
    pub role: PeerRole,
    pub connected: bool,
    pub transport: Option<String>,
    pub negotiated_kx: Option<String>,
    pub rtt_ms: Option<u64>,
    pub local_http_addr: Option<String>,
    pub known_nodes: usize,
    pub pending_outbox: usize,
    pub last_error: Option<String>,
}

struct LiveHubLink {
    session: MuxSession,
    quic_client: Option<QuicClient>,
    negotiated_kx: String,
}

struct AgentState {
    cfg: NodeConfig,
    store: ClusterStore,
    http: LocalHttpClient,
    local_t3: Option<LocalT3Bridge>,
    hub_link: watch::Sender<Option<Arc<LiveHubLink>>>,
    hub_link_rx: watch::Receiver<Option<Arc<LiveHubLink>>>,
    last_error: RwLock<Option<String>>,
    wake_notify: Notify,
    local_http_addr: RwLock<Option<SocketAddr>>,
    latest_settings: RwLock<Option<(u64, String)>>,
}

/// Handle to a running `t3-link` spoke, client, or dual `spoke_client` (laptop) daemon.
pub struct RunningNodeAgent {
    state: Arc<AgentState>,
    pub local_http_addr: Option<SocketAddr>,
    shutdown_tx: watch::Sender<bool>,
}

impl RunningNodeAgent {
    /// Triggers immediate QUIC connection migration across Wi-Fi ↔ cellular changes and wakes
    /// any sleeping reconnect attempt.
    pub fn rebind_network(&self) -> std::io::Result<()> {
        if let Some(link) = self.state.hub_link_rx.borrow().as_ref()
            && let Some(qc) = link.quic_client.as_ref()
        {
            qc.rebind_network()?;
        }
        self.state.wake_notify.notify_one();
        Ok(())
    }

    pub async fn status(&self) -> AgentStatus {
        self.state.status().await
    }

    pub async fn wait_connected(&self, timeout: Duration) -> bool {
        let mut rx = self.state.hub_link_rx.clone();
        if rx.borrow().is_some() {
            return true;
        }
        tokio::time::timeout(timeout, async {
            while rx.changed().await.is_ok() {
                if rx.borrow().is_some() {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false)
    }

    pub fn current_session(&self) -> Option<MuxSession> {
        self.state
            .hub_link_rx
            .borrow()
            .as_ref()
            .filter(|l| !l.session.is_closed())
            .map(|l| l.session.clone())
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        self.state.wake_notify.notify_waiters();
        if let Some(link) = self.state.hub_link_rx.borrow().as_ref() {
            link.session.close(0, "agent shutdown");
        }
    }
}

impl AgentState {
    fn is_spoke(&self) -> bool {
        matches!(self.cfg.role, PeerRole::Spoke | PeerRole::SpokeClient)
    }

    async fn build_descriptor(&self) -> NodeDescriptor {
        let (env_id, discovered_label, repos) = if let Some(bridge) = self.local_t3.as_ref() {
            let env = bridge.probe_environment().await;
            let repos = bridge.probe_repos().await;
            match env {
                Some((id, lbl)) => (Some(id), lbl, repos),
                None => (None, None, repos),
            }
        } else {
            (None, None, Vec::new())
        };
        NodeDescriptor {
            node_id: self.cfg.node_id.clone(),
            label: discovered_label.unwrap_or_else(|| self.cfg.label.clone()),
            environment_id: env_id,
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            tags: self.cfg.tags.clone(),
            repos,
            status: NodeStatus::Online,
            last_seen_unix_ms: now_unix_ms(),
            exec_enabled: self.cfg.exec_enabled,
            pending_outbox: 0,
        }
    }

    async fn status(&self) -> AgentStatus {
        let link = self.hub_link_rx.borrow().clone();
        let connected = link.as_ref().is_some_and(|l| !l.session.is_closed());
        let known_nodes = self.store.list_nodes().map(|n| n.len()).unwrap_or(0);
        let pending_outbox = self
            .store
            .list_pending_outbox(None)
            .map(|v| v.len())
            .unwrap_or(0);
        AgentStatus {
            node_id: self.cfg.node_id.clone(),
            role: self.cfg.role,
            connected,
            transport: link.as_ref().map(|l| l.session.kind().as_str().to_owned()),
            negotiated_kx: link.as_ref().map(|l| l.negotiated_kx.clone()),
            rtt_ms: link.as_ref().and_then(|l| l.session.rtt_ms()),
            local_http_addr: self.local_http_addr.read().await.map(|a| a.to_string()),
            known_nodes,
            pending_outbox,
            last_error: self.last_error.read().await.clone(),
        }
    }

    async fn drain_local_outbox(&self, session: MuxSession) {
        let Ok(pending) = self.store.list_pending_outbox(None) else {
            return;
        };
        if pending.is_empty() {
            return;
        }
        tracing::info!(
            node_id = %self.cfg.node_id,
            count = pending.len(),
            "draining locally queued client outbox to hub"
        );
        for entry in pending {
            match replay_outbox_over_mux(
                &session,
                &entry.target_node,
                &entry.rpc_tag,
                &entry.command_id,
                &entry.envelope_json,
            )
            .await
            {
                Ok(()) => {
                    let _ = self.store.mark_outbox_delivered(&entry.command_id);
                }
                Err(err) => {
                    let _ = self
                        .store
                        .record_outbox_attempt_error(&entry.command_id, &err.to_string());
                    if session.is_closed() {
                        break;
                    }
                }
            }
        }
    }

    fn sync_catalog(&self, nodes: &[NodeDescriptor]) {
        for node in nodes {
            let _ = self.store.upsert_node(node);
        }
    }

    fn is_self_node(&self, selector: &str) -> bool {
        if selector == self.cfg.node_id {
            return true;
        }
        self.store.list_nodes().ok().is_some_and(|nodes| {
            nodes
                .iter()
                .any(|n| n.node_id == self.cfg.node_id && n.environment_id.as_deref() == Some(selector))
        })
    }
}

/// Starts a `t3-link` spoke, client, or dual `spoke_client` daemon.
pub async fn start_node_agent(cfg: NodeConfig) -> anyhow::Result<RunningNodeAgent> {
    let store = match cfg.db_path.as_deref() {
        Some(path) => ClusterStore::open(path)?,
        None => ClusterStore::open_in_memory()?,
    };
    let http = new_local_http_client();
    let local_t3 = cfg
        .local_t3_url
        .clone()
        .map(|url| LocalT3Bridge::new(url, cfg.local_t3_token.clone(), http.clone()));

    let (hub_link, hub_link_rx) = watch::channel(None);
    let state = Arc::new(AgentState {
        cfg: cfg.clone(),
        store,
        http,
        local_t3,
        hub_link,
        hub_link_rx,
        last_error: RwLock::new(None),
        wake_notify: Notify::new(),
        local_http_addr: RwLock::new(None),
        latest_settings: RwLock::new(None),
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Optional local loopback HTTP/WS gateway (used by Electron, Android JNI, CLI, and peer MCP routing).
    let local_http_addr = if let Some(bind) = cfg.local_http_bind.as_deref() {
        let listener = tokio::net::TcpListener::bind(bind).await?;
        let addr = listener.local_addr()?;
        *state.local_http_addr.write().await = Some(addr);
        let router = build_agent_router(Arc::clone(&state));
        let mut rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    let _ = rx.changed().await;
                })
                .await;
        });
        Some(addr)
    } else {
        None
    };

    // Persistent outbound connection supervisor (silently reconnects with fast backoff).
    {
        let st = Arc::clone(&state);
        let mut rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let mut backoff_ms: u64 = 200;
            let max_backoff_ms: u64 = 10_000;
            loop {
                if *rx.borrow() {
                    break;
                }
                let descriptor = if st.is_spoke() {
                    Some(st.build_descriptor().await)
                } else {
                    None
                };
                let opts = DialOptions {
                    quic_endpoint: st.cfg.hub_quic_endpoint.clone(),
                    tcp_fallback_endpoint: st.cfg.hub_tcp_fallback_endpoint.clone(),
                    server_name: st.cfg.hub_server_name.clone(),
                    pinned_cert_sha256: st.cfg.pinned_cert_sha256.clone(),
                    strict_pq: st.cfg.strict_pq,
                    fallback_delay: Duration::from_millis(st.cfg.fallback_delay_ms),
                    connect_timeout: DEFAULT_CONNECT_TIMEOUT,
                };
                match dial_hub(
                    &opts,
                    &st.cfg.node_id,
                    st.cfg.role,
                    &st.cfg.local_key,
                    &st.cfg.hub_trusted_keys,
                    descriptor,
                )
                .await
                {
                    Ok(connected) => {
                        backoff_ms = 200;
                        *st.last_error.write().await = None;
                        st.sync_catalog(&connected.auth.cluster_nodes);
                        let session = connected.session.clone();
                        let link = Arc::new(LiveHubLink {
                            session: session.clone(),
                            quic_client: connected.quic_client,
                            negotiated_kx: connected.auth.negotiated_kx.clone(),
                        });
                        tracing::info!(
                            node_id = %st.cfg.node_id,
                            hub = %connected.auth.hub_node_id,
                            transport = session.kind().as_str(),
                            kx = %connected.auth.negotiated_kx,
                            "connected to hub"
                        );
                        let _ = st.hub_link.send(Some(Arc::clone(&link)));

                        let st_drain = Arc::clone(&st);
                        let sess_drain = session.clone();
                        tokio::spawn(async move {
                            st_drain.drain_local_outbox(sess_drain).await;
                        });

                        run_connected_session(Arc::clone(&st), session, &mut rx).await;
                        let _ = st.hub_link.send(None);
                    }
                    Err(err) => {
                        *st.last_error.write().await = Some(err.to_string());
                        tracing::debug!(
                            node_id = %st.cfg.node_id,
                            error = %err,
                            backoff_ms,
                            "hub dial failed; retrying silently"
                        );
                    }
                }

                if *rx.borrow() {
                    break;
                }
                let jitter = random_jitter_ms(backoff_ms / 4);
                let delay = Duration::from_millis(backoff_ms + jitter);
                tokio::select! {
                    _ = rx.changed() => break,
                    _ = st.wake_notify.notified() => {
                        backoff_ms = 200;
                    }
                    () = tokio::time::sleep(delay) => {
                        backoff_ms = (backoff_ms * 2).min(max_backoff_ms);
                    }
                }
            }
        });
    }

    Ok(RunningNodeAgent {
        state,
        local_http_addr,
        shutdown_tx,
    })
}

fn random_jitter_ms(max: u64) -> u64 {
    if max == 0 {
        return 0;
    }
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    u64::from_le_bytes(bytes) % max
}

async fn run_connected_session(
    state: Arc<AgentState>,
    session: MuxSession,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    // Open persistent Control stream for catalog snapshots, descriptor updates, and settings sync.
    let control_task = {
        let st = Arc::clone(&state);
        let sess = session.clone();
        tokio::spawn(async move {
            let Ok((mut send, mut recv)) = sess.open_bi(StreamPriority::Control).await else {
                return;
            };
            if write_json_frame(&mut send, &StreamOpen::Control, false)
                .await
                .is_err()
            {
                return;
            }
            let writer_st = Arc::clone(&st);
            let writer = tokio::spawn(async move {
                let mut seq = 1u64;
                let mut ticker = tokio::time::interval(Duration::from_secs(20));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let ping = ControlMessage::Ping {
                        seq,
                        sent_unix_ms: now_unix_ms(),
                    };
                    seq += 1;
                    if write_json_frame(&mut send, &ping, false).await.is_err() {
                        break;
                    }
                    if writer_st.is_spoke() {
                        let desc = writer_st.build_descriptor().await;
                        if write_json_frame(
                            &mut send,
                            &ControlMessage::UpdateDescriptor { descriptor: desc },
                            true,
                        )
                        .await
                        .is_err()
                        {
                            break;
                        }
                    }
                }
            });

            while let Ok(msg) = read_json_frame::<_, ControlMessage>(&mut recv).await {
                match msg {
                    ControlMessage::CatalogSnapshot { nodes } => {
                        st.sync_catalog(&nodes);
                    }
                    ControlMessage::SettingsPush {
                        version,
                        settings_json,
                    } => {
                        *st.latest_settings.write().await = Some((version, settings_json));
                    }
                    ControlMessage::Pong { .. } | ControlMessage::Ping { .. } => {}
                    _ => {}
                }
            }
            writer.abort();
        })
    };

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                session.close(0, "shutdown");
                break;
            }
            inbound = session.accept_bi() => {
                let Ok((send, mut recv)) = inbound else { break; };
                if !state.is_spoke() {
                    continue;
                }
                let st = Arc::clone(&state);
                tokio::spawn(async move {
                    let Ok(open) = read_json_frame::<_, StreamOpen>(&mut recv).await else {
                        return;
                    };
                    match open {
                        StreamOpen::RpcStream {
                            rpc_tag,
                            priority,
                            ws_query,
                            ..
                        } => {
                            handle_inbound_rpc_stream(
                                st.local_t3.as_ref(),
                                Some(&st.store),
                                &st.cfg.node_id,
                                &rpc_tag,
                                priority,
                                ws_query.as_deref(),
                                send,
                                recv,
                            )
                            .await;
                        }
                        StreamOpen::HttpProxy {
                            priority,
                            method,
                            path_and_query,
                            headers,
                            ..
                        } => {
                            handle_inbound_http_stream(
                                &st.http,
                                st.cfg.local_t3_url.as_deref(),
                                st.cfg.local_t3_token.as_deref(),
                                st.cfg.local_mcp_token.as_deref(),
                                priority,
                                method,
                                path_and_query,
                                headers,
                                send,
                                recv,
                            )
                            .await;
                        }
                        StreamOpen::NodeExec {
                            command,
                            cwd,
                            timeout_secs,
                            ..
                        } => {
                            handle_local_exec_stream(
                                st.cfg.exec_enabled,
                                command,
                                cwd,
                                timeout_secs,
                                send,
                            )
                            .await;
                        }
                        StreamOpen::Control => {}
                    }
                });
            }
        }
    }
    control_task.abort();
}

fn build_agent_router(state: Arc<AgentState>) -> Router {
    Router::new()
        .route("/_cluster/health", get(api_health))
        .route("/_cluster/nodes", get(api_nodes))
        .route("/_cluster/outbox", get(api_outbox))
        .route("/_cluster/settings", get(api_settings))
        .route("/_cluster/rebind", post(api_rebind))
        .route("/_cluster/exec", post(api_exec))
        .route("/_cluster/mirror/{*path}", any(api_mirror_proxy))
        .route("/_cluster/blobs/{*path}", any(api_blob_proxy))
        .route("/nodes/{node}/ws", get(api_node_ws))
        .route("/nodes/{node}/{*path}", any(api_node_http))
        .route("/ws", get(api_default_ws))
        .route("/{*path}", any(api_default_http))
        .route("/", any(api_root_http))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
        .with_state(state)
}

async fn api_health(State(state): State<Arc<AgentState>>) -> impl IntoResponse {
    Json(state.status().await)
}

async fn api_nodes(State(state): State<Arc<AgentState>>) -> impl IntoResponse {
    match state.store.list_nodes() {
        Ok(nodes) => Json(serde_json::json!({
            "localNodeId": state.cfg.node_id,
            "defaultTargetNode": state.cfg.default_target_node,
            "nodes": nodes,
        }))
        .into_response(),
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_outbox(State(state): State<Arc<AgentState>>) -> impl IntoResponse {
    match state.store.list_pending_outbox(None) {
        Ok(entries) => Json(serde_json::json!({ "pending": entries })).into_response(),
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_settings(State(state): State<Arc<AgentState>>) -> impl IntoResponse {
    match state.latest_settings.read().await.clone() {
        Some((version, settings_json)) => Json(serde_json::json!({
            "version": version,
            "settings_json": settings_json,
        }))
        .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn api_rebind(State(state): State<Arc<AgentState>>) -> impl IntoResponse {
    if let Some(link) = state.hub_link_rx.borrow().as_ref()
        && let Some(qc) = link.quic_client.as_ref()
        && let Err(err) = qc.rebind_network()
    {
        return plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string());
    }
    state.wake_notify.notify_one();
    Json(serde_json::json!({ "ok": true })).into_response()
}

async fn api_exec(
    State(state): State<Arc<AgentState>>,
    Json(req): Json<ExecRequestBody>,
) -> impl IntoResponse {
    let timeout = req.timeout_secs.unwrap_or(120);
    if state.is_self_node(&req.target) {
        return match run_local_exec_collected(
            &state.cfg.node_id,
            state.cfg.exec_enabled,
            req.command,
            req.cwd,
            timeout,
        )
        .await
        {
            Ok(resp) => Json(resp).into_response(),
            Err(err) => plain_response(StatusCode::BAD_REQUEST, &err.to_string()),
        };
    }
    let Some(link) = state.hub_link_rx.borrow().clone() else {
        return plain_response(StatusCode::SERVICE_UNAVAILABLE, "not connected to hub");
    };
    match run_remote_exec_collected(&link.session, &req.target, req.command, req.cwd, timeout).await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(err) => plain_response(StatusCode::BAD_GATEWAY, &err.to_string()),
    }
}

async fn api_default_ws(
    State(state): State<Arc<AgentState>>,
    Query(params): Query<Vec<(String, String)>>,
    ws: WebSocketUpgrade,
) -> Response {
    let node = state.cfg.default_target_node.clone();
    upgrade_ws(state, node, params, ws)
}

async fn api_node_ws(
    State(state): State<Arc<AgentState>>,
    Path(node): Path<String>,
    Query(params): Query<Vec<(String, String)>>,
    ws: WebSocketUpgrade,
) -> Response {
    upgrade_ws(state, node, params, ws)
}

fn upgrade_ws(
    state: Arc<AgentState>,
    target: String,
    params: Vec<(String, String)>,
    ws: WebSocketUpgrade,
) -> Response {
    let ws_query = if params.is_empty() {
        None
    } else {
        Some(
            params
                .into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&"),
        )
    };
    ws.on_upgrade(move |socket| async move {
        let store = state.store.clone();
        let st = Arc::clone(&state);
        serve_client_ws_demux(socket, target, ws_query, Some(store), move |node_id| {
            // Same-machine loopback fast-path (e.g. MacBook desktop targeting local MacBook repos).
            if st.is_self_node(node_id)
                && let Some(bridge) = st.local_t3.clone()
            {
                return RpcTarget::Local(bridge);
            }
            let session = st
                .hub_link_rx
                .borrow()
                .as_ref()
                .filter(|l| !l.session.is_closed())
                .map(|l| l.session.clone());
            RpcTarget::Remote {
                session,
                target_node: node_id.to_owned(),
            }
        })
        .await;
    })
}

async fn api_root_http(
    State(state): State<Arc<AgentState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let node = state.cfg.default_target_node.clone();
    proxy_agent_http(state, node, "/".to_owned(), method, headers, body).await
}

async fn api_default_http(
    State(state): State<Arc<AgentState>>,
    Path(path): Path<String>,
    method: Method,
    uri: http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let pq = uri
        .path_and_query()
        .map(|p| p.as_str().to_owned())
        .unwrap_or_else(|| format!("/{path}"));
    let node = state.cfg.default_target_node.clone();
    proxy_agent_http(state, node, pq, method, headers, body).await
}

async fn api_mirror_proxy(
    State(state): State<Arc<AgentState>>,
    Path(path): Path<String>,
    method: Method,
    uri: http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let pq = match uri.query() {
        Some(q) => format!("/_cluster/mirror/{path}?{q}"),
        None => format!("/_cluster/mirror/{path}"),
    };
    let Some(link) = state.hub_link_rx.borrow().clone() else {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "hub temporarily unreachable; cannot access cluster mirror",
        );
    };
    forward_http_over_mux(
        &link.session,
        &state.cfg.default_target_node,
        &method,
        &pq,
        &headers,
        body,
    )
    .await
}

async fn api_blob_proxy(
    State(state): State<Arc<AgentState>>,
    Path(path): Path<String>,
    method: Method,
    uri: http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let pq = match uri.query() {
        Some(q) => format!("/_cluster/blobs/{path}?{q}"),
        None => format!("/_cluster/blobs/{path}"),
    };
    let Some(link) = state.hub_link_rx.borrow().clone() else {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "hub temporarily unreachable; cannot access cluster blob store",
        );
    };
    forward_http_over_mux(
        &link.session,
        &state.cfg.default_target_node,
        &method,
        &pq,
        &headers,
        body,
    )
    .await
}

async fn api_node_http(
    State(state): State<Arc<AgentState>>,
    Path((node, path)): Path<(String, String)>,
    method: Method,
    uri: http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let pq = match uri.query() {
        Some(q) => format!("/{path}?{q}"),
        None => format!("/{path}"),
    };
    proxy_agent_http(state, node, pq, method, headers, body).await
}

async fn proxy_agent_http(
    state: Arc<AgentState>,
    target: String,
    path_and_query: String,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if state.is_self_node(&target)
        && let Some(base_url) = state.cfg.local_t3_url.as_deref()
    {
        let hdrs = collect_headers(&headers);
        let token = select_local_token(
            &path_and_query,
            state.cfg.local_t3_token.as_deref(),
            state.cfg.local_mcp_token.as_deref(),
        );
        return match execute_local_http(
            &state.http,
            base_url,
            token,
            method.as_str(),
            &path_and_query,
            &hdrs,
            body,
        )
        .await
        {
            Ok((status, resp_hdrs, resp_body)) => build_axum_response(status, &resp_hdrs, resp_body),
            Err(err) => plain_response(StatusCode::BAD_GATEWAY, &err.to_string()),
        };
    }

    let Some(link) = state.hub_link_rx.borrow().clone() else {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "hub temporarily unreachable; retrying silently",
        );
    };
    forward_http_over_mux(&link.session, &target, &method, &path_and_query, &headers, body).await
}
