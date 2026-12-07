use std::path::PathBuf;

use anyhow::Context;
use clap::{Parser, Subcommand, ValueEnum};
use t3_link_core::config::{
    AddNodeParams, HubConfig, InitHubParams, NodeConfig, PairInviteRequest, PairInviteResponse,
    add_node, claim_pair_invite_uri, init_hub, load_toml, rotate_peer_key, save_toml,
    to_toml_string, write_secret_file,
};
use t3_link_core::exec::{ExecRequestBody, ExecResponseBody};
use t3_link_core::http_proxy::{execute_local_http, new_local_http_client};
use t3_link_core::hub::start_hub_from_path;
use t3_link_core::node_agent::start_node_agent;
use t3_link_proto::auth::AuthAlg;
use t3_link_proto::wire::PeerRole;
use t3_link_transport::tls::CertKeyKind;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(
    name = "t3-link",
    about = "Post-quantum QUIC hub-and-spoke mesh & HoL-free RPC proxy for T3 Code (zero Ed25519)"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Clone, Copy, ValueEnum)]
enum CliAlg {
    /// 256-bit symmetric keyed BLAKE3 PSK (zero curve or lattice assumptions).
    PskBlake3,
    /// NIST FIPS 204 ML-DSA-65.
    Mldsa65,
    /// NIST FIPS 205 SLH-DSA-SHAKE-128f (pure hash-based).
    Slhdsa128f,
    /// Hybrid dual signature requiring BOTH ML-DSA-65 and SLH-DSA-SHAKE-128f.
    HybridPqc,
}

impl From<CliAlg> for AuthAlg {
    fn from(value: CliAlg) -> Self {
        match value {
            CliAlg::PskBlake3 => Self::PskBlake3V1,
            CliAlg::Mldsa65 => Self::MlDsa65V1,
            CliAlg::Slhdsa128f => Self::SlhDsaShake128fV1,
            CliAlg::HybridPqc => Self::HybridMlDsa65SlhDsaV1,
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum CliCertKind {
    Mldsa65,
    P384,
}

impl From<CliCertKind> for CertKeyKind {
    fn from(value: CliCertKind) -> Self {
        match value {
            CliCertKind::Mldsa65 => Self::MlDsa65,
            CliCertKind::P384 => Self::EcdsaP384,
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum CliRole {
    Spoke,
    Client,
    SpokeClient,
}

impl From<CliRole> for PeerRole {
    fn from(value: CliRole) -> Self {
        match value {
            CliRole::Spoke => Self::Spoke,
            CliRole::Client => Self::Client,
            CliRole::SpokeClient => Self::SpokeClient,
        }
    }
}

#[derive(Subcommand)]
enum Cmd {
    /// Initialize a new cluster hub directory with an ML-DSA-65 TLS cert & PQ hub key.
    Init {
        #[arg(long, default_value = ".t3-link")]
        dir: PathBuf,
        #[arg(long, default_value = "hetz")]
        id: String,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        public_host: String,
        #[arg(long, default_value = "0.0.0.0:4433")]
        quic_bind: String,
        #[arg(long, default_value = "0.0.0.0:4434")]
        tcp_fallback_bind: Option<String>,
        #[arg(long, default_value = "127.0.0.1:4480")]
        local_http_bind: String,
        #[arg(long, value_enum, default_value_t = CliCertKind::Mldsa65)]
        cert_alg: CliCertKind,
        #[arg(long, value_enum, default_value_t = CliAlg::HybridPqc)]
        hub_auth_alg: CliAlg,
        #[arg(long, default_value = "http://127.0.0.1:3773")]
        local_t3_url: Option<String>,
        #[arg(long, value_delimiter = ',')]
        tags: Vec<String>,
        #[arg(long, default_value_t = false)]
        exec_enabled: bool,
    },
    /// Enroll a new spoke, desktop (spoke-client), or phone (client) and write its TOML config.
    AddNode {
        #[arg(long)]
        hub_config: PathBuf,
        #[arg(long)]
        id: String,
        #[arg(long)]
        label: Option<String>,
        #[arg(long, value_enum, default_value_t = CliRole::Spoke)]
        role: CliRole,
        #[arg(long, value_enum, default_value_t = CliAlg::PskBlake3)]
        alg: CliAlg,
        #[arg(long, value_delimiter = ',')]
        tags: Vec<String>,
        #[arg(long, default_value = "127.0.0.1:4480")]
        local_http_bind: Option<String>,
        #[arg(long)]
        local_t3_url: Option<String>,
        #[arg(long, default_value_t = false)]
        exec_enabled: bool,
        /// Allowed HTTP/RPC target selectors (`node_id`, `tag:<name>`, `*`). Defaults: `spoke`=[], controllers=[`*`].
        #[arg(long, value_delimiter = ',')]
        allow_proxy_to: Option<Vec<String>>,
        /// Allowed remote-exec target selectors (`node_id`, `tag:<name>`, `*`). Defaults: `spoke`=[], controllers=[`*`].
        #[arg(long, value_delimiter = ',')]
        allow_exec_to: Option<Vec<String>>,
        #[arg(long)]
        out: PathBuf,
        /// Optional path to also export the config as JSON (for Android `T3LinkNative.start`).
        #[arg(long)]
        json_out: Option<PathBuf>,
    },
    /// Convert a `t3-link` node TOML config to JSON on stdout (for Android / C FFI embedding).
    ExportJson {
        #[arg(long)]
        config: PathBuf,
    },
    /// Mint a new active key for an existing node (supports zero-downtime dual-key rotation & alg migration).
    RotateKey {
        #[arg(long)]
        hub_config: PathBuf,
        #[arg(long)]
        id: String,
        #[arg(long, value_enum)]
        alg: CliAlg,
        #[arg(long, default_value_t = false)]
        prune_previous: bool,
    },
    /// Run the cluster hub daemon (e.g. on hetz).
    Hub {
        #[arg(long)]
        config: PathBuf,
    },
    /// Run a spoke, client, or dual spoke-client daemon (e.g. on j3, j5, macbook).
    Node {
        #[arg(long)]
        config: PathBuf,
    },
    /// Query `/_cluster/health` and `/_cluster/nodes` from a local hub or agent loopback proxy.
    Status {
        #[arg(long, default_value = "http://127.0.0.1:4480")]
        url: String,
    },
    /// Hot-reload peer keys and ACLs on a running hub without dropping active QUIC sessions.
    Reload {
        #[arg(long, default_value = "http://127.0.0.1:4480")]
        url: String,
    },
    /// Mint a single-use, short-lived `t3code://link-pair?...` QR/link invite on a running hub.
    PairInvite {
        #[arg(long, default_value = "http://127.0.0.1:4480")]
        url: String,
        #[arg(long, default_value = "phone")]
        id: String,
        #[arg(long)]
        label: Option<String>,
        #[arg(long, value_enum, default_value_t = CliRole::Client)]
        role: CliRole,
        #[arg(long, value_enum, default_value_t = CliAlg::PskBlake3)]
        alg: CliAlg,
        #[arg(long, default_value_t = 300)]
        ttl_secs: u64,
        #[arg(long, value_delimiter = ',')]
        tags: Vec<String>,
        /// Keep existing keys when pairing an already-configured node id (default replaces them).
        #[arg(long, default_value_t = false)]
        keep_existing: bool,
        #[arg(long, value_delimiter = ',')]
        allow_proxy_to: Option<Vec<String>>,
        #[arg(long, value_delimiter = ',')]
        allow_exec_to: Option<Vec<String>>,
        /// Emit raw JSON response (`uri`, `node_id`, `ttl_secs`, `expires_at_unix_ms`).
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Redeem a single-use `t3code://link-pair?...` URI over cert-pinned PQ QUIC/TLS.
    PairClaim {
        #[arg(long)]
        uri: String,
        /// Optional path to write the received config (0600); writes TOML unless --json or `.json` suffix.
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Run a command on any cluster node (or capability selector like `tag:gpu` / `tag:macos`).
    Exec {
        #[arg(long, default_value = "http://127.0.0.1:4480")]
        url: String,
        #[arg(long)]
        target: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        timeout_secs: Option<u64>,
        #[arg(required = true, trailing_var_arg = true)]
        command: Vec<String>,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Init {
            dir,
            id,
            label,
            public_host,
            quic_bind,
            tcp_fallback_bind,
            local_http_bind,
            cert_alg,
            hub_auth_alg,
            local_t3_url,
            tags,
            exec_enabled,
        } => {
            let lbl = label.unwrap_or_else(|| id.clone());
            let (cfg_path, cfg) = init_hub(InitHubParams {
                dir,
                hub_node_id: id,
                label: lbl,
                quic_bind,
                tcp_fallback_bind,
                local_http_bind,
                public_host,
                cert_kind: cert_alg.into(),
                hub_auth_alg: hub_auth_alg.into(),
                local_t3_url,
                local_tags: tags,
                local_exec_enabled: exec_enabled,
            })?;
            println!("Initialized t3-link hub config: {}", cfg_path.display());
            println!("Pinned cert SHA-256: {}", cfg.cert_sha256_pin);
            println!("Strict PQ TLS 1.3 (ML-KEM-1024 / X25519MLKEM768): {}", cfg.strict_pq);
        }
        Cmd::AddNode {
            hub_config,
            id,
            label,
            role,
            alg,
            tags,
            local_http_bind,
            local_t3_url,
            exec_enabled,
            allow_proxy_to,
            allow_exec_to,
            out,
            json_out,
        } => {
            let mut hub_cfg: HubConfig = load_toml(&hub_config)
                .with_context(|| format!("failed loading {}", hub_config.display()))?;
            let role_val: PeerRole = role.into();
            let default_t3_url = if matches!(role_val, PeerRole::Spoke | PeerRole::SpokeClient) {
                local_t3_url.or_else(|| Some("http://127.0.0.1:3773".to_owned()))
            } else {
                local_t3_url
            };
            let normalize_acl = |opt: Option<Vec<String>>| {
                opt.map(|items| items.into_iter().filter(|s| !s.is_empty()).collect())
            };
            let node_cfg = add_node(
                &mut hub_cfg,
                AddNodeParams {
                    label: label.unwrap_or_else(|| id.clone()),
                    node_id: id,
                    role: role_val,
                    alg: alg.into(),
                    tags,
                    local_http_bind,
                    local_t3_url: default_t3_url,
                    exec_enabled,
                    allow_proxy_to: normalize_acl(allow_proxy_to),
                    allow_exec_to: normalize_acl(allow_exec_to),
                },
            )?;
            save_toml(&hub_config, &hub_cfg)?;
            save_toml(&out, &node_cfg)?;
            if let Some(json_path) = json_out {
                let json = serde_json::to_string_pretty(&node_cfg)?;
                t3_link_core::config::write_secret_file(&json_path, &json)?;
                println!("Also exported JSON config -> {} (0600)", json_path.display());
            }
            println!(
                "Added node '{}' ({:?}, alg={}) -> wrote {} (0600)",
                node_cfg.node_id,
                node_cfg.role,
                node_cfg.local_key.alg,
                out.display()
            );
        }
        Cmd::ExportJson { config } => {
            let node_cfg: NodeConfig = load_toml(&config)?;
            println!("{}", serde_json::to_string_pretty(&node_cfg)?);
        }
        Cmd::RotateKey {
            hub_config,
            id,
            alg,
            prune_previous,
        } => {
            let mut hub_cfg: HubConfig = load_toml(&hub_config)?;
            let new_key = rotate_peer_key(&mut hub_cfg, &id, alg.into(), prune_previous)?;
            save_toml(&hub_config, &hub_cfg)?;
            println!("{}", serde_json::to_string_pretty(&new_key)?);
        }
        Cmd::Hub { config } => {
            let running = start_hub_from_path(config).await?;
            #[cfg(unix)]
            {
                use tokio::signal::unix::{SignalKind, signal};
                let mut sighup = signal(SignalKind::hangup())?;
                loop {
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {
                            tracing::info!("received Ctrl-C; shutting down hub");
                            break;
                        }
                        _ = sighup.recv() => {
                            if let Err(err) = running.reload_config().await {
                                tracing::error!(error = %err, "SIGHUP hub reload failed");
                            }
                        }
                    }
                }
            }
            #[cfg(not(unix))]
            {
                tokio::signal::ctrl_c().await?;
                tracing::info!("received Ctrl-C; shutting down hub");
            }
            running.shutdown();
        }
        Cmd::Node { config } => {
            let cfg: NodeConfig = load_toml(&config)?;
            let running = start_node_agent(cfg).await?;
            tokio::signal::ctrl_c().await?;
            tracing::info!("received Ctrl-C; shutting down node agent");
            running.shutdown();
        }
        Cmd::Status { url } => {
            let client = new_local_http_client();
            let (_, _, health) =
                execute_local_http(&client, &url, None, "GET", "/_cluster/health", &[], Default::default())
                    .await?;
            let (_, _, nodes) =
                execute_local_http(&client, &url, None, "GET", "/_cluster/nodes", &[], Default::default())
                    .await?;
            println!("health: {}", String::from_utf8_lossy(&health));
            println!("nodes:  {}", String::from_utf8_lossy(&nodes));
        }
        Cmd::Reload { url } => {
            let client = new_local_http_client();
            let (status, _, body) = execute_local_http(
                &client,
                &url,
                None,
                "POST",
                "/_cluster/reload",
                &[],
                Default::default(),
            )
            .await?;
            if status != 200 {
                anyhow::bail!("reload failed ({status}): {}", String::from_utf8_lossy(&body));
            }
            println!("{}", String::from_utf8_lossy(&body));
        }
        Cmd::PairInvite {
            url,
            id,
            label,
            role,
            alg,
            ttl_secs,
            tags,
            keep_existing,
            allow_proxy_to,
            allow_exec_to,
            json,
        } => {
            let normalize_acl = |opt: Option<Vec<String>>| {
                opt.map(|items| items.into_iter().filter(|s| !s.is_empty()).collect())
            };
            let req = PairInviteRequest {
                node_id: id,
                label,
                role: role.into(),
                alg: alg.into(),
                ttl_secs,
                tags,
                replace_existing: !keep_existing,
                allow_proxy_to: normalize_acl(allow_proxy_to),
                allow_exec_to: normalize_acl(allow_exec_to),
            };
            let client = new_local_http_client();
            let body = serde_json::to_vec(&req)?;
            let (status, _, resp_bytes) = execute_local_http(
                &client,
                &url,
                None,
                "POST",
                "/_cluster/pair-invite",
                &[("content-type".into(), "application/json".into())],
                body.into(),
            )
            .await?;
            if status != 200 {
                anyhow::bail!(
                    "pair-invite failed ({status}): {}",
                    String::from_utf8_lossy(&resp_bytes)
                );
            }
            if json {
                println!("{}", String::from_utf8_lossy(&resp_bytes));
            } else {
                let resp: PairInviteResponse = serde_json::from_slice(&resp_bytes)?;
                println!("{}", resp.uri);
                eprintln!(
                    "Single-use invite for node '{}' (expires in {}s).",
                    resp.node_id, resp.ttl_secs
                );
            }
        }
        Cmd::PairClaim { uri, out, json } => {
            let config_json = claim_pair_invite_uri(&uri).await?;
            let node_cfg: NodeConfig = serde_json::from_str(&config_json)?;
            if let Some(path) = out {
                let as_json = json
                    || path
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("json"));
                if as_json {
                    let pretty = serde_json::to_string_pretty(&node_cfg)?;
                    write_secret_file(&path, &pretty)?;
                } else {
                    save_toml(&path, &node_cfg)?;
                }
                println!("Paired node '{}' -> {} (0600)", node_cfg.node_id, path.display());
            } else if json {
                println!("{}", serde_json::to_string_pretty(&node_cfg)?);
            } else {
                println!("{}", to_toml_string(&node_cfg)?);
            }
        }
        Cmd::Exec {
            url,
            target,
            cwd,
            timeout_secs,
            command,
        } => {
            let client = new_local_http_client();
            let req = ExecRequestBody {
                target,
                command,
                cwd,
                timeout_secs,
            };
            let body = serde_json::to_vec(&req)?;
            let (status, _, resp_bytes) = execute_local_http(
                &client,
                &url,
                None,
                "POST",
                "/_cluster/exec",
                &[("content-type".into(), "application/json".into())],
                body.into(),
            )
            .await?;
            if status != 200 {
                anyhow::bail!("exec failed ({status}): {}", String::from_utf8_lossy(&resp_bytes));
            }
            let resp: ExecResponseBody = serde_json::from_slice(&resp_bytes)?;
            print!("{}", resp.stdout);
            eprint!("{}", resp.stderr);
            if resp.timed_out {
                eprintln!("[t3-link exec on '{}' timed out]", resp.node_id);
            }
            std::process::exit(resp.exit_code);
        }
    }
    Ok(())
}
