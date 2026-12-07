use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use t3_link_proto::frame::{read_json_frame, write_json_frame};
use t3_link_proto::priority::StreamPriority;
use t3_link_proto::wire::{ExecStreamEvent, StreamOpen};
use t3_link_transport::mux::{MuxRecvStream, MuxSendStream, MuxSession};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::mpsc;

const MAX_TIMEOUT_SECS: u64 = 3600;
const DEFAULT_TIMEOUT_SECS: u64 = 120;
const CHUNK_BYTES: usize = 16 * 1024;
const MAX_COLLECTED_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecRequestBody {
    /// Target `node_id`, `environment_id`, or capability selector such as `"tag:gpu"`.
    pub target: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecResponseBody {
    pub node_id: String,
    pub exit_code: i32,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs a requested command locally and streams stdout/stderr/exit over a dedicated `MuxSendStream`.
pub async fn handle_local_exec_stream(
    exec_enabled: bool,
    command: Vec<String>,
    cwd: Option<String>,
    timeout_secs: u64,
    mut send: MuxSendStream,
) {
    send.set_priority(StreamPriority::Interactive);
    if !exec_enabled {
        let _ = write_json_frame(
            &mut send,
            &ExecStreamEvent::Error {
                message: "remote exec is disabled on this node (set exec_enabled = true)".into(),
            },
            false,
        )
        .await;
        let _ = send.finish_stream().await;
        return;
    }
    let Some((program, args)) = command.split_first() else {
        let _ = write_json_frame(
            &mut send,
            &ExecStreamEvent::Error {
                message: "command must contain at least one element".into(),
            },
            false,
        )
        .await;
        let _ = send.finish_stream().await;
        return;
    };

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let _ = write_json_frame(
                &mut send,
                &ExecStreamEvent::Error {
                    message: format!("failed to spawn '{program}': {err}"),
                },
                false,
            )
            .await;
            let _ = send.finish_stream().await;
            return;
        }
    };

    let (ev_tx, mut ev_rx) = mpsc::channel::<ExecStreamEvent>(64);
    if let Some(mut stdout) = child.stdout.take() {
        let tx = ev_tx.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; CHUNK_BYTES];
            while let Ok(n) = stdout.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                if tx
                    .send(ExecStreamEvent::Stdout {
                        data_b64: STANDARD.encode(&buf[..n]),
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
    }
    if let Some(mut stderr) = child.stderr.take() {
        let tx = ev_tx.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; CHUNK_BYTES];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                if tx
                    .send(ExecStreamEvent::Stderr {
                        data_b64: STANDARD.encode(&buf[..n]),
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
    }
    drop(ev_tx);

    let limit = Duration::from_secs(if timeout_secs == 0 {
        DEFAULT_TIMEOUT_SECS
    } else {
        timeout_secs.min(MAX_TIMEOUT_SECS)
    });

    let writer_task = tokio::spawn(async move {
        while let Some(ev) = ev_rx.recv().await {
            if write_json_frame(&mut send, &ev, true).await.is_err() {
                break;
            }
        }
        send
    });

    let (exit_code, timed_out) = match tokio::time::timeout(limit, child.wait()).await {
        Ok(Ok(status)) => (status.code().unwrap_or(-1), false),
        Ok(Err(_)) => (-1, false),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            (124, true)
        }
    };

    if let Ok(mut send) = writer_task.await {
        let _ = write_json_frame(
            &mut send,
            &ExecStreamEvent::Exit {
                code: exit_code,
                timed_out,
            },
            false,
        )
        .await;
        let _ = send.finish_stream().await;
    }
}

/// Runs a command locally and collects bounded UTF-8 stdout/stderr directly (for hub self-execution).
pub async fn run_local_exec_collected(
    node_id: &str,
    exec_enabled: bool,
    command: Vec<String>,
    cwd: Option<String>,
    timeout_secs: u64,
) -> anyhow::Result<ExecResponseBody> {
    if !exec_enabled {
        anyhow::bail!("remote exec is disabled on node '{node_id}'");
    }
    let Some((program, args)) = command.split_first() else {
        anyhow::bail!("command must contain at least one element");
    };
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let limit = Duration::from_secs(if timeout_secs == 0 {
        DEFAULT_TIMEOUT_SECS
    } else {
        timeout_secs.min(MAX_TIMEOUT_SECS)
    });
    let child = cmd.spawn()?;
    match tokio::time::timeout(limit, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok(ExecResponseBody {
            node_id: node_id.to_owned(),
            exit_code: out.status.code().unwrap_or(-1),
            timed_out: false,
            stdout: String::from_utf8_lossy(&out.stdout[..out.stdout.len().min(MAX_COLLECTED_BYTES)])
                .into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr[..out.stderr.len().min(MAX_COLLECTED_BYTES)])
                .into_owned(),
        }),
        Ok(Err(err)) => Err(err.into()),
        Err(_) => Ok(ExecResponseBody {
            node_id: node_id.to_owned(),
            exit_code: 124,
            timed_out: true,
            stdout: String::new(),
            stderr: "command timed out".into(),
        }),
    }
}

/// Opens a `NodeExec` stream over `session` and collects bounded stdout/stderr + exit status.
pub async fn run_remote_exec_collected(
    session: &MuxSession,
    resolved_node_id: &str,
    command: Vec<String>,
    cwd: Option<String>,
    timeout_secs: u64,
) -> anyhow::Result<ExecResponseBody> {
    let (mut send, recv) = session.open_bi(StreamPriority::Interactive).await?;
    write_json_frame(
        &mut send,
        &StreamOpen::NodeExec {
            target_node: resolved_node_id.to_owned(),
            command,
            cwd,
            timeout_secs,
        },
        false,
    )
    .await?;
    send.finish_stream().await?;
    collect_exec_stream(resolved_node_id, recv).await
}

async fn collect_exec_stream(
    node_id: &str,
    mut recv: MuxRecvStream,
) -> anyhow::Result<ExecResponseBody> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let exit_code;
    let timed_out;
    loop {
        let ev: ExecStreamEvent = read_json_frame(&mut recv).await?;
        match ev {
            ExecStreamEvent::Stdout { data_b64 } => {
                if stdout.len() < MAX_COLLECTED_BYTES {
                    let bytes = STANDARD.decode(data_b64)?;
                    let take = (MAX_COLLECTED_BYTES - stdout.len()).min(bytes.len());
                    stdout.extend_from_slice(&bytes[..take]);
                }
            }
            ExecStreamEvent::Stderr { data_b64 } => {
                if stderr.len() < MAX_COLLECTED_BYTES {
                    let bytes = STANDARD.decode(data_b64)?;
                    let take = (MAX_COLLECTED_BYTES - stderr.len()).min(bytes.len());
                    stderr.extend_from_slice(&bytes[..take]);
                }
            }
            ExecStreamEvent::Exit { code, timed_out: t } => {
                exit_code = code;
                timed_out = t;
                break;
            }
            ExecStreamEvent::Error { message } => anyhow::bail!(message),
        }
    }
    Ok(ExecResponseBody {
        node_id: node_id.to_owned(),
        exit_code,
        timed_out,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}
