use serde::{Deserialize, Serialize};

use crate::priority::StreamPriority;

pub const PROTOCOL_VERSION: u16 = 1;
pub const ALPN_PROTOCOL: &[u8] = b"t3-link/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerRole {
    Hub,
    Spoke,
    Client,
    /// Dual role used by laptop desktop daemons that act as both a spoke and a UI client.
    SpokeClient,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeStatus {
    Online,
    Asleep,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoInfo {
    pub project_id: String,
    pub title: String,
    pub workspace_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeDescriptor {
    pub node_id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    pub os: String,
    pub arch: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub repos: Vec<RepoInfo>,
    pub status: NodeStatus,
    pub last_seen_unix_ms: u64,
    #[serde(default)]
    pub exec_enabled: bool,
    #[serde(default)]
    pub pending_outbox: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthProofWire {
    pub alg: String,
    pub key_id: String,
    /// Base64url-unpadded proof bytes (MAC tag or PQC signature, or length-prefixed hybrid pair).
    pub proof_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientHello {
    pub protocol_version: u16,
    pub node_id: String,
    pub role: PeerRole,
    pub client_nonce_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub descriptor: Option<NodeDescriptor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairClaimRequest {
    pub protocol_version: u16,
    pub pair_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairClaimResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// First JSON frame sent on the initial control stream. `PairClaim` requires `pair_code`
/// (absent in `ClientHello`), keeping existing peers wire-compatible.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ClientFirstFrame {
    PairClaim(PairClaimRequest),
    Hello(ClientHello),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerChallenge {
    pub protocol_version: u16,
    pub hub_node_id: String,
    pub server_nonce_b64: String,
    pub negotiated_kx: String,
    pub server_proof: AuthProofWire,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientAuth {
    pub client_proof: AuthProofWire,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerAuthResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub cluster_nodes: Vec<NodeDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_version: Option<u64>,
}

/// First frame sent on every bidirectional application stream after handshake completes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamOpen {
    /// Persistent control stream (heartbeat, node catalog updates, settings sync, outbox drain).
    Control,
    /// Independent per-request Effect RPC call or subscription (eliminates HoL blocking).
    RpcStream {
        target_node: String,
        rpc_tag: String,
        priority: StreamPriority,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ws_query: Option<String>,
    },
    /// Proxied HTTP/1.1 request (REST API, `/mcp`, `/api/assets/*`, attachments).
    HttpProxy {
        target_node: String,
        priority: StreamPriority,
        method: String,
        path_and_query: String,
        headers: Vec<(String, String)>,
    },
    /// Lightweight remote command execution (`run_on_node`) routed by node ID or capability tag.
    NodeExec {
        target_node: String,
        command: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default)]
        timeout_secs: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    Ping { seq: u64, sent_unix_ms: u64 },
    Pong { seq: u64, sent_unix_ms: u64 },
    UpdateDescriptor { descriptor: NodeDescriptor },
    CatalogSnapshot { nodes: Vec<NodeDescriptor> },
    CacheShellSnapshot { node_id: String, payload_json: String },
    CacheThreadSnapshot { node_id: String, thread_id: String, payload_json: String },
    SettingsPush { version: u64, settings_json: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpResponseHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExecStreamEvent {
    Stdout { data_b64: String },
    Stderr { data_b64: String },
    Exit { code: i32, timed_out: bool },
    Error { message: String },
}
