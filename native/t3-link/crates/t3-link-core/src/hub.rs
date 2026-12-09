use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use http::{HeaderMap, Method, StatusCode};
use serde_json::Value;
use t3_link_proto::auth::{AuthAlg, ct_eq_digest, encode_b64, hash_pair_code, random_bytes};
use t3_link_proto::frame::{FrameError, read_frame, read_json_frame, write_frame, write_json_frame};
use t3_link_proto::priority::StreamPriority;
use t3_link_proto::rpc::{synthetic_failure_exit, synthetic_queued_command_exit};
use t3_link_proto::wire::{ControlMessage, NodeDescriptor, NodeStatus, PeerRole, StreamOpen};
use t3_link_store::{
    ClusterStore, DEFAULT_MAX_BLOB_STORE_BYTES, ThreadBundleRecord, is_valid_sha256_hex,
    now_unix_ms,
};
use t3_link_transport::handshake::{
    AuthorizedPeer, IncomingSession, PairClaimOutcome, accept_authenticated_or_pair_claim,
};
use t3_link_transport::mux::{MuxRecvStream, MuxSendStream, MuxSession};
use t3_link_transport::quic::{QuicServer, finish_incoming};
use t3_link_transport::tcp_fallback::{TcpFallbackServer, finish_server_tcp};
use tokio::sync::{RwLock, mpsc};

use crate::config::{
    AddNodeParams, HubConfig, PairInviteRequest, PairInviteResponse, PeerConfig, add_node,
    build_node_config, format_pair_uri, load_toml, rotate_peer_key, save_toml, validate_node_id,
};
use crate::exec::{
    ExecRequestBody, handle_local_exec_stream, run_local_exec_collected, run_remote_exec_collected,
};
use crate::http_proxy::{
    LocalHttpClient, MAX_HTTP_BODY_BYTES, STREAM_CHUNK_BYTES, build_axum_response,
    collect_headers, execute_local_http, forward_http_over_mux, handle_inbound_http_stream,
    new_local_http_client, plain_response, select_local_token, send_http_error, splice_frames,
};
use crate::local_t3::LocalT3Bridge;
use crate::mirror::{
    MirrorBackend, extract_shell_snapshot, extract_thread_projection, run_node_mirror_loop,
    spawn_node_mirror,
};
use crate::rpc_demux::{
    RpcTarget, extract_thread_id, handle_inbound_rpc_stream, replay_outbox_over_mux,
    serve_client_ws_demux, try_cached_rpc_response,
};

const MAX_PENDING_PAIR_INVITES: usize = 16;
const MIN_PAIR_TTL_SECS: u64 = 10;
const MAX_PAIR_TTL_SECS: u64 = 3600;

struct PendingPairInvite {
    code_hash: [u8; 32],
    node_id: String,
    label: String,
    role: PeerRole,
    alg: AuthAlg,
    tags: Vec<String>,
    replace_existing: bool,
    allow_proxy_to: Option<Vec<String>>,
    allow_exec_to: Option<Vec<String>>,
    expires_at_unix_ms: u64,
}

struct LivePeer {
    generation: u64,
    role: PeerRole,
    session: MuxSession,
    descriptor: Option<NodeDescriptor>,
}

struct HubState {
    config_path: Option<PathBuf>,
    bound_quic_addr: SocketAddr,
    bound_tcp_addr: Option<SocketAddr>,
    cfg: StdRwLock<HubConfig>,
    store: ClusterStore,
    http: LocalHttpClient,
    local_t3: StdRwLock<Option<LocalT3Bridge>>,
    pair_invites: StdMutex<Vec<PendingPairInvite>>,
    next_gen: AtomicU64,
    live_spokes: RwLock<HashMap<String, LivePeer>>,
    live_sessions: RwLock<HashMap<u64, (String, MuxSession)>>,
    control_txs: RwLock<HashMap<u64, (String, mpsc::Sender<ControlMessage>)>>,
}

pub struct RunningHub {
    pub quic_addr: SocketAddr,
    pub extra_quic_addrs: Vec<SocketAddr>,
    pub tcp_addr: Option<SocketAddr>,
    pub extra_tcp_addrs: Vec<SocketAddr>,
    pub local_http_addr: Option<SocketAddr>,
    state: Arc<HubState>,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
}

impl RunningHub {
    pub async fn reload_config(&self) -> anyhow::Result<usize> {
        self.state.reload_config().await
    }

    pub fn create_pair_invite(&self, req: PairInviteRequest) -> anyhow::Result<PairInviteResponse> {
        self.state
            .create_pair_invite(req)
            .map_err(|(_, msg)| anyhow::anyhow!(msg))
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

impl HubState {
    fn cfg_snapshot(&self) -> HubConfig {
        self.cfg.read().expect("hub cfg lock poisoned").clone()
    }

    fn hub_node_id(&self) -> String {
        self.cfg
            .read()
            .expect("hub cfg lock poisoned")
            .hub_node_id
            .clone()
    }

    fn local_t3_bridge(&self) -> Option<LocalT3Bridge> {
        self.local_t3.read().expect("local_t3 lock poisoned").clone()
    }

    fn peer_config(&self, node_id: &str) -> Option<PeerConfig> {
        self.cfg
            .read()
            .expect("hub cfg lock poisoned")
            .peers
            .iter()
            .find(|p| p.node_id == node_id)
            .cloned()
    }

    fn lookup_peer(&self, node_id: &str) -> Option<AuthorizedPeer> {
        self.peer_config(node_id).map(|p| AuthorizedPeer {
            node_id: p.node_id,
            allowed_roles: p.allowed_roles,
            trusted_keys: p.trusted_keys,
        })
    }

    fn target_tags(&self, target_node_id: &str) -> Vec<String> {
        if target_node_id == self.hub_node_id() {
            return self
                .cfg
                .read()
                .expect("hub cfg lock poisoned")
                .local_tags
                .clone();
        }
        self.store
            .list_nodes()
            .ok()
            .and_then(|nodes| {
                nodes
                    .into_iter()
                    .find(|n| n.node_id == target_node_id)
                    .map(|n| n.tags)
            })
            .unwrap_or_default()
    }

    fn peer_allows_proxy(&self, caller_id: &str, target_node_id: &str) -> bool {
        let Some(peer) = self.peer_config(caller_id) else {
            return false;
        };
        let tags = self.target_tags(target_node_id);
        peer.allows_proxy(target_node_id, &tags)
    }

    fn peer_allows_exec(&self, caller_id: &str, target_node_id: &str) -> bool {
        let Some(peer) = self.peer_config(caller_id) else {
            return false;
        };
        let tags = self.target_tags(target_node_id);
        peer.allows_exec(target_node_id, &tags)
    }

    fn catalog_for_peer(&self, peer_id: &str) -> Vec<NodeDescriptor> {
        let nodes = self.store.list_nodes().unwrap_or_default();
        let Some(peer) = self.peer_config(peer_id) else {
            return Vec::new();
        };
        nodes
            .into_iter()
            .filter(|n| peer.allows_catalog_entry(n))
            .collect()
    }

    async fn reload_config(&self) -> anyhow::Result<usize> {
        let Some(path) = self.config_path.as_deref() else {
            anyhow::bail!("hub was started in-memory without a config file path");
        };
        let next: HubConfig = load_toml(path)?;
        let peer_count = next.peers.len();
        let active_peer_ids: HashSet<String> =
            next.peers.iter().map(|p| p.node_id.clone()).collect();
        let next_local_t3 = next
            .local_t3_url
            .clone()
            .map(|url| LocalT3Bridge::new(url, next.local_t3_token.clone(), self.http.clone()));
        {
            let mut guard = self.cfg.write().expect("hub cfg lock poisoned");
            guard.label = next.label;
            guard.peers = next.peers;
            guard.local_tags = next.local_tags;
            guard.local_exec_enabled = next.local_exec_enabled;
            guard.local_t3_url = next.local_t3_url;
            guard.local_t3_token = next.local_t3_token;
            guard.local_mcp_token = next.local_mcp_token;
            guard.hub_signing_key = next.hub_signing_key;
            guard.hub_trusted_keys = next.hub_trusted_keys;
        }
        *self.local_t3.write().expect("local_t3 lock poisoned") = next_local_t3;

        // Immediately drop any live session whose peer entry was removed from hub.toml.
        let revoked: Vec<MuxSession> = self
            .live_sessions
            .read()
            .await
            .values()
            .filter(|(peer_id, _)| !active_peer_ids.contains(peer_id))
            .map(|(_, sess)| sess.clone())
            .collect();
        for sess in revoked {
            sess.close(403, "peer revoked");
        }

        self.refresh_self_descriptor().await;
        self.broadcast_catalog().await;
        tracing::info!(peers = peer_count, path = %path.display(), "reloaded hub config");
        Ok(peer_count)
    }

    fn create_pair_invite(
        &self,
        req: PairInviteRequest,
    ) -> Result<PairInviteResponse, (StatusCode, String)> {
        let node_id = req.node_id.trim().to_owned();
        validate_node_id(&node_id).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        if req.role == PeerRole::Hub {
            return Err((
                StatusCode::BAD_REQUEST,
                "cannot mint a pairing invite for role 'hub'".into(),
            ));
        }
        if !(MIN_PAIR_TTL_SECS..=MAX_PAIR_TTL_SECS).contains(&req.ttl_secs) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("ttl_secs must be between {MIN_PAIR_TTL_SECS} and {MAX_PAIR_TTL_SECS}"),
            ));
        }

        let cfg = self.cfg_snapshot();
        if node_id == cfg.hub_node_id {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("node_id '{node_id}' conflicts with hub_node_id"),
            ));
        }
        if req.alg != AuthAlg::PskBlake3V1 && cfg.hub_signing_key.is_none() {
            return Err((
                StatusCode::BAD_REQUEST,
                "hub has no asymmetric signing key; use alg psk-blake3-v1".into(),
            ));
        }

        let raw_code = random_bytes::<32>()
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let code = encode_b64(&raw_code);
        let code_hash = hash_pair_code(&code);

        let now = now_unix_ms();
        let expires_at_unix_ms = now.saturating_add(req.ttl_secs.saturating_mul(1000));
        let label = req
            .label
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| node_id.clone());

        {
            let mut invites = self.pair_invites.lock().expect("pair_invites lock poisoned");
            invites.retain(|inv| inv.expires_at_unix_ms > now);
            if invites.len() >= MAX_PENDING_PAIR_INVITES {
                return Err((
                    StatusCode::TOO_MANY_REQUESTS,
                    format!("too many pending pairing invites (max {MAX_PENDING_PAIR_INVITES})"),
                ));
            }
            invites.push(PendingPairInvite {
                code_hash,
                node_id: node_id.clone(),
                label,
                role: req.role,
                alg: req.alg,
                tags: req.tags,
                replace_existing: req.replace_existing,
                allow_proxy_to: req.allow_proxy_to,
                allow_exec_to: req.allow_exec_to,
                expires_at_unix_ms,
            });
        }

        let quic_endpoint = cfg
            .public_quic_endpoint
            .clone()
            .unwrap_or_else(|| self.bound_quic_addr.to_string());
        let tcp_endpoint = cfg
            .public_tcp_endpoint
            .clone()
            .or_else(|| self.bound_tcp_addr.map(|a| a.to_string()));
        let uri = format_pair_uri(
            &quic_endpoint,
            tcp_endpoint.as_deref(),
            &cfg.public_server_name,
            &cfg.cert_sha256_pin,
            cfg.strict_pq,
            &code,
        );
        tracing::info!(
            node_id = %node_id,
            ttl_secs = req.ttl_secs,
            replace_existing = req.replace_existing,
            "issued single-use pairing invite"
        );
        Ok(PairInviteResponse {
            uri,
            node_id,
            ttl_secs: req.ttl_secs,
            expires_at_unix_ms,
        })
    }

    fn claim_pair_invite(&self, raw_code: &str) -> Result<PairClaimOutcome, String> {
        let trimmed = raw_code.trim();
        if trimmed.len() < 16 {
            return Err("invalid or expired pairing code".into());
        }
        let candidate = hash_pair_code(trimmed);
        let now = now_unix_ms();
        let invite = {
            let mut invites = self.pair_invites.lock().expect("pair_invites lock poisoned");
            invites.retain(|inv| inv.expires_at_unix_ms > now);
            let mut matched_idx: Option<usize> = None;
            for (idx, inv) in invites.iter().enumerate() {
                if ct_eq_digest(&inv.code_hash, &candidate) {
                    matched_idx = Some(idx);
                }
            }
            matched_idx.map(|idx| invites.remove(idx))
        }
        .ok_or_else(|| "invalid or expired pairing code".to_owned())?;

        let local_http_bind = match invite.role {
            PeerRole::Client => Some("127.0.0.1:0".to_owned()),
            _ => Some("127.0.0.1:4480".to_owned()),
        };
        let local_t3_url = match invite.role {
            PeerRole::Spoke | PeerRole::SpokeClient => Some("http://127.0.0.1:3773".to_owned()),
            _ => None,
        };

        let mut cfg_guard = self.cfg.write().expect("hub cfg lock poisoned");
        let mut next_cfg = cfg_guard.clone();
        let existed = next_cfg.peers.iter().any(|p| p.node_id == invite.node_id);

        let mut node_cfg = if existed {
            let local_key = rotate_peer_key(
                &mut next_cfg,
                &invite.node_id,
                invite.alg,
                invite.replace_existing,
            )
            .map_err(|e| format!("failed to rotate peer key: {e}"))?;
            if let Some(peer) = next_cfg.peers.iter_mut().find(|p| p.node_id == invite.node_id) {
                if !peer.allowed_roles.contains(&invite.role) {
                    peer.allowed_roles.push(invite.role);
                }
                if invite.allow_proxy_to.is_some() {
                    peer.allow_proxy_to = invite.allow_proxy_to;
                }
                if invite.allow_exec_to.is_some() {
                    peer.allow_exec_to = invite.allow_exec_to;
                }
            }
            build_node_config(
                &next_cfg,
                invite.node_id.clone(),
                invite.label,
                invite.role,
                local_key,
                local_http_bind,
                local_t3_url,
                invite.tags,
                false,
            )
        } else {
            add_node(
                &mut next_cfg,
                AddNodeParams {
                    node_id: invite.node_id.clone(),
                    label: invite.label,
                    role: invite.role,
                    alg: invite.alg,
                    tags: invite.tags,
                    local_http_bind,
                    local_t3_url,
                    exec_enabled: false,
                    allow_proxy_to: invite.allow_proxy_to,
                    allow_exec_to: invite.allow_exec_to,
                },
            )
            .map_err(|e| format!("failed to enroll peer: {e}"))?
        };

        if next_cfg.public_quic_endpoint.is_none() {
            node_cfg.hub_quic_endpoint = self.bound_quic_addr.to_string();
        }
        if next_cfg.public_tcp_endpoint.is_none() {
            node_cfg.hub_tcp_fallback_endpoint = self.bound_tcp_addr.map(|a| a.to_string());
        }

        let config_json = serde_json::to_string(&node_cfg)
            .map_err(|e| format!("failed to serialize peer config: {e}"))?;
        if let Some(path) = self.config_path.as_deref() {
            save_toml(path, &next_cfg)
                .map_err(|e| format!("hub failed to persist peer config: {e}"))?;
        }
        *cfg_guard = next_cfg;
        drop(cfg_guard);

        Ok(PairClaimOutcome {
            node_id: invite.node_id,
            disconnect_previous: existed && invite.replace_existing,
            config_json,
        })
    }

    async fn resolve_target_node(&self, selector: &str) -> Option<String> {
        self.resolve_target_node_for_peer(None, selector, false)
            .await
    }

    async fn resolve_target_node_for_peer(
        &self,
        caller_id: Option<&str>,
        selector: &str,
        for_exec: bool,
    ) -> Option<String> {
        let hub_id = self.hub_node_id();
        if selector == hub_id || selector == "self" || selector == "hub" {
            return Some(hub_id);
        }
        let nodes = self.store.list_nodes().unwrap_or_default();
        if let Some(tag) = selector.strip_prefix("tag:") {
            let caller_peer = caller_id.and_then(|id| self.peer_config(id));
            let is_allowed = |n: &&NodeDescriptor| match caller_peer.as_ref() {
                None => true,
                Some(p) if for_exec => p.allows_exec(&n.node_id, &n.tags),
                Some(p) => p.allows_proxy(&n.node_id, &n.tags),
            };
            // Prefer an allowed online node matching the tag with the smallest pending queue.
            let mut online: Vec<&NodeDescriptor> = nodes
                .iter()
                .filter(|n| n.status == NodeStatus::Online && n.tags.iter().any(|t| t == tag))
                .filter(is_allowed)
                .collect();
            online.sort_by_key(|n| (n.pending_outbox, n.node_id.clone()));
            if let Some(chosen) = online.first() {
                return Some(chosen.node_id.clone());
            }
            if let Some(allowed_any) = nodes
                .iter()
                .filter(|n| n.tags.iter().any(|t| t == tag))
                .find(is_allowed)
            {
                return Some(allowed_any.node_id.clone());
            }
            return nodes
                .iter()
                .find(|n| n.tags.iter().any(|t| t == tag))
                .map(|n| n.node_id.clone());
        }
        if let Some(found) = nodes
            .iter()
            .find(|n| n.node_id == selector || n.environment_id.as_deref() == Some(selector))
        {
            return Some(found.node_id.clone());
        }
        Some(selector.to_owned())
    }

    async fn live_spoke_session(&self, node_id: &str) -> Option<MuxSession> {
        self.live_spokes
            .read()
            .await
            .get(node_id)
            .filter(|p| !p.session.is_closed())
            .map(|p| p.session.clone())
    }

    async fn broadcast_control(&self, msg: ControlMessage) {
        let txs: Vec<mpsc::Sender<ControlMessage>> = self
            .control_txs
            .read()
            .await
            .values()
            .map(|(_, tx)| tx.clone())
            .collect();
        for tx in txs {
            let _ = tx.try_send(msg.clone());
        }
    }

    async fn broadcast_catalog(&self) {
        let recipients: Vec<(String, mpsc::Sender<ControlMessage>)> =
            self.control_txs.read().await.values().cloned().collect();
        for (peer_id, tx) in recipients {
            let nodes = self.catalog_for_peer(&peer_id);
            let _ = tx.try_send(ControlMessage::CatalogSnapshot { nodes });
        }
    }

    async fn drain_spoke_outbox(&self, node_id: &str, session: MuxSession) {
        let Ok(pending) = self.store.list_pending_outbox(Some(node_id)) else {
            return;
        };
        if pending.is_empty() {
            return;
        }
        tracing::info!(node_id, count = pending.len(), "draining queued outbox for woke spoke");
        for entry in pending {
            match replay_outbox_over_mux(
                &session,
                node_id,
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
                    tracing::warn!(
                        node_id,
                        command_id = %entry.command_id,
                        error = %err,
                        "outbox replay failed; retaining for next wakeup"
                    );
                    if session.is_closed() {
                        break;
                    }
                }
            }
        }
        self.broadcast_catalog().await;
    }

    async fn refresh_self_descriptor(&self) {
        let bridge = self.local_t3_bridge();
        let (env_id, discovered_label, repos) = if let Some(bridge) = bridge.as_ref() {
            let env = bridge.probe_environment().await;
            let repos = bridge.probe_repos().await;
            match env {
                Some((id, lbl)) => (Some(id), lbl, repos),
                None => (None, None, repos),
            }
        } else {
            (None, None, Vec::new())
        };
        let cfg = self.cfg_snapshot();
        let desc = NodeDescriptor {
            node_id: cfg.hub_node_id,
            label: discovered_label.unwrap_or(cfg.label),
            environment_id: env_id,
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            tags: cfg.local_tags,
            repos,
            status: NodeStatus::Online,
            last_seen_unix_ms: now_unix_ms(),
            exec_enabled: cfg.local_exec_enabled,
            pending_outbox: 0,
        };
        let _ = self.store.upsert_node(&desc);
    }
}

/// Starts the Rust hub server (`t3-link hub`) from an in-memory `HubConfig`.
pub async fn start_hub(cfg: HubConfig) -> anyhow::Result<RunningHub> {
    start_hub_inner(cfg, None).await
}

/// Starts the Rust hub server (`t3-link hub`) backed by `config_path` so `SIGHUP` and
/// `POST /_cluster/reload` can hot-reload peers, keys, and ACLs without dropping connections.
pub async fn start_hub_from_path(config_path: PathBuf) -> anyhow::Result<RunningHub> {
    let cfg: HubConfig = load_toml(&config_path)?;
    start_hub_inner(cfg, Some(config_path)).await
}

fn spawn_quic_accept_loop(
    state: Arc<HubState>,
    server: Arc<QuicServer>,
    mut rx: tokio::sync::watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx.changed() => {
                    server.close();
                    break;
                }
                maybe_incoming = server.accept_incoming() => {
                    let Some(incoming) = maybe_incoming else { break; };
                    let st = Arc::clone(&state);
                    let strict_pq = server.strict_pq();
                    tokio::spawn(async move {
                        match finish_incoming(incoming, strict_pq).await {
                            Ok(session) => handle_peer_session(st, session).await,
                            Err(err) => tracing::debug!(error = %err, "QUIC incoming handshake failed"),
                        }
                    });
                }
            }
        }
    });
}

fn spawn_tcp_accept_loop(
    state: Arc<HubState>,
    server: Arc<TcpFallbackServer>,
    mut rx: tokio::sync::watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx.changed() => break,
                res = server.accept_raw() => {
                    let Ok((tcp, addr)) = res else { break; };
                    let st = Arc::clone(&state);
                    let acceptor = server.acceptor();
                    let strict_pq = server.strict_pq();
                    tokio::spawn(async move {
                        match finish_server_tcp(tcp, addr, &acceptor, strict_pq).await {
                            Ok(session) => handle_peer_session(st, session).await,
                            Err(err) => tracing::debug!(%addr, error = %err, "TCP TLS fallback handshake failed"),
                        }
                    });
                }
            }
        }
    });
}

async fn start_hub_inner(
    cfg: HubConfig,
    config_path: Option<PathBuf>,
) -> anyhow::Result<RunningHub> {
    let cert_pem = std::fs::read_to_string(&cfg.cert_pem_path)?;
    let key_pem = std::fs::read_to_string(&cfg.key_pem_path)?;
    let store = ClusterStore::open(&cfg.db_path)?;
    store.mark_all_nodes_asleep()?;

    let http = new_local_http_client();
    let local_t3 = cfg
        .local_t3_url
        .clone()
        .map(|url| LocalT3Bridge::new(url, cfg.local_t3_token.clone(), http.clone()));

    let quic_bind: SocketAddr = cfg.quic_bind.parse()?;
    let quic_server = Arc::new(QuicServer::bind(
        quic_bind,
        &cert_pem,
        &key_pem,
        cfg.strict_pq,
    )?);
    let quic_addr = quic_server.local_addr()?;

    let mut extra_quic_servers = Vec::with_capacity(cfg.extra_quic_binds.len());
    let mut extra_quic_addrs = Vec::with_capacity(cfg.extra_quic_binds.len());
    for bind in &cfg.extra_quic_binds {
        let addr: SocketAddr = bind.parse()?;
        let srv = Arc::new(QuicServer::bind(addr, &cert_pem, &key_pem, cfg.strict_pq)?);
        extra_quic_addrs.push(srv.local_addr()?);
        extra_quic_servers.push(srv);
    }

    let tcp_server = match cfg.tcp_fallback_bind.as_deref() {
        Some(bind) => {
            let addr: SocketAddr = bind.parse()?;
            Some(Arc::new(
                TcpFallbackServer::bind(addr, &cert_pem, &key_pem, cfg.strict_pq).await?,
            ))
        }
        None => None,
    };
    let tcp_addr = tcp_server
        .as_ref()
        .map(|s| s.local_addr())
        .transpose()?;

    let mut extra_tcp_servers = Vec::with_capacity(cfg.extra_tcp_fallback_binds.len());
    let mut extra_tcp_addrs = Vec::with_capacity(cfg.extra_tcp_fallback_binds.len());
    for bind in &cfg.extra_tcp_fallback_binds {
        let addr: SocketAddr = bind.parse()?;
        let srv = Arc::new(TcpFallbackServer::bind(addr, &cert_pem, &key_pem, cfg.strict_pq).await?);
        extra_tcp_addrs.push(srv.local_addr()?);
        extra_tcp_servers.push(srv);
    }

    let state = Arc::new(HubState {
        config_path,
        bound_quic_addr: quic_addr,
        bound_tcp_addr: tcp_addr,
        cfg: StdRwLock::new(cfg.clone()),
        store,
        http,
        local_t3: StdRwLock::new(local_t3),
        pair_invites: StdMutex::new(Vec::new()),
        next_gen: AtomicU64::new(1),
        live_spokes: RwLock::new(HashMap::new()),
        live_sessions: RwLock::new(HashMap::new()),
        control_txs: RwLock::new(HashMap::new()),
    });
    state.refresh_self_descriptor().await;

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    spawn_quic_accept_loop(Arc::clone(&state), quic_server, shutdown_rx.clone());
    for srv in extra_quic_servers {
        spawn_quic_accept_loop(Arc::clone(&state), srv, shutdown_rx.clone());
    }

    if let Some(t) = tcp_server {
        spawn_tcp_accept_loop(Arc::clone(&state), t, shutdown_rx.clone());
    }
    for srv in extra_tcp_servers {
        spawn_tcp_accept_loop(Arc::clone(&state), srv, shutdown_rx.clone());
    }

    // Optional loopback HTTP/WS gateway on the hub machine itself.
    let local_http_addr = if let Some(bind) = cfg.local_http_bind.as_deref() {
        let listener = tokio::net::TcpListener::bind(bind).await?;
        let addr = listener.local_addr()?;
        let router = build_hub_router(Arc::clone(&state));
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

    // Periodic refresh of hub's own `t3 serve` environment/repo descriptor.
    {
        let state = Arc::clone(&state);
        let mut rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = rx.changed() => break,
                    _ = interval.tick() => {
                        state.refresh_self_descriptor().await;
                    }
                }
            }
        });
    }

    // Proactive continuous mirror of the hub's own local `t3 serve` into hub-state.sqlite.
    if let Some(bridge) = state.local_t3_bridge() {
        let hub_id = state.hub_node_id();
        let store = state.store.clone();
        let rx = shutdown_rx.clone();
        tokio::spawn(async move {
            run_node_mirror_loop(hub_id, MirrorBackend::Local(bridge), store, rx).await;
        });
    }

    tracing::info!(
        hub = %cfg.hub_node_id,
        %quic_addr,
        ?extra_quic_addrs,
        ?tcp_addr,
        ?extra_tcp_addrs,
        ?local_http_addr,
        strict_pq = cfg.strict_pq,
        "t3-link hub started"
    );

    Ok(RunningHub {
        quic_addr,
        extra_quic_addrs,
        tcp_addr,
        extra_tcp_addrs,
        local_http_addr,
        state,
        shutdown_tx,
    })
}

async fn handle_peer_session(state: Arc<HubState>, session: MuxSession) {
    let remote = session.remote_addr();
    let kind = session.kind().as_str();
    let (hub_node_id, hub_signing_key) = {
        let cfg = state.cfg.read().expect("hub cfg lock poisoned");
        (cfg.hub_node_id.clone(), cfg.hub_signing_key.clone())
    };
    let incoming = match accept_authenticated_or_pair_claim(
        &session,
        &hub_node_id,
        hub_signing_key.as_ref(),
        |id| state.lookup_peer(id),
        |peer_id| {
            let nodes = state.catalog_for_peer(peer_id);
            let ver = state.store.get_settings().ok().flatten().map(|s| s.version);
            (nodes, ver)
        },
        |code| state.claim_pair_invite(code),
    )
    .await
    {
        Ok(i) => i,
        Err(err) => {
            tracing::warn!(%remote, transport = kind, error = %err, "peer auth rejected");
            session.close(401, "auth failed");
            return;
        }
    };

    let authed = match incoming {
        IncomingSession::PairClaimed {
            node_id,
            disconnect_previous,
        } => {
            tracing::info!(
                node_id = %node_id,
                %remote,
                transport = kind,
                disconnect_previous,
                "redeemed single-use pairing invite"
            );
            if disconnect_previous {
                let stale: Vec<MuxSession> = state
                    .live_sessions
                    .read()
                    .await
                    .values()
                    .filter(|(peer_id, _)| peer_id == &node_id)
                    .map(|(_, sess)| sess.clone())
                    .collect();
                for sess in stale {
                    sess.close(403, "peer key rotated by pairing invite");
                }
            }
            session.close(0, "paired");
            return;
        }
        IncomingSession::Authenticated(a) => a,
    };

    let generation = state.next_gen.fetch_add(1, Ordering::Relaxed);
    let node_id = authed.node_id.clone();
    let is_spoke = matches!(authed.role, PeerRole::Spoke | PeerRole::SpokeClient);
    state
        .live_sessions
        .write()
        .await
        .insert(generation, (node_id.clone(), session.clone()));
    tracing::info!(
        node_id = %node_id,
        role = ?authed.role,
        transport = kind,
        kx = %authed.negotiated_kx,
        generation,
        "peer connected"
    );

    let mut spoke_mirror_stop: Option<tokio::sync::watch::Sender<bool>> = None;
    if is_spoke {
        let mut desc = authed.descriptor.unwrap_or_else(|| NodeDescriptor {
            node_id: node_id.clone(),
            label: state
                .peer_config(&node_id)
                .map(|p| p.label)
                .unwrap_or_else(|| node_id.clone()),
            environment_id: None,
            os: "unknown".into(),
            arch: "unknown".into(),
            tags: vec![],
            repos: vec![],
            status: NodeStatus::Online,
            last_seen_unix_ms: now_unix_ms(),
            exec_enabled: false,
            pending_outbox: 0,
        });
        desc.node_id = node_id.clone();
        desc.status = NodeStatus::Online;
        desc.last_seen_unix_ms = now_unix_ms();
        let _ = state.store.upsert_node(&desc);

        state.live_spokes.write().await.insert(
            node_id.clone(),
            LivePeer {
                generation,
                role: authed.role,
                session: session.clone(),
                descriptor: Some(desc),
            },
        );
        state.broadcast_catalog().await;

        let st_drain = Arc::clone(&state);
        let nid_drain = node_id.clone();
        let sess_drain = session.clone();
        tokio::spawn(async move {
            st_drain.drain_spoke_outbox(&nid_drain, sess_drain).await;
        });

        spoke_mirror_stop = Some(spawn_node_mirror(
            node_id.clone(),
            MirrorBackend::Spoke(session.clone()),
            state.store.clone(),
        ));
    }

    loop {
        let (send, mut recv) = match session.accept_bi().await {
            Ok(pair) => pair,
            Err(_) => break,
        };
        let st = Arc::clone(&state);
        let peer_id = node_id.clone();
        tokio::spawn(async move {
            let Ok(open) = read_json_frame::<_, StreamOpen>(&mut recv).await else {
                return;
            };
            match open {
                StreamOpen::Control => {
                    handle_control_stream(st, generation, &peer_id, is_spoke, send, recv).await;
                }
                StreamOpen::RpcStream {
                    target_node,
                    rpc_tag,
                    priority,
                    command_id,
                    ws_query,
                } => {
                    route_rpc_stream(
                        st,
                        &peer_id,
                        &target_node,
                        &rpc_tag,
                        priority,
                        command_id.as_deref(),
                        ws_query.as_deref(),
                        send,
                        recv,
                    )
                    .await;
                }
                StreamOpen::HttpProxy {
                    target_node,
                    priority,
                    method,
                    path_and_query,
                    headers,
                } => {
                    route_http_stream(
                        st,
                        &peer_id,
                        &target_node,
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
                    target_node,
                    command,
                    cwd,
                    timeout_secs,
                } => {
                    route_exec_stream(
                        st,
                        &peer_id,
                        &target_node,
                        command,
                        cwd,
                        timeout_secs,
                        send,
                        recv,
                    )
                    .await;
                }
            }
        });
    }

    if let Some(stop_tx) = spoke_mirror_stop {
        let _ = stop_tx.send(true);
    }
    state.live_sessions.write().await.remove(&generation);
    state.control_txs.write().await.remove(&generation);
    if is_spoke {
        let mut spokes = state.live_spokes.write().await;
        if spokes
            .get(&node_id)
            .is_some_and(|p| p.generation == generation)
        {
            let _ = spokes.remove(&node_id).map(|p| (p.role, p.descriptor));
            drop(spokes);
            let _ = state.store.mark_node_asleep(&node_id);
            state.broadcast_catalog().await;
            tracing::info!(node_id = %node_id, generation, "spoke disconnected; marked asleep");
        }
    } else {
        tracing::info!(node_id = %node_id, generation, "client disconnected");
    }
}

async fn handle_control_stream(
    state: Arc<HubState>,
    generation: u64,
    peer_id: &str,
    is_spoke: bool,
    mut send: MuxSendStream,
    mut recv: MuxRecvStream,
) {
    send.set_priority(StreamPriority::Control);
    let (tx, mut rx) = mpsc::channel::<ControlMessage>(64);
    state
        .control_txs
        .write()
        .await
        .insert(generation, (peer_id.to_owned(), tx.clone()));

    let nodes = state.catalog_for_peer(peer_id);
    let _ = tx.try_send(ControlMessage::CatalogSnapshot { nodes });
    if is_spoke && let Ok(Some(settings)) = state.store.get_settings() {
        let _ = tx.try_send(ControlMessage::SettingsPush {
            version: settings.version,
            settings_json: settings.settings_json,
        });
    }

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if write_json_frame(&mut send, &msg, true).await.is_err() {
                break;
            }
        }
    });

    while let Ok(msg) = read_json_frame::<_, ControlMessage>(&mut recv).await {
        match msg {
            ControlMessage::Ping { seq, sent_unix_ms } => {
                let _ = tx.try_send(ControlMessage::Pong { seq, sent_unix_ms });
            }
            ControlMessage::Pong { .. } => {}
            ControlMessage::UpdateDescriptor { mut descriptor } if is_spoke => {
                descriptor.node_id = peer_id.to_owned();
                descriptor.status = NodeStatus::Online;
                descriptor.last_seen_unix_ms = now_unix_ms();
                let _ = state.store.upsert_node(&descriptor);
                state.broadcast_catalog().await;
            }
            ControlMessage::CacheShellSnapshot { payload_json, .. } if is_spoke => {
                let _ = state.store.save_shell_snapshot(peer_id, &payload_json);
            }
            ControlMessage::CacheThreadSnapshot {
                thread_id,
                payload_json,
                ..
            } if is_spoke => {
                let _ = state
                    .store
                    .save_thread_snapshot(peer_id, &thread_id, &payload_json);
            }
            _ => {}
        }
    }

    writer.abort();
    state.control_txs.write().await.remove(&generation);
}

#[allow(clippy::too_many_arguments)]
async fn route_rpc_stream(
    state: Arc<HubState>,
    caller_peer_id: &str,
    selector: &str,
    rpc_tag: &str,
    priority: StreamPriority,
    command_id: Option<&str>,
    ws_query: Option<&str>,
    mut send: MuxSendStream,
    mut recv: MuxRecvStream,
) {
    send.set_priority(priority);
    let target = state
        .resolve_target_node_for_peer(Some(caller_peer_id), selector, false)
        .await
        .unwrap_or_else(|| selector.to_owned());

    if !state.peer_allows_proxy(caller_peer_id, &target) {
        let req_id = match read_frame(&mut recv).await {
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| {
                    v.get("id").and_then(|id| {
                        id.as_str()
                            .map(str::to_owned)
                            .or_else(|| id.as_u64().map(|n| n.to_string()))
                    })
                })
                .unwrap_or_else(|| "0".to_owned()),
            Err(_) => "0".to_owned(),
        };
        tracing::warn!(caller = caller_peer_id, target = %target, rpc_tag, "blocked RPC by peer ACL");
        let exit = synthetic_failure_exit(
            &req_id,
            "AccessDenied",
            &format!("peer '{caller_peer_id}' is not authorized to reach node '{target}'"),
        );
        let _ = write_json_frame(&mut send, &exit, false).await;
        let _ = send.finish_stream().await;
        return;
    }

    if target == state.hub_node_id() {
        let bridge = state.local_t3_bridge();
        handle_inbound_rpc_stream(
            bridge.as_ref(),
            Some(&state.store),
            &target,
            rpc_tag,
            priority,
            ws_query,
            send,
            recv,
        )
        .await;
        return;
    }

    let Some(spoke_sess) = state.live_spoke_session(&target).await else {
        // Spoke is asleep: serve cached snapshot for reads or enqueue idempotent commands durably!
        let Ok(req_bytes) = read_frame(&mut recv).await else {
            return;
        };
        let req_val: Value = serde_json::from_slice(&req_bytes).unwrap_or(Value::Null);
        let req_id = req_val
            .get("id")
            .and_then(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .or_else(|| v.as_u64().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "0".to_owned());

        if let Some(cid) = command_id
            && let Ok(env_json) = String::from_utf8(req_bytes)
            && state
                .store
                .enqueue_outbox(cid, &target, rpc_tag, &env_json)
                .is_ok()
        {
            state.broadcast_catalog().await;
            let queued = synthetic_queued_command_exit(&req_id, cid, &target);
            let _ = write_json_frame(&mut send, &queued, false).await;
            let _ = send.finish_stream().await;
            return;
        }

        let tid = extract_thread_id(rpc_tag, req_val.get("payload"));
        if let Some(cached) =
            try_cached_rpc_response(&state.store, &target, rpc_tag, tid.as_deref(), &req_id)
        {
            let _ = write_json_frame(&mut send, &cached, true).await;
            let _ = send.finish_stream().await;
            return;
        }

        let exit = synthetic_failure_exit(
            &req_id,
            "NodeAsleep",
            &format!("node '{target}' is currently asleep"),
        );
        let _ = write_json_frame(&mut send, &exit, false).await;
        let _ = send.finish_stream().await;
        return;
    };

    let Ok((mut out_send, out_recv)) = spoke_sess.open_bi(priority).await else {
        return;
    };
    let forward_open = StreamOpen::RpcStream {
        target_node: target,
        rpc_tag: rpc_tag.to_owned(),
        priority,
        command_id: command_id.map(str::to_owned),
        ws_query: ws_query.map(str::to_owned),
    };
    if write_json_frame(&mut out_send, &forward_open, false)
        .await
        .is_err()
    {
        return;
    }
    splice_frames(send, recv, out_send, out_recv).await;
}

#[allow(clippy::too_many_arguments)]
async fn route_http_stream(
    state: Arc<HubState>,
    caller_peer_id: &str,
    selector: &str,
    priority: StreamPriority,
    method: String,
    path_and_query: String,
    headers: Vec<(String, String)>,
    mut send: MuxSendStream,
    recv: MuxRecvStream,
) {
    send.set_priority(priority);

    // Serve central mirror and content-addressed blob requests directly on the hub.
    if path_and_query.starts_with("/_cluster/mirror/")
        || path_and_query.starts_with("/_cluster/blobs/")
    {
        let mut req_body = Vec::new();
        let mut recv = recv;
        loop {
            match read_frame(&mut recv).await {
                Ok(chunk) if chunk.is_empty() => break,
                Ok(chunk) => {
                    if req_body.len() + chunk.len() > MAX_HTTP_BODY_BYTES {
                        let _ = send_http_error(&mut send, 413, "request body exceeds limit").await;
                        return;
                    }
                    req_body.extend_from_slice(&chunk);
                }
                Err(FrameError::Eof) => break,
                Err(err) => {
                    let _ = send_http_error(&mut send, 400, &format!("frame read error: {err}"))
                        .await;
                    return;
                }
            }
        }
        let (status, resp_headers, body) = handle_cluster_mirror_or_blob_http(
            &state,
            Some(caller_peer_id),
            &method,
            &path_and_query,
            &headers,
            &req_body,
        );
        let head = t3_link_proto::wire::HttpResponseHead {
            status: status.as_u16(),
            headers: resp_headers,
        };
        if write_json_frame(&mut send, &head, false).await.is_ok() {
            if !method.eq_ignore_ascii_case("HEAD") {
                for chunk in body.chunks(STREAM_CHUNK_BYTES) {
                    if write_frame(&mut send, chunk, true).await.is_err() {
                        return;
                    }
                }
            }
            let _ = write_frame(&mut send, &[], false).await;
            let _ = send.finish_stream().await;
        }
        return;
    }

    let target = state
        .resolve_target_node_for_peer(Some(caller_peer_id), selector, false)
        .await
        .unwrap_or_else(|| selector.to_owned());

    if !state.peer_allows_proxy(caller_peer_id, &target) {
        tracing::warn!(caller = caller_peer_id, target = %target, %method, %path_and_query, "blocked HTTP proxy by peer ACL");
        let _ = send_http_error(
            &mut send,
            403,
            &format!("peer '{caller_peer_id}' is not authorized to reach node '{target}'"),
        )
        .await;
        return;
    }

    if target == state.hub_node_id() {
        let (local_url, local_token, local_mcp_token) = {
            let cfg = state.cfg.read().expect("hub cfg lock poisoned");
            (
                cfg.local_t3_url.clone(),
                cfg.local_t3_token.clone(),
                cfg.local_mcp_token.clone(),
            )
        };
        handle_inbound_http_stream(
            &state.http,
            local_url.as_deref(),
            local_token.as_deref(),
            local_mcp_token.as_deref(),
            priority,
            method,
            path_and_query,
            headers,
            send,
            recv,
        )
        .await;
        return;
    }

    let Some(spoke_sess) = state.live_spoke_session(&target).await else {
        let _ = send_http_error(
            &mut send,
            503,
            &format!("node '{target}' is asleep — will resume automatically when awake"),
        )
        .await;
        return;
    };
    let Ok((mut out_send, out_recv)) = spoke_sess.open_bi(priority).await else {
        let _ = send_http_error(&mut send, 502, "failed to open spoke stream").await;
        return;
    };
    let forward_open = StreamOpen::HttpProxy {
        target_node: target,
        priority,
        method,
        path_and_query,
        headers,
    };
    if write_json_frame(&mut out_send, &forward_open, false)
        .await
        .is_err()
    {
        let _ = send_http_error(&mut send, 502, "failed to send spoke header").await;
        return;
    }
    splice_frames(send, recv, out_send, out_recv).await;
}

#[allow(clippy::too_many_arguments)]
async fn route_exec_stream(
    state: Arc<HubState>,
    caller_peer_id: &str,
    selector: &str,
    command: Vec<String>,
    cwd: Option<String>,
    timeout_secs: u64,
    mut send: MuxSendStream,
    recv: MuxRecvStream,
) {
    let target = state
        .resolve_target_node_for_peer(Some(caller_peer_id), selector, true)
        .await
        .unwrap_or_else(|| selector.to_owned());

    if !state.peer_allows_exec(caller_peer_id, &target) {
        tracing::warn!(caller = caller_peer_id, target = %target, "blocked NodeExec by peer ACL");
        let _ = write_json_frame(
            &mut send,
            &t3_link_proto::wire::ExecStreamEvent::Error {
                message: format!(
                    "access denied: peer '{caller_peer_id}' is not authorized to exec on '{target}'"
                ),
            },
            false,
        )
        .await;
        let _ = send.finish_stream().await;
        return;
    }

    if target == state.hub_node_id() {
        let exec_enabled = state
            .cfg
            .read()
            .expect("hub cfg lock poisoned")
            .local_exec_enabled;
        handle_local_exec_stream(exec_enabled, command, cwd, timeout_secs, send).await;
        return;
    }

    let Some(spoke_sess) = state.live_spoke_session(&target).await else {
        let _ = write_json_frame(
            &mut send,
            &t3_link_proto::wire::ExecStreamEvent::Error {
                message: format!("node '{target}' is currently asleep"),
            },
            false,
        )
        .await;
        let _ = send.finish_stream().await;
        return;
    };
    let Ok((mut out_send, out_recv)) = spoke_sess.open_bi(StreamPriority::Interactive).await else {
        return;
    };
    if write_json_frame(
        &mut out_send,
        &StreamOpen::NodeExec {
            target_node: target,
            command,
            cwd,
            timeout_secs,
        },
        false,
    )
    .await
    .is_err()
    {
        return;
    }
    splice_frames(send, recv, out_send, out_recv).await;
}

fn build_hub_router(state: Arc<HubState>) -> Router {
    Router::new()
        .route("/_cluster/health", get(api_health))
        .route("/_cluster/nodes", get(api_nodes))
        .route("/_cluster/outbox", get(api_outbox))
        .route("/_cluster/settings", get(api_get_settings).put(api_put_settings))
        .route("/_cluster/reload", post(api_reload))
        .route("/_cluster/pair-invite", post(api_pair_invite))
        .route("/_cluster/exec", post(api_exec))
        .route("/_cluster/mirror/nodes", get(api_mirror_nodes))
        .route("/_cluster/mirror/search", get(api_mirror_search))
        .route("/_cluster/mirror/nodes/{node}/shell", get(api_mirror_node_shell))
        .route(
            "/_cluster/mirror/nodes/{node}/threads/{thread_id}",
            get(api_mirror_node_thread),
        )
        .route(
            "/_cluster/mirror/nodes/{node}/threads/{thread_id}/bundle",
            get(api_mirror_get_bundle).put(api_mirror_put_bundle),
        )
        .route(
            "/_cluster/blobs/{sha256}",
            get(api_blob_get).head(api_blob_head).put(api_blob_put),
        )
        .route("/nodes/{node}/ws", get(api_node_ws))
        .route("/nodes/{node}/{*path}", any(api_node_http))
        .route("/ws", get(api_default_ws))
        .route("/{*path}", any(api_default_http))
        .route("/", any(api_root_http))
        .layer(DefaultBodyLimit::max(MAX_HTTP_BODY_BYTES))
        .with_state(state)
}

async fn api_health(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    let nodes = state.store.list_nodes().unwrap_or_default();
    let online = nodes.iter().filter(|n| n.status == NodeStatus::Online).count();
    let cfg = state.cfg_snapshot();
    Json(serde_json::json!({
        "ok": true,
        "role": "hub",
        "hubNodeId": cfg.hub_node_id,
        "strictPq": cfg.strict_pq,
        "certPin": cfg.cert_sha256_pin,
        "nodesTotal": nodes.len(),
        "nodesOnline": online,
        "peersConfigured": cfg.peers.len(),
    }))
}

async fn api_nodes(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    let hub_id = state.hub_node_id();
    match state.store.list_nodes() {
        Ok(nodes) => Json(serde_json::json!({
            "hubNodeId": hub_id,
            "nodes": nodes,
        }))
        .into_response(),
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_reload(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    match state.reload_config().await {
        Ok(peers) => Json(serde_json::json!({ "ok": true, "peersConfigured": peers })).into_response(),
        Err(err) => plain_response(StatusCode::BAD_REQUEST, &err.to_string()),
    }
}

async fn api_pair_invite(
    State(state): State<Arc<HubState>>,
    body: Option<Json<PairInviteRequest>>,
) -> impl IntoResponse {
    let req = match body {
        Some(Json(r)) => r,
        None => serde_json::from_str::<PairInviteRequest>("{}").expect("defaults valid"),
    };
    match state.create_pair_invite(req) {
        Ok(resp) => Json(resp).into_response(),
        Err((status, msg)) => plain_response(status, &msg),
    }
}

async fn api_outbox(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    match state.store.list_pending_outbox(None) {
        Ok(entries) => Json(serde_json::json!({ "pending": entries })).into_response(),
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_get_settings(State(state): State<Arc<HubState>>) -> impl IntoResponse {
    match state.store.get_settings() {
        Ok(Some(s)) => Json(s).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_put_settings(State(state): State<Arc<HubState>>, body: Bytes) -> impl IntoResponse {
    let Ok(text) = String::from_utf8(body.to_vec()) else {
        return plain_response(StatusCode::BAD_REQUEST, "settings must be UTF-8 JSON");
    };
    if serde_json::from_str::<Value>(&text).is_err() {
        return plain_response(StatusCode::BAD_REQUEST, "invalid JSON");
    }
    match state.store.set_settings(&text) {
        Ok(saved) => {
            state
                .broadcast_control(ControlMessage::SettingsPush {
                    version: saved.version,
                    settings_json: saved.settings_json.clone(),
                })
                .await;
            Json(saved).into_response()
        }
        Err(err) => plain_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
    }
}

async fn api_exec(
    State(state): State<Arc<HubState>>,
    Json(req): Json<ExecRequestBody>,
) -> impl IntoResponse {
    let target = state
        .resolve_target_node(&req.target)
        .await
        .unwrap_or(req.target);
    let timeout = req.timeout_secs.unwrap_or(120);
    if target == state.hub_node_id() {
        let exec_enabled = state
            .cfg
            .read()
            .expect("hub cfg lock poisoned")
            .local_exec_enabled;
        return match run_local_exec_collected(
            &target,
            exec_enabled,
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
    let Some(session) = state.live_spoke_session(&target).await else {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &format!("node '{target}' is currently asleep"),
        );
    };
    match run_remote_exec_collected(&session, &target, req.command, req.cwd, timeout).await {
        Ok(resp) => Json(resp).into_response(),
        Err(err) => plain_response(StatusCode::BAD_GATEWAY, &err.to_string()),
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_pairs(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(part), String::new()),
        })
        .collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, bytes);
    let mut out = String::with_capacity(64);
    for b in digest.as_ref() {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn json_resp(status: StatusCode, value: Value) -> (StatusCode, Vec<(String, String)>, Vec<u8>) {
    (
        status,
        vec![("content-type".to_owned(), "application/json".to_owned())],
        serde_json::to_vec(&value).unwrap_or_default(),
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutBundlePayload {
    branch: Option<String>,
    tip: String,
    snapshot: String,
    repo_canonical_key: Option<String>,
    bundle_sha256: String,
    bundle_bytes: u64,
}

fn handle_cluster_mirror_or_blob_http(
    state: &HubState,
    caller_peer_id: Option<&str>,
    method: &str,
    path_and_query: &str,
    headers: &[(String, String)],
    req_body: &[u8],
) -> (StatusCode, Vec<(String, String)>, Vec<u8>) {
    let (raw_path, raw_query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, q),
        None => (path_and_query, ""),
    };

    if let Some(sha_raw) = raw_path.strip_prefix("/_cluster/blobs/") {
        let sha256 = percent_decode(sha_raw).to_ascii_lowercase();
        if !is_valid_sha256_hex(&sha256) {
            return json_resp(
                StatusCode::BAD_REQUEST,
                serde_json::json!({ "error": "invalid sha256 hex digest" }),
            );
        }
        if method.eq_ignore_ascii_case("PUT") {
            let actual = sha256_hex(req_body);
            if actual != sha256 {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    serde_json::json!({
                        "error": format!("sha256 mismatch: expected {sha256}, got {actual}")
                    }),
                );
            }
            let content_type = header_value(headers, "content-type")
                .unwrap_or("application/octet-stream");
            let kind = header_value(headers, "x-t3-blob-kind").unwrap_or("attachment");
            return match state.store.put_blob(
                &sha256,
                content_type,
                kind,
                req_body,
                DEFAULT_MAX_BLOB_STORE_BYTES,
            ) {
                Ok(meta) => json_resp(StatusCode::OK, serde_json::to_value(meta).unwrap_or_default()),
                Err(err) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": err.to_string() }),
                ),
            };
        }
        if method.eq_ignore_ascii_case("HEAD") {
            return match state.store.head_blob(&sha256) {
                Ok(Some(meta)) => (
                    StatusCode::OK,
                    vec![
                        ("content-type".to_owned(), meta.content_type),
                        ("content-length".to_owned(), meta.size_bytes.to_string()),
                        ("x-t3-blob-kind".to_owned(), meta.kind),
                    ],
                    Vec::new(),
                ),
                Ok(None) => json_resp(StatusCode::NOT_FOUND, serde_json::json!({ "error": "blob not found" })),
                Err(err) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": err.to_string() }),
                ),
            };
        }
        if method.eq_ignore_ascii_case("GET") {
            return match state.store.get_blob(&sha256) {
                Ok(Some((meta, bytes))) => (
                    StatusCode::OK,
                    vec![
                        ("content-type".to_owned(), meta.content_type),
                        ("cache-control".to_owned(), "private, max-age=31536000, immutable".to_owned()),
                        ("x-t3-blob-kind".to_owned(), meta.kind),
                    ],
                    bytes,
                ),
                Ok(None) => json_resp(StatusCode::NOT_FOUND, serde_json::json!({ "error": "blob not found" })),
                Err(err) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": err.to_string() }),
                ),
            };
        }
        return json_resp(StatusCode::METHOD_NOT_ALLOWED, serde_json::json!({ "error": "method not allowed" }));
    }

    let rest = raw_path.strip_prefix("/_cluster/mirror/").unwrap_or("");
    let segments: Vec<String> = rest
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_decode)
        .collect();
    let seg_refs: Vec<&str> = segments.iter().map(String::as_str).collect();

    if method.eq_ignore_ascii_case("GET") && seg_refs == ["nodes"] {
        let nodes = match caller_peer_id {
            Some(peer_id) => state.catalog_for_peer(peer_id),
            None => state.store.list_nodes().unwrap_or_default(),
        };
        let summaries: Vec<Value> = nodes
            .into_iter()
            .map(|n| {
                let (shell_updated, cached_threads) = state
                    .store
                    .mirror_summary_for_node(&n.node_id)
                    .unwrap_or((None, 0));
                serde_json::json!({
                    "nodeId": n.node_id,
                    "environmentId": n.environment_id,
                    "label": n.label,
                    "status": n.status,
                    "lastSeenUnixMs": n.last_seen_unix_ms,
                    "shellUpdatedUnixMs": shell_updated,
                    "cachedThreads": cached_threads,
                })
            })
            .collect();
        return json_resp(StatusCode::OK, serde_json::json!({ "nodes": summaries }));
    }

    if method.eq_ignore_ascii_case("GET") && seg_refs == ["search"] {
        let pairs = parse_query_pairs(raw_query);
        let q = pairs
            .iter()
            .find(|(k, _)| k == "q")
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        let node_filter = pairs
            .iter()
            .find(|(k, _)| k == "node")
            .map(|(_, v)| v.as_str())
            .filter(|v| !v.is_empty());
        let limit = pairs
            .iter()
            .find(|(k, _)| k == "limit")
            .and_then(|(_, v)| v.parse::<usize>().ok())
            .unwrap_or(25);
        if let (Some(peer_id), Some(node_id)) = (caller_peer_id, node_filter)
            && !state.peer_allows_proxy(peer_id, node_id)
        {
            return json_resp(StatusCode::FORBIDDEN, serde_json::json!({ "error": "forbidden" }));
        }
        let mut hits = state
            .store
            .search_threads(q, node_filter, limit)
            .unwrap_or_default();
        if let Some(peer_id) = caller_peer_id {
            hits.retain(|hit| state.peer_allows_proxy(peer_id, &hit.node_id));
        }
        return json_resp(StatusCode::OK, serde_json::json!({ "hits": hits }));
    }

    if method.eq_ignore_ascii_case("GET")
        && seg_refs.len() == 3
        && seg_refs[0] == "nodes"
        && seg_refs[2] == "shell"
    {
        let node_id = seg_refs[1];
        if let Some(peer_id) = caller_peer_id
            && !state.peer_allows_proxy(peer_id, node_id)
        {
            return json_resp(StatusCode::FORBIDDEN, serde_json::json!({ "error": "forbidden" }));
        }
        let node_desc = state
            .store
            .list_nodes()
            .ok()
            .and_then(|ns| ns.into_iter().find(|n| n.node_id == node_id));
        let Some((stored_json, updated_ms)) = state.store.get_shell_snapshot(node_id).ok().flatten()
        else {
            return json_resp(
                StatusCode::NOT_FOUND,
                serde_json::json!({
                    "error": format!("no mirrored shell snapshot cached for node '{node_id}'")
                }),
            );
        };
        let Some(snapshot) = extract_shell_snapshot(&stored_json) else {
            return json_resp(
                StatusCode::NOT_FOUND,
                serde_json::json!({ "error": "cached shell snapshot malformed" }),
            );
        };
        return json_resp(
            StatusCode::OK,
            serde_json::json!({
                "nodeId": node_id,
                "environmentId": node_desc.as_ref().and_then(|n| n.environment_id.clone()),
                "label": node_desc.as_ref().map(|n| n.label.clone()).unwrap_or_else(|| node_id.to_owned()),
                "status": node_desc.as_ref().map(|n| n.status).unwrap_or(NodeStatus::Asleep),
                "updatedUnixMs": updated_ms,
                "snapshot": snapshot,
            }),
        );
    }

    if method.eq_ignore_ascii_case("GET")
        && seg_refs.len() == 4
        && seg_refs[0] == "nodes"
        && seg_refs[2] == "threads"
    {
        let node_id = seg_refs[1];
        let thread_id = seg_refs[3];
        if let Some(peer_id) = caller_peer_id
            && !state.peer_allows_proxy(peer_id, node_id)
        {
            return json_resp(StatusCode::FORBIDDEN, serde_json::json!({ "error": "forbidden" }));
        }
        let node_desc = state
            .store
            .list_nodes()
            .ok()
            .and_then(|ns| ns.into_iter().find(|n| n.node_id == node_id));
        let Some((stored_json, updated_ms)) = state
            .store
            .get_thread_snapshot(node_id, thread_id)
            .ok()
            .flatten()
        else {
            return json_resp(
                StatusCode::NOT_FOUND,
                serde_json::json!({
                    "error": format!("no mirrored thread '{thread_id}' cached for node '{node_id}'")
                }),
            );
        };
        let Some(projection) = extract_thread_projection(&stored_json) else {
            return json_resp(
                StatusCode::NOT_FOUND,
                serde_json::json!({ "error": "cached thread projection malformed" }),
            );
        };
        return json_resp(
            StatusCode::OK,
            serde_json::json!({
                "nodeId": node_id,
                "environmentId": node_desc.as_ref().and_then(|n| n.environment_id.clone()),
                "label": node_desc.as_ref().map(|n| n.label.clone()).unwrap_or_else(|| node_id.to_owned()),
                "status": node_desc.as_ref().map(|n| n.status).unwrap_or(NodeStatus::Asleep),
                "updatedUnixMs": updated_ms,
                "projection": projection,
            }),
        );
    }

    if seg_refs.len() == 5
        && seg_refs[0] == "nodes"
        && seg_refs[2] == "threads"
        && seg_refs[4] == "bundle"
    {
        let node_id = seg_refs[1];
        let thread_id = seg_refs[3];
        if method.eq_ignore_ascii_case("GET") {
            if let Some(peer_id) = caller_peer_id
                && !state.peer_allows_proxy(peer_id, node_id)
            {
                return json_resp(StatusCode::FORBIDDEN, serde_json::json!({ "error": "forbidden" }));
            }
            return match state.store.get_thread_bundle(node_id, thread_id) {
                Ok(Some(rec)) => {
                    json_resp(StatusCode::OK, serde_json::to_value(rec).unwrap_or_default())
                }
                Ok(None) => json_resp(
                    StatusCode::NOT_FOUND,
                    serde_json::json!({ "error": "no WIP bundle cached for thread" }),
                ),
                Err(err) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": err.to_string() }),
                ),
            };
        }
        if method.eq_ignore_ascii_case("PUT") {
            if let Some(peer_id) = caller_peer_id
                && peer_id != node_id
            {
                return json_resp(
                    StatusCode::FORBIDDEN,
                    serde_json::json!({ "error": "nodes may only publish bundles for themselves" }),
                );
            }
            let Ok(payload) = serde_json::from_slice::<PutBundlePayload>(req_body) else {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    serde_json::json!({ "error": "invalid bundle metadata JSON" }),
                );
            };
            if !is_valid_sha256_hex(&payload.bundle_sha256) {
                return json_resp(
                    StatusCode::BAD_REQUEST,
                    serde_json::json!({ "error": "invalid bundleSha256" }),
                );
            }
            let record = ThreadBundleRecord {
                node_id: node_id.to_owned(),
                thread_id: thread_id.to_owned(),
                branch: payload.branch,
                tip: payload.tip,
                snapshot: payload.snapshot,
                repo_canonical_key: payload.repo_canonical_key,
                bundle_sha256: payload.bundle_sha256,
                bundle_bytes: payload.bundle_bytes,
                updated_unix_ms: now_unix_ms(),
            };
            return match state.store.save_thread_bundle(&record) {
                Ok(()) => json_resp(StatusCode::OK, serde_json::to_value(record).unwrap_or_default()),
                Err(err) => json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": err.to_string() }),
                ),
            };
        }
        return json_resp(
            StatusCode::METHOD_NOT_ALLOWED,
            serde_json::json!({ "error": "method not allowed" }),
        );
    }

    json_resp(
        StatusCode::NOT_FOUND,
        serde_json::json!({ "error": "unknown mirror path" }),
    )
}

async fn api_mirror_nodes(State(state): State<Arc<HubState>>) -> Response {
    let (status, headers, body) = handle_cluster_mirror_or_blob_http(
        &state,
        None,
        "GET",
        "/_cluster/mirror/nodes",
        &[],
        &[],
    );
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_mirror_search(
    State(state): State<Arc<HubState>>,
    uri: http::Uri,
) -> Response {
    let pq = uri
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or("/_cluster/mirror/search");
    let (status, headers, body) =
        handle_cluster_mirror_or_blob_http(&state, None, "GET", pq, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_mirror_node_shell(
    State(state): State<Arc<HubState>>,
    Path(node): Path<String>,
) -> Response {
    let path = format!("/_cluster/mirror/nodes/{node}/shell");
    let (status, headers, body) =
        handle_cluster_mirror_or_blob_http(&state, None, "GET", &path, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_mirror_node_thread(
    State(state): State<Arc<HubState>>,
    Path((node, thread_id)): Path<(String, String)>,
) -> Response {
    let path = format!("/_cluster/mirror/nodes/{node}/threads/{thread_id}");
    let (status, headers, body) =
        handle_cluster_mirror_or_blob_http(&state, None, "GET", &path, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_mirror_get_bundle(
    State(state): State<Arc<HubState>>,
    Path((node, thread_id)): Path<(String, String)>,
) -> Response {
    let path = format!("/_cluster/mirror/nodes/{node}/threads/{thread_id}/bundle");
    let (status, headers, body) =
        handle_cluster_mirror_or_blob_http(&state, None, "GET", &path, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_mirror_put_bundle(
    State(state): State<Arc<HubState>>,
    Path((node, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/_cluster/mirror/nodes/{node}/threads/{thread_id}/bundle");
    let hdrs = collect_headers(&headers);
    let (status, resp_headers, resp_body) =
        handle_cluster_mirror_or_blob_http(&state, None, "PUT", &path, &hdrs, &body);
    build_axum_response(status.as_u16(), &resp_headers, Bytes::from(resp_body))
}

async fn api_blob_get(
    State(state): State<Arc<HubState>>,
    Path(sha256): Path<String>,
) -> Response {
    let path = format!("/_cluster/blobs/{sha256}");
    let (status, headers, body) =
        handle_cluster_mirror_or_blob_http(&state, None, "GET", &path, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::from(body))
}

async fn api_blob_head(
    State(state): State<Arc<HubState>>,
    Path(sha256): Path<String>,
) -> Response {
    let path = format!("/_cluster/blobs/{sha256}");
    let (status, headers, _body) =
        handle_cluster_mirror_or_blob_http(&state, None, "HEAD", &path, &[], &[]);
    build_axum_response(status.as_u16(), &headers, Bytes::new())
}

async fn api_blob_put(
    State(state): State<Arc<HubState>>,
    Path(sha256): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/_cluster/blobs/{sha256}");
    let hdrs = collect_headers(&headers);
    let (status, resp_headers, resp_body) =
        handle_cluster_mirror_or_blob_http(&state, None, "PUT", &path, &hdrs, &body);
    build_axum_response(status.as_u16(), &resp_headers, Bytes::from(resp_body))
}

async fn api_default_ws(
    State(state): State<Arc<HubState>>,
    Query(params): Query<Vec<(String, String)>>,
    ws: WebSocketUpgrade,
) -> Response {
    let node = state.hub_node_id();
    upgrade_ws_for_node(state, node, params, ws).await
}

async fn api_node_ws(
    State(state): State<Arc<HubState>>,
    Path(node): Path<String>,
    Query(params): Query<Vec<(String, String)>>,
    ws: WebSocketUpgrade,
) -> Response {
    upgrade_ws_for_node(state, node, params, ws).await
}

async fn upgrade_ws_for_node(
    state: Arc<HubState>,
    selector: String,
    params: Vec<(String, String)>,
    ws: WebSocketUpgrade,
) -> Response {
    let target = state
        .resolve_target_node(&selector)
        .await
        .unwrap_or(selector);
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
            if node_id == st.hub_node_id()
                && let Some(bridge) = st.local_t3_bridge()
            {
                return RpcTarget::Local(bridge);
            }
            let session = st
                .live_spokes
                .try_read()
                .ok()
                .and_then(|map| map.get(node_id).filter(|p| !p.session.is_closed()).map(|p| p.session.clone()));
            RpcTarget::Remote {
                session,
                target_node: node_id.to_owned(),
            }
        })
        .await;
    })
}

async fn api_root_http(
    State(state): State<Arc<HubState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let node = state.hub_node_id();
    proxy_hub_http(state, node, "/".to_owned(), method, headers, body).await
}

async fn api_default_http(
    State(state): State<Arc<HubState>>,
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
    let node = state.hub_node_id();
    proxy_hub_http(state, node, pq, method, headers, body).await
}

async fn api_node_http(
    State(state): State<Arc<HubState>>,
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
    proxy_hub_http(state, node, pq, method, headers, body).await
}

async fn proxy_hub_http(
    state: Arc<HubState>,
    selector: String,
    path_and_query: String,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let target = state
        .resolve_target_node(&selector)
        .await
        .unwrap_or(selector);
    if target == state.hub_node_id() {
        let (local_url, local_token, local_mcp_token) = {
            let cfg = state.cfg.read().expect("hub cfg lock poisoned");
            (
                cfg.local_t3_url.clone(),
                cfg.local_t3_token.clone(),
                cfg.local_mcp_token.clone(),
            )
        };
        let Some(base_url) = local_url.as_deref() else {
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, "hub has no local t3 serve");
        };
        let hdrs = collect_headers(&headers);
        let token = select_local_token(
            &path_and_query,
            local_token.as_deref(),
            local_mcp_token.as_deref(),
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

    let Some(session) = state.live_spoke_session(&target).await else {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &format!("node '{target}' is currently asleep"),
        );
    };
    forward_http_over_mux(&session, &target, &method, &path_and_query, &headers, body).await
}
