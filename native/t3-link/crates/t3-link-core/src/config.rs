use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use t3_link_proto::auth::{
    AuthAlg, LocalKeyRecord, TrustedKeyRecord, generate_keypair, random_bytes, random_key_id,
};
use t3_link_proto::wire::{NodeDescriptor, PeerRole};
use t3_link_transport::dialer::{DEFAULT_TCP_FALLBACK_DELAY, DialOptions, claim_pair_invite};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_mcp_token: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_mcp_token: Option<String>,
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
    let rand_suffix = random_bytes::<8>().unwrap_or([0u8; 8]);
    let mut hex = String::with_capacity(16);
    for b in rand_suffix {
        hex.push_str(&format!("{b:02x}"));
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("secret");
    let tmp_path = path.with_file_name(format!(".{file_name}.tmp.{}.{hex}", std::process::id()));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(contents.as_bytes())?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp_path, contents)?;
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

pub fn load_toml<T: for<'de> Deserialize<'de>>(path: &Path) -> anyhow::Result<T> {
    let raw = std::fs::read_to_string(path)?;
    Ok(toml::from_str(&raw)?)
}

pub fn to_toml_string<T: Serialize>(value: &T) -> anyhow::Result<String> {
    Ok(toml::to_string_pretty(value)?)
}

pub fn save_toml<T: Serialize>(path: &Path, value: &T) -> anyhow::Result<()> {
    let raw = to_toml_string(value)?;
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
        local_mcp_token: None,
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

    Ok(build_node_config(
        hub_cfg,
        params.node_id,
        params.label,
        params.role,
        local_key,
        params.local_http_bind,
        params.local_t3_url,
        params.tags,
        params.exec_enabled,
    ))
}

#[allow(clippy::too_many_arguments)]
pub fn build_node_config(
    hub_cfg: &HubConfig,
    node_id: String,
    label: String,
    role: PeerRole,
    local_key: LocalKeyRecord,
    local_http_bind: Option<String>,
    local_t3_url: Option<String>,
    tags: Vec<String>,
    exec_enabled: bool,
) -> NodeConfig {
    NodeConfig {
        node_id,
        label,
        role,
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
        local_http_bind,
        local_t3_url,
        local_t3_token: None,
        local_mcp_token: None,
        tags,
        exec_enabled,
        db_path: None,
        fallback_delay_ms: default_fallback_delay_ms(),
    }
}

/// Request body for loopback-only `POST /_cluster/pair-invite`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairInviteRequest {
    #[serde(default = "default_pair_node_id")]
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default = "default_client_role")]
    pub role: PeerRole,
    #[serde(default = "default_pair_alg")]
    pub alg: AuthAlg,
    #[serde(default = "default_pair_ttl_secs")]
    pub ttl_secs: u64,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "default_true")]
    pub replace_existing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_proxy_to: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_exec_to: Option<Vec<String>>,
}

fn default_pair_node_id() -> String {
    "phone".to_owned()
}

fn default_client_role() -> PeerRole {
    PeerRole::Client
}

fn default_pair_alg() -> AuthAlg {
    AuthAlg::PskBlake3V1
}

fn default_pair_ttl_secs() -> u64 {
    300
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairInviteResponse {
    pub uri: String,
    pub node_id: String,
    pub ttl_secs: u64,
    pub expires_at_unix_ms: u64,
}

#[derive(Debug, Clone)]
pub struct ParsedPairInvite {
    pub dial: DialOptions,
    pub code: String,
}

fn percent_encode_query_val(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b':') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("truncated percent-escape in pairing URI".into());
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| "invalid hex in pairing URI".to_owned())?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| "invalid hex in pairing URI".to_owned())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "pairing URI contains invalid UTF-8".into())
}

fn extract_host_from_endpoint(endpoint: &str) -> Result<String, String> {
    let trimmed = endpoint.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((host, after)) = rest.split_once("]:") else {
            return Err(format!("invalid IPv6 endpoint '{endpoint}'"));
        };
        if after.parse::<u16>().is_err() || host.is_empty() {
            return Err(format!("invalid port in endpoint '{endpoint}'"));
        }
        return Ok(host.to_owned());
    }
    let Some((host, port)) = trimmed.rsplit_once(':') else {
        return Err(format!("endpoint '{endpoint}' must include :port"));
    };
    if host.is_empty() || host.contains(':') || port.parse::<u16>().is_err() {
        return Err(format!("invalid endpoint '{endpoint}'"));
    }
    Ok(host.to_owned())
}

pub fn default_sni_for_endpoint(endpoint: &str) -> Result<String, String> {
    let host = extract_host_from_endpoint(endpoint)?;
    if host.parse::<std::net::IpAddr>().is_ok() {
        Ok(default_server_name())
    } else {
        Ok(host)
    }
}

pub fn format_pair_uri(
    quic_endpoint: &str,
    tcp_endpoint: Option<&str>,
    server_name: &str,
    cert_pin: &str,
    strict_pq: bool,
    code: &str,
) -> String {
    let mut uri = format!(
        "t3code://link-pair?hub={}&pin={}&code={}",
        percent_encode_query_val(quic_endpoint),
        percent_encode_query_val(cert_pin),
        percent_encode_query_val(code),
    );
    match tcp_endpoint {
        None => uri.push_str("&tcp=none"),
        Some(tcp) if tcp != quic_endpoint => {
            uri.push_str("&tcp=");
            uri.push_str(&percent_encode_query_val(tcp));
        }
        Some(_) => {}
    }
    let inferred_sni = default_sni_for_endpoint(quic_endpoint).unwrap_or_else(|_| default_server_name());
    if !server_name.is_empty() && server_name != inferred_sni {
        uri.push_str("&sni=");
        uri.push_str(&percent_encode_query_val(server_name));
    }
    if !strict_pq {
        uri.push_str("&pq=0");
    }
    uri
}

pub fn parse_pair_uri(raw: &str) -> Result<ParsedPairInvite, String> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let query = if lower.starts_with("t3code://link-pair?") {
        &trimmed["t3code://link-pair?".len()..]
    } else if lower.starts_with("t3link://pair?") {
        &trimmed["t3link://pair?".len()..]
    } else {
        return Err("pairing URI must start with t3code://link-pair? or t3link://pair?".into());
    };
    let query = query.split('#').next().unwrap_or(query);

    let mut hub: Option<String> = None;
    let mut tcp: Option<String> = None;
    let mut sni: Option<String> = None;
    let mut pin: Option<String> = None;
    let mut code: Option<String> = None;
    let mut strict_pq = true;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        let val = percent_decode(v)?;
        match k {
            "hub" => hub = Some(val),
            "tcp" => tcp = Some(val),
            "sni" => sni = Some(val),
            "pin" => pin = Some(val),
            "code" => code = Some(val),
            "pq" => {
                strict_pq = !matches!(val.to_ascii_lowercase().as_str(), "0" | "false" | "no");
            }
            _ => {}
        }
    }

    let hub = hub
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "pairing URI missing 'hub' parameter".to_owned())?;
    let inferred_sni = default_sni_for_endpoint(&hub)?;

    let raw_pin = pin
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "pairing URI missing 'pin' parameter".to_owned())?;
    let normalized_pin = if raw_pin.starts_with("sha256:") {
        raw_pin
    } else {
        format!("sha256:{raw_pin}")
    };

    let code = code
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 16)
        .ok_or_else(|| "pairing URI missing valid 'code' parameter".to_owned())?;

    let tcp_fallback_endpoint = match tcp.as_deref().map(str::trim) {
        None => Some(hub.clone()),
        Some("") | Some("none") => None,
        Some(other) => {
            extract_host_from_endpoint(other)?;
            Some(other.to_owned())
        }
    };

    let server_name = sni
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or(inferred_sni);

    Ok(ParsedPairInvite {
        dial: DialOptions {
            quic_endpoint: hub,
            tcp_fallback_endpoint,
            server_name,
            pinned_cert_sha256: vec![normalized_pin],
            strict_pq,
            fallback_delay: DEFAULT_TCP_FALLBACK_DELAY,
            connect_timeout: Duration::from_secs(20),
        },
        code,
    })
}

pub async fn claim_pair_invite_uri(uri: &str) -> anyhow::Result<String> {
    let parsed = parse_pair_uri(uri).map_err(|e| anyhow::anyhow!(e))?;
    let config_json = claim_pair_invite(&parsed.dial, &parsed.code).await?;
    let _: NodeConfig = serde_json::from_str(&config_json)
        .map_err(|e| anyhow::anyhow!("hub returned invalid node config JSON: {e}"))?;
    Ok(config_json)
}

pub fn validate_node_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err("node_id must be 1..=64 characters".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("node_id may only contain ASCII letters, digits, '.', '-', '_'".into());
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_uri_roundtrips_compact_and_custom_variants() {
        let code = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
        let compact = format_pair_uri(
            "hz.fri.nz:443",
            Some("hz.fri.nz:443"),
            "hz.fri.nz",
            "sha256:8sfyG7Bz3ab8zba4YnCGE9XmSv8G8PYO0mQ73SHqttE",
            true,
            code,
        );
        assert!(compact.starts_with("t3code://link-pair?"));
        assert!(!compact.contains("&tcp="));
        assert!(!compact.contains("&sni="));
        assert!(!compact.contains("&pq="));
        assert!(compact.len() < 160, "expected compact QR URI, got {} bytes", compact.len());

        let parsed = parse_pair_uri(&compact).expect("parse compact");
        assert_eq!(parsed.dial.quic_endpoint, "hz.fri.nz:443");
        assert_eq!(parsed.dial.tcp_fallback_endpoint.as_deref(), Some("hz.fri.nz:443"));
        assert_eq!(parsed.dial.server_name, "hz.fri.nz");
        assert_eq!(
            parsed.dial.pinned_cert_sha256,
            vec!["sha256:8sfyG7Bz3ab8zba4YnCGE9XmSv8G8PYO0mQ73SHqttE"]
        );
        assert!(parsed.dial.strict_pq);
        assert_eq!(parsed.code, code);

        let raw_ip = format_pair_uri(
            "127.0.0.1:4433",
            None,
            "t3-link.local",
            "sha256:abc",
            false,
            code,
        );
        let parsed_ip = parse_pair_uri(&raw_ip).expect("parse raw ip");
        assert_eq!(parsed_ip.dial.server_name, "t3-link.local");
        assert_eq!(parsed_ip.dial.tcp_fallback_endpoint, None);
        assert!(!parsed_ip.dial.strict_pq);

        assert!(parse_pair_uri("t3code://pair?pairingUrl=https://x").is_err());
        assert!(parse_pair_uri("t3code://link-pair?hub=hz.fri.nz:443&pin=sha256:x&code=short").is_err());
    }
}
