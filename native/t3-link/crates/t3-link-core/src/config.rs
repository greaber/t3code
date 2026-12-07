use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use t3_link_proto::auth::{AuthAlg, LocalKeyRecord, TrustedKeyRecord, generate_keypair, random_key_id};
use t3_link_proto::wire::{NodeDescriptor, PeerRole};
use t3_link_transport::tls::{CertKeyKind, generate_self_signed_cert};

fn default_true() -> bool {
    true
}

fn default_fallback_delay_ms() -> u64 {
    400
}

fn default_server_name() -> String {
    "t3-link.local".to_owned()
}

pub fn default_acl_targets_for_roles(roles: &[PeerRole]) -> Vec<String> {
    if roles
        .iter()
        .any(|r| matches!(r, PeerRole::Client | PeerRole::SpokeClient))
    {
        vec!["*".to_owned()]
    } else {
        Vec::new()
    }
}

fn target_matches_rules(rules: &[String], target_node_id: &str, target_tags: &[String]) -> bool {
    rules.iter().any(|rule| {
        if rule == "*" {
            return true;
        }
        if let Some(tag) = rule.strip_prefix("tag:") {
            return target_tags.iter().any(|t| t == tag);
        }
        rule == target_node_id
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerConfig {
    pub node_id: String,
    pub label: String,
    #[serde(default)]
    pub allowed_roles: Vec<PeerRole>,
    #[serde(default)]
    pub trusted_keys: Vec<TrustedKeyRecord>,
    /// Target nodes this peer may reach over `RpcStream` / `HttpProxy` (`node_id`, `tag:<name>`, or `"*"`).
    /// When omitted, controller roles (`client`, `spoke_client`) default to `["*"]` and `spoke` defaults to `[]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_proxy_to: Option<Vec<String>>,
    /// Target nodes this peer may run `NodeExec` against (`node_id`, `tag:<name>`, or `"*"`).
    /// When omitted, controller roles (`client`, `spoke_client`) default to `["*"]` and `spoke` defaults to `[]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_exec_to: Option<Vec<String>>,
}

impl PeerConfig {
    pub fn effective_proxy_rules(&self) -> Vec<String> {
        self.allow_proxy_to
            .clone()
            .unwrap_or_else(|| default_acl_targets_for_roles(&self.allowed_roles))
    }

    pub fn effective_exec_rules(&self) -> Vec<String> {
        self.allow_exec_to
            .clone()
            .unwrap_or_else(|| default_acl_targets_for_roles(&self.allowed_roles))
    }

    pub fn allows_proxy(&self, target_node_id: &str, target_tags: &[String]) -> bool {
        if target_node_id == self.node_id {
            return true;
        }
        let rules = self.effective_proxy_rules();
        target_matches_rules(&rules, target_node_id, target_tags)
    }

    pub fn allows_exec(&self, target_node_id: &str, target_tags: &[String]) -> bool {
        let rules = self.effective_exec_rules();
        target_matches_rules(&rules, target_node_id, target_tags)
    }

    pub fn allows_catalog_entry(&self, node: &NodeDescriptor) -> bool {
        node.node_id == self.node_id
            || self.allows_proxy(&node.node_id, &node.tags)
            || self.allows_exec(&node.node_id, &node.tags)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubConfig {
    pub hub_node_id: String,
    pub label: String,
    pub quic_bind: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_quic_binds: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_fallback_bind: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_tcp_fallback_binds: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_http_bind: Option<String>,
    pub db_path: PathBuf,
    pub cert_pem_path: PathBuf,
    pub key_pem_path: PathBuf,
    pub cert_sha256_pin: String,
    #[serde(default = "default_true")]
    pub strict_pq: bool,
    #[serde(default = "default_server_name")]
    pub public_server_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_quic_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_tcp_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_signing_key: Option<LocalKeyRecord>,
    #[serde(default)]
    pub hub_trusted_keys: Vec<TrustedKeyRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_t3_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_t3_token: Option<String>,
    #[serde(default)]
    pub local_tags: Vec<String>,
    #[serde(default)]
    pub local_exec_enabled: bool,
    #[serde(default)]
    pub peers: Vec<PeerConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeConfig {
    pub node_id: String,
    pub label: String,
    pub role: PeerRole,
    pub hub_quic_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_tcp_fallback_endpoint: Option<String>,
    #[serde(default = "default_server_name")]
    pub hub_server_name: String,
    pub pinned_cert_sha256: Vec<String>,
    #[serde(default = "default_true")]
    pub strict_pq: bool,
    pub local_key: LocalKeyRecord,
    #[serde(default)]
    pub hub_trusted_keys: Vec<TrustedKeyRecord>,
    pub default_target_node: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_http_bind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_t3_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_t3_token: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub exec_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db_path: Option<PathBuf>,
    #[serde(default = "default_fallback_delay_ms")]
    pub fallback_delay_ms: u64,
}

pub fn write_secret_file(path: &Path, contents: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, contents)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

pub fn load_toml<T: for<'de> Deserialize<'de>>(path: &Path) -> anyhow::Result<T> {
    let raw = std::fs::read_to_string(path)?;
    Ok(toml::from_str(&raw)?)
}

pub fn save_toml<T: Serialize>(path: &Path, value: &T) -> anyhow::Result<()> {
    let raw = toml::to_string_pretty(value)?;
    write_secret_file(path, &raw)?;
    Ok(())
}

pub struct InitHubParams {
    pub dir: PathBuf,
    pub hub_node_id: String,
    pub label: String,
    pub quic_bind: String,
    pub tcp_fallback_bind: Option<String>,
    pub local_http_bind: String,
    pub public_host: String,
    pub cert_kind: CertKeyKind,
    pub hub_auth_alg: AuthAlg,
    pub local_t3_url: Option<String>,
    pub local_tags: Vec<String>,
    pub local_exec_enabled: bool,
}

/// Initializes a new hub directory with a fresh ML-DSA-65 (or P-384) TLS certificate,
/// SPKI/DER SHA-256 pin, and algorithm-agile post-quantum hub identity key (never Ed25519).
pub fn init_hub(params: InitHubParams) -> anyhow::Result<(PathBuf, HubConfig)> {
    std::fs::create_dir_all(&params.dir)?;
    let cert_path = params.dir.join("hub-cert.pem");
    let key_path = params.dir.join("hub-key.pem");
    let db_path = params.dir.join("hub-state.sqlite");
    let cfg_path = params.dir.join("hub.toml");

    let mut sans = vec![
        params.public_host.clone(),
        "t3-link.local".to_owned(),
        "localhost".to_owned(),
        "127.0.0.1".to_owned(),
    ];
    sans.sort();
    sans.dedup();
    let generated = generate_self_signed_cert(&params.hub_node_id, &sans, params.cert_kind)?;
    write_secret_file(&cert_path, &generated.cert_pem)?;
    write_secret_file(&key_path, &generated.key_pem)?;

    // RFC 6066 forbids IP literals inside TLS SNI; pin-verified raw-IP hubs use a DNS SNI label.
    let public_server_name = if params.public_host.parse::<std::net::IpAddr>().is_ok() {
        default_server_name()
    } else {
        params.public_host.clone()
    };

    let (hub_signing_key, hub_trusted_keys) = match params.hub_auth_alg {
        AuthAlg::PskBlake3V1 => (None, Vec::new()),
        alg => {
            let key_id = random_key_id(&params.hub_node_id)?;
            let (sk, vk) = generate_keypair(key_id, alg)?;
            (Some(sk), vec![vk])
        }
    };

    let quic_port = params
        .quic_bind
        .rsplit(':')
        .next()
        .unwrap_or("4433");
    let public_quic = format!("{}:{quic_port}", params.public_host);
    let public_tcp = params.tcp_fallback_bind.as_deref().map(|b| {
        let port = b.rsplit(':').next().unwrap_or("443");
        format!("{}:{port}", params.public_host)
    });

    let cfg = HubConfig {
        hub_node_id: params.hub_node_id,
        label: params.label,
        quic_bind: params.quic_bind,
        extra_quic_binds: Vec::new(),
        tcp_fallback_bind: params.tcp_fallback_bind,
        extra_tcp_fallback_binds: Vec::new(),
        local_http_bind: Some(params.local_http_bind),
        db_path,
        cert_pem_path: cert_path,
        key_pem_path: key_path,
        cert_sha256_pin: generated.sha256_pin,
        strict_pq: true,
        public_server_name,
        public_quic_endpoint: Some(public_quic),
        public_tcp_endpoint: public_tcp,
        hub_signing_key,
        hub_trusted_keys,
        local_t3_url: params.local_t3_url,
        local_t3_token: None,
        local_tags: params.local_tags,
        local_exec_enabled: params.local_exec_enabled,
        peers: Vec::new(),
    };
    save_toml(&cfg_path, &cfg)?;
    Ok((cfg_path, cfg))
}

pub struct AddNodeParams {
    pub node_id: String,
    pub label: String,
    pub role: PeerRole,
    pub alg: AuthAlg,
    pub tags: Vec<String>,
    pub local_http_bind: Option<String>,
    pub local_t3_url: Option<String>,
    pub exec_enabled: bool,
    pub allow_proxy_to: Option<Vec<String>>,
    pub allow_exec_to: Option<Vec<String>>,
}

/// Enrolls a new machine or phone client in `hub_cfg` and returns its self-contained `NodeConfig`.
pub fn add_node(hub_cfg: &mut HubConfig, params: AddNodeParams) -> anyhow::Result<NodeConfig> {
    if hub_cfg.peers.iter().any(|p| p.node_id == params.node_id) {
        anyhow::bail!("peer '{}' already exists in hub config", params.node_id);
    }
    if params.alg != AuthAlg::PskBlake3V1 && hub_cfg.hub_signing_key.is_none() {
        anyhow::bail!(
            "hub has no asymmetric signing key; use --alg psk-blake3-v1 or initialize hub with mldsa65-v1 / hybrid-mldsa65-slhdsa-v1"
        );
    }

    let key_id = random_key_id(&params.node_id)?;
    let (local_key, trusted_key) = generate_keypair(key_id, params.alg)?;
    let allowed_roles = vec![params.role];
    let default_targets = default_acl_targets_for_roles(&allowed_roles);

    hub_cfg.peers.push(PeerConfig {
        node_id: params.node_id.clone(),
        label: params.label.clone(),
        allowed_roles,
        trusted_keys: vec![trusted_key],
        allow_proxy_to: Some(params.allow_proxy_to.unwrap_or_else(|| default_targets.clone())),
        allow_exec_to: Some(params.allow_exec_to.unwrap_or(default_targets)),
    });

    Ok(NodeConfig {
        node_id: params.node_id,
        label: params.label,
        role: params.role,
        hub_quic_endpoint: hub_cfg
            .public_quic_endpoint
            .clone()
            .unwrap_or_else(|| hub_cfg.quic_bind.clone()),
        hub_tcp_fallback_endpoint: hub_cfg
            .public_tcp_endpoint
            .clone()
            .or_else(|| hub_cfg.tcp_fallback_bind.clone()),
        hub_server_name: hub_cfg.public_server_name.clone(),
        pinned_cert_sha256: vec![hub_cfg.cert_sha256_pin.clone()],
        strict_pq: hub_cfg.strict_pq,
        local_key,
        hub_trusted_keys: hub_cfg.hub_trusted_keys.clone(),
        default_target_node: hub_cfg.hub_node_id.clone(),
        local_http_bind: params.local_http_bind,
        local_t3_url: params.local_t3_url,
        local_t3_token: None,
        tags: params.tags,
        exec_enabled: params.exec_enabled,
        db_path: None,
        fallback_delay_ms: default_fallback_delay_ms(),
    })
}

/// Adds a second active key for a peer (supports seamless algorithm migration & zero-downtime rotation).
/// When `prune_previous` is true, drops older keys and retains only the newly minted key.
pub fn rotate_peer_key(
    hub_cfg: &mut HubConfig,
    node_id: &str,
    alg: AuthAlg,
    prune_previous: bool,
) -> anyhow::Result<LocalKeyRecord> {
    let peer = hub_cfg
        .peers
        .iter_mut()
        .find(|p| p.node_id == node_id)
        .ok_or_else(|| anyhow::anyhow!("unknown peer '{node_id}'"))?;
    let key_id = random_key_id(node_id)?;
    let (local_key, trusted_key) = generate_keypair(key_id, alg)?;
    if prune_previous {
        peer.trusted_keys.clear();
    }
    peer.trusted_keys.push(trusted_key);
    Ok(local_key)
}
