use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use t3_link_core::config::{
    AddNodeParams, InitHubParams, add_node, init_hub, rotate_peer_key, save_toml,
};
use t3_link_core::http_proxy::{execute_local_http, new_local_http_client};
use t3_link_core::hub::{start_hub, start_hub_from_path};
use t3_link_core::node_agent::start_node_agent;
use t3_link_proto::auth::AuthAlg;
use t3_link_proto::wire::PeerRole;
use t3_link_transport::tls::CertKeyKind;
use tokio::net::UdpSocket;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message as ClientWsMsg;

struct MockT3State {
    env_id: String,
    label: String,
    received_commands: Mutex<Vec<String>>,
    mcp_calls: Mutex<Vec<String>>,
    bulk_delay_ms: u64,
}

async fn start_mock_t3_server(
    env_id: &str,
    label: &str,
    bulk_delay_ms: u64,
) -> (SocketAddr, Arc<MockT3State>) {
    let state = Arc::new(MockT3State {
        env_id: env_id.to_owned(),
        label: label.to_owned(),
        received_commands: Mutex::new(Vec::new()),
        mcp_calls: Mutex::new(Vec::new()),
        bulk_delay_ms,
    });
    let app = Router::new()
        .route(
            "/.well-known/t3/environment",
            get(|State(st): State<Arc<MockT3State>>| async move {
                Json(json!({ "environmentId": st.env_id, "label": st.label }))
            }),
        )
        .route(
            "/mcp",
            post(|State(st): State<Arc<MockT3State>>, body: String| async move {
                st.mcp_calls.lock().await.push(body);
                Json(json!({ "result": { "structuredContent": { "from": st.label, "ok": true } } }))
            }),
        )
        .route(
            "/ws",
            get(|State(st): State<Arc<MockT3State>>, ws: WebSocketUpgrade| async move {
                ws.on_upgrade(move |sock| handle_mock_ws(sock, st))
            }),
        )
        .with_state(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, state)
}

async fn handle_mock_ws(socket: WebSocket, state: Arc<MockT3State>) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(256);
    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(AxumWsMsg::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = stream.next().await {
        let AxumWsMsg::Text(text) = msg else { continue };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if val["_tag"] == "Ping" {
            let _ = tx.send(r#"{"_tag":"Pong"}"#.to_owned()).await;
            continue;
        }
        if val["_tag"] != "Request" {
            continue;
        }
        let id = val["id"].as_str().unwrap_or("0").to_owned();
        let tag = val["tag"].as_str().unwrap_or("").to_owned();
        let payload = val["payload"].clone();
        let tx = tx.clone();
        let st = Arc::clone(&state);

        tokio::spawn(async move {
            match tag.as_str() {
                "server.probe" | "terminal.write" => {
                    let reply = json!({
                        "_tag": "Exit",
                        "requestId": id,
                        "exit": { "_tag": "Success", "value": { "host": st.label, "echo": payload } }
                    });
                    let _ = tx.send(reply.to_string()).await;
                }
                "orchestration.getFullThreadDiff" => {
                    if st.bulk_delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(st.bulk_delay_ms)).await;
                    }
                    let big = "diff --git a/file.rs b/file.rs\n+line\n".repeat(40_000);
                    let reply = json!({
                        "_tag": "Exit",
                        "requestId": id,
                        "exit": { "_tag": "Success", "value": { "diff": big } }
                    });
                    let _ = tx.send(reply.to_string()).await;
                }
                "orchestration.getThreadProjection" => {
                    let tid = payload["threadId"].as_str().unwrap_or("t-0");
                    let reply = json!({
                        "_tag": "Exit",
                        "requestId": id,
                        "exit": { "_tag": "Success", "value": { "threadId": tid, "title": format!("Thread on {}", st.label) } }
                    });
                    let _ = tx.send(reply.to_string()).await;
                }
                "orchestration.dispatchCommand" => {
                    let cid = payload["commandId"].as_str().unwrap_or("").to_owned();
                    st.received_commands.lock().await.push(cid.clone());
                    let reply = json!({
                        "_tag": "Exit",
                        "requestId": id,
                        "exit": { "_tag": "Success", "value": { "commandId": cid, "accepted": true } }
                    });
                    let _ = tx.send(reply.to_string()).await;
                }
                _ => {
                    let reply = json!({
                        "_tag": "Exit",
                        "requestId": id,
                        "exit": { "_tag": "Success", "value": {} }
                    });
                    let _ = tx.send(reply.to_string()).await;
                }
            }
        });
    }
    writer.abort();
}

/// Deterministic lossy UDP relay simulating real WAN packet loss (e.g. 2%) + latency jitter.
async fn start_lossy_udp_proxy(
    upstream: SocketAddr,
    drop_every_n: u64,
    base_delay_ms: u64,
) -> (SocketAddr, Arc<AtomicU64>) {
    let front = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let front_addr = front.local_addr().unwrap();
    let back = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    back.connect(upstream).await.unwrap();

    let client_addr: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));
    let dropped = Arc::new(AtomicU64::new(0));
    let counter = Arc::new(AtomicU64::new(0));

    // Client -> Hub
    {
        let front = Arc::clone(&front);
        let back = Arc::clone(&back);
        let client_addr = Arc::clone(&client_addr);
        let dropped = Arc::clone(&dropped);
        let counter = Arc::clone(&counter);
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65535];
            while let Ok((n, src)) = front.recv_from(&mut buf).await {
                *client_addr.lock().await = Some(src);
                let seq = counter.fetch_add(1, Ordering::Relaxed);
                // Keep very first handshake packets flowing deterministically, drop steady-state packets.
                if drop_every_n > 0 && seq > 12 && seq % drop_every_n == 0 {
                    dropped.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                let pkt = buf[..n].to_vec();
                let back = Arc::clone(&back);
                tokio::spawn(async move {
                    if base_delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(base_delay_ms)).await;
                    }
                    let _ = back.send(&pkt).await;
                });
            }
        });
    }

    // Hub -> Client
    {
        let front = Arc::clone(&front);
        let back = Arc::clone(&back);
        let client_addr = Arc::clone(&client_addr);
        let dropped = Arc::clone(&dropped);
        let counter = Arc::clone(&counter);
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65535];
            while let Ok(n) = back.recv(&mut buf).await {
                let Some(dst) = *client_addr.lock().await else {
                    continue;
                };
                let seq = counter.fetch_add(1, Ordering::Relaxed);
                if drop_every_n > 0 && seq > 12 && seq % drop_every_n == 0 {
                    dropped.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                let pkt = buf[..n].to_vec();
                let front = Arc::clone(&front);
                tokio::spawn(async move {
                    if base_delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(base_delay_ms)).await;
                    }
                    let _ = front.send_to(&pkt, dst).await;
                });
            }
        });
    }

    (front_addr, dropped)
}

#[tokio::test]
async fn hub_auto_links_transitively_caches_sleeping_spoke_and_drains_outbox() {
    let tmp = tempfile::tempdir().unwrap();
    let (hetz_t3_addr, _hetz_t3) = start_mock_t3_server("env-hetz", "Hetz", 0).await;
    let (j3_t3_addr, j3_t3) = start_mock_t3_server("env-j3", "J3-GPU", 0).await;
    let (mac_t3_addr, mac_t3) = start_mock_t3_server("env-mac", "MacBook", 0).await;

    let (_, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: Some("127.0.0.1:0".into()),
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "localhost".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::HybridMlDsa65SlhDsaV1,
        local_t3_url: Some(format!("http://{hetz_t3_addr}")),
        local_tags: vec!["linux".into(), "hub".into()],
        local_exec_enabled: true,
    })
    .unwrap();

    let mut j3_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "j3".into(),
            label: "J3 GPU".into(),
            role: PeerRole::Spoke,
            alg: AuthAlg::PskBlake3V1,
            tags: vec!["gpu".into(), "linux".into()],
            local_http_bind: Some("127.0.0.1:0".into()),
            local_t3_url: Some(format!("http://{j3_t3_addr}")),
            exec_enabled: true,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();

    let mut mac_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "macbook".into(),
            label: "MacBook Pro".into(),
            role: PeerRole::SpokeClient,
            alg: AuthAlg::MlDsa65V1,
            tags: vec!["macos".into()],
            local_http_bind: Some("127.0.0.1:0".into()),
            local_t3_url: Some(format!("http://{mac_t3_addr}")),
            exec_enabled: true,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();

    let mut phone_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "pixel".into(),
            label: "Pixel Phone".into(),
            role: PeerRole::Client,
            alg: AuthAlg::HybridMlDsa65SlhDsaV1,
            tags: vec!["android".into()],
            local_http_bind: Some("127.0.0.1:0".into()),
            local_t3_url: None,
            exec_enabled: false,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();
    phone_cfg.db_path = Some(tmp.path().join("phone.sqlite"));

    let hub = start_hub(hub_cfg).await.unwrap();
    let hub_http = format!("http://{}", hub.local_http_addr.unwrap());

    for cfg in [&mut j3_cfg, &mut mac_cfg, &mut phone_cfg] {
        cfg.hub_quic_endpoint = hub.quic_addr.to_string();
        cfg.hub_tcp_fallback_endpoint = hub.tcp_addr.map(|a| a.to_string());
    }

    let j3 = start_node_agent(j3_cfg).await.unwrap();
    let mac = start_node_agent(mac_cfg.clone()).await.unwrap();
    let phone = start_node_agent(phone_cfg).await.unwrap();
    assert!(j3.wait_connected(Duration::from_secs(8)).await);
    assert!(mac.wait_connected(Duration::from_secs(8)).await);
    assert!(phone.wait_connected(Duration::from_secs(8)).await);

    let http = new_local_http_client();
    let j3_http = format!("http://{}", j3.local_http_addr.unwrap());
    let phone_http = format!("http://{}", phone.local_http_addr.unwrap());
    let mac_http = format!("http://{}", mac.local_http_addr.unwrap());

    // 1. Transitive controller (macbook) -> hub -> spoke (j3) MCP call with ZERO pairwise linking.
    let (status, _, body) = execute_local_http(
        &http,
        &mac_http,
        None,
        "POST",
        "/nodes/j3/mcp",
        &[("content-type".into(), "application/json".into())],
        br#"{"method":"tools/call","name":"t3_project_list"}"#.to_vec().into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let parsed: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["result"]["structuredContent"]["from"], "J3-GPU");
    assert_eq!(j3_t3.mcp_calls.lock().await.len(), 1);

    // 1b. Least-privilege spoke isolation: default `Spoke` (j3) cannot proxy or exec on macbook/hetz,
    //     and its catalog hides nodes it cannot reach.
    let (status, _, _) = execute_local_http(
        &http,
        &j3_http,
        None,
        "POST",
        "/nodes/macbook/mcp",
        &[("content-type".into(), "application/json".into())],
        br#"{"method":"tools/call","name":"t3_project_list"}"#.to_vec().into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 403);
    assert_eq!(mac_t3.mcp_calls.lock().await.len(), 0);

    let (status, _, _) = execute_local_http(
        &http,
        &j3_http,
        None,
        "POST",
        "/_cluster/exec",
        &[("content-type".into(), "application/json".into())],
        serde_json::to_vec(&json!({
            "target": "hetz",
            "command": ["sh", "-c", "printf 'should-not-run'"]
        }))
        .unwrap()
        .into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 502);

    let (status, _, j3_nodes_body) = execute_local_http(
        &http,
        &j3_http,
        None,
        "GET",
        "/_cluster/nodes",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let j3_nodes: Value = serde_json::from_slice(&j3_nodes_body).unwrap();
    let visible_ids: Vec<&str> = j3_nodes["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|n| n["node_id"].as_str())
        .collect();
    assert!(
        !visible_ids.contains(&"macbook") && !visible_ids.contains(&"hetz"),
        "isolated spoke should not see macbook/hetz in catalog: {visible_ids:?}"
    );

    // 2. Capability-based remote exec (`tag:gpu` resolves to `j3`).
    let (status, _, body) = execute_local_http(
        &http,
        &phone_http,
        None,
        "POST",
        "/_cluster/exec",
        &[("content-type".into(), "application/json".into())],
        serde_json::to_vec(&json!({
            "target": "tag:gpu",
            "command": ["sh", "-c", "printf 'gpu-ready'"]
        }))
        .unwrap()
        .into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let exec_resp: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(exec_resp["exit_code"], 0);
    assert_eq!(exec_resp["stdout"], "gpu-ready");

    // 3. Canonical settings sync pushed from hub -> spokes.
    let (status, _, _) = execute_local_http(
        &http,
        &hub_http,
        None,
        "PUT",
        "/_cluster/settings",
        &[("content-type".into(), "application/json".into())],
        br#"{"idleCompaction":"off","autoResumeLimitedThreads":true}"#.to_vec().into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (status, _, body) = execute_local_http(
        &http,
        &j3_http,
        None,
        "GET",
        "/_cluster/settings",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let pushed: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(pushed["version"], 1);

    // 4. Warm thread projection cache on phone/hub while MacBook is awake.
    let (mut phone_ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://{}/nodes/macbook/ws?orchestrationProtocol=2",
        phone.local_http_addr.unwrap()
    ))
    .await
    .unwrap();
    phone_ws
        .send(ClientWsMsg::Text(
            json!({
                "_tag": "Request",
                "id": "r1",
                "tag": "orchestration.getThreadProjection",
                "payload": { "threadId": "thread-mac-1" }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let msg = phone_ws.next().await.unwrap().unwrap().into_text().unwrap();
    let resp: Value = serde_json::from_str(&msg).unwrap();
    assert_eq!(resp["exit"]["value"]["title"], "Thread on MacBook");

    // 5. Same-machine loopback fast-path works on MacBook.
    let (status, _, body) = execute_local_http(
        &http,
        &mac_http,
        None,
        "GET",
        "/nodes/macbook/.well-known/t3/environment",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["environmentId"],
        "env-mac"
    );

    // 6. Put MacBook to sleep -> phone keeps the SAME WS open, reads cached thread,
    //    queues idempotent command twice (deduplicated), then wakes MacBook and verifies auto-drain!
    mac.shutdown();
    tokio::time::sleep(Duration::from_millis(200)).await;

    for (req_id, cid) in [("r-cmd-1", "cmd-wake-42"), ("r-cmd-2", "cmd-wake-42")] {
        phone_ws
            .send(ClientWsMsg::Text(
                json!({
                    "_tag": "Request",
                    "id": req_id,
                    "tag": "orchestration.dispatchCommand",
                    "payload": { "type": "turn.send", "commandId": cid, "text": "run xcodebuild" }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let queued_text = phone_ws.next().await.unwrap().unwrap().into_text().unwrap();
        let queued: Value = serde_json::from_str(&queued_text).unwrap();
        assert_eq!(queued["exit"]["_tag"], "Success");
        assert_eq!(queued["exit"]["value"]["sequence"], 0);
        assert_eq!(queued["exit"]["value"]["queued"], true);
        assert_eq!(queued["exit"]["value"]["commandId"], "cmd-wake-42");
    }
    assert!(mac_t3.received_commands.lock().await.is_empty());

    // Wake MacBook back up -> hub automatically drains the single deduplicated command.
    let mac_reborn = start_node_agent(mac_cfg).await.unwrap();
    assert!(mac_reborn.wait_connected(Duration::from_secs(8)).await);

    let deadline = Instant::now() + Duration::from_secs(5);
    while mac_t3.received_commands.lock().await.is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        *mac_t3.received_commands.lock().await,
        vec!["cmd-wake-42".to_owned()]
    );

    mac_reborn.shutdown();
    phone.shutdown();
    j3.shutdown();
    hub.shutdown();
}

#[tokio::test]
async fn interactive_rpcs_do_not_stall_behind_bulk_diff_under_packet_loss() {
    let tmp = tempfile::tempdir().unwrap();
    // Bulk diff takes 450 ms and returns ~1.4 MB; interactive terminal/probe returns immediately.
    let (hetz_t3_addr, _) = start_mock_t3_server("env-hetz", "Hetz", 450).await;

    let (_, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: None,
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "localhost".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::MlDsa65V1,
        local_t3_url: Some(format!("http://{hetz_t3_addr}")),
        local_tags: vec!["linux".into()],
        local_exec_enabled: false,
    })
    .unwrap();

    let mut laptop_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "macbook".into(),
            label: "MacBook".into(),
            role: PeerRole::Client,
            alg: AuthAlg::PskBlake3V1,
            tags: vec![],
            local_http_bind: Some("127.0.0.1:0".into()),
            local_t3_url: None,
            exec_enabled: false,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();

    let hub = start_hub(hub_cfg).await.unwrap();
    // Simulate ~4% packet loss (1 in 25 UDP datagrams dropped) + 15 ms one-way latency (~30 ms RTT).
    let (lossy_addr, dropped_pkts) = start_lossy_udp_proxy(hub.quic_addr, 25, 15).await;
    laptop_cfg.hub_quic_endpoint = lossy_addr.to_string();

    let laptop = start_node_agent(laptop_cfg).await.unwrap();
    assert!(laptop.wait_connected(Duration::from_secs(10)).await);

    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://{}/ws?orchestrationProtocol=2&frameParts=1",
        laptop.local_http_addr.unwrap()
    ))
    .await
    .unwrap();

    // Fire 2 large Bulk diff RPCs first.
    for i in 0..2 {
        ws.send(ClientWsMsg::Text(
            json!({
                "_tag": "Request",
                "id": format!("bulk-{i}"),
                "tag": "orchestration.getFullThreadDiff",
                "payload": {}
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }

    // Immediately fire Ping + Interactive terminal.write & server.probe behind them.
    let t_start = Instant::now();
    ws.send(ClientWsMsg::Text(r#"{"_tag":"Ping"}"#.to_owned().into()))
        .await
        .unwrap();
    for i in 0..5 {
        ws.send(ClientWsMsg::Text(
            json!({
                "_tag": "Request",
                "id": format!("fast-{i}"),
                "tag": "terminal.write",
                "payload": { "data": format!("k{i}") }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    }

    let mut joiner = t3_link_proto::rpc::FramePartJoiner::new(16 * 1024 * 1024);
    let mut fast_done = 0usize;
    let mut bulk_done = 0usize;
    let mut fast_before_bulk = 0usize;
    let mut saw_pong = false;
    let mut fast_all_elapsed = None;

    let deadline = Instant::now() + Duration::from_secs(15);
    while (fast_done < 5 || bulk_done < 2 || !saw_pong) && Instant::now() < deadline {
        let frame = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("timed out waiting for WS response")
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let Some(whole) = joiner.push(&frame).unwrap() else {
            continue;
        };
        let val: Value = serde_json::from_str(&whole).unwrap();
        if val["_tag"] == "Pong" {
            saw_pong = true;
            continue;
        }
        let req_id = val["requestId"].as_str().unwrap_or("");
        if req_id.starts_with("fast-") {
            fast_done += 1;
            if bulk_done == 0 {
                fast_before_bulk += 1;
            }
            if fast_done == 5 {
                fast_all_elapsed = Some(t_start.elapsed());
            }
        } else if req_id.starts_with("bulk-") {
            bulk_done += 1;
            assert!(val["exit"]["value"]["diff"].as_str().unwrap().len() > 1_000_000);
        }
    }

    assert!(saw_pong);
    assert_eq!(fast_done, 5);
    assert_eq!(bulk_done, 2);
    assert_eq!(
        fast_before_bulk, 5,
        "all 5 interactive RPCs should overtake the queued 1.4 MB bulk diffs without HoL blocking"
    );
    assert!(
        fast_all_elapsed.unwrap() < Duration::from_millis(450),
        "interactive RPCs took {:?}, expected to finish before bulk delay",
        fast_all_elapsed
    );
    assert!(
        dropped_pkts.load(Ordering::Relaxed) > 0,
        "lossy proxy must actually drop packets during the transfer"
    );

    laptop.shutdown();
    hub.shutdown();
}

#[tokio::test]
async fn supports_live_dual_key_algorithm_migration() {
    let tmp = tempfile::tempdir().unwrap();
    let (_, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: None,
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "localhost".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::MlDsa65V1,
        local_t3_url: None,
        local_tags: vec![],
        local_exec_enabled: false,
    })
    .unwrap();

    let mut j5_old = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "j5".into(),
            label: "J5".into(),
            role: PeerRole::Spoke,
            alg: AuthAlg::PskBlake3V1,
            tags: vec!["gpu".into()],
            local_http_bind: None,
            local_t3_url: None,
            exec_enabled: false,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();

    // Rotate from symmetric PSK -> FIPS 204 ML-DSA-65 while keeping old key active.
    let new_key = rotate_peer_key(&mut hub_cfg, "j5", AuthAlg::MlDsa65V1, false).unwrap();
    let mut j5_new = j5_old.clone();
    j5_new.local_key = new_key;

    let hub = start_hub(hub_cfg).await.unwrap();
    j5_old.hub_quic_endpoint = hub.quic_addr.to_string();
    j5_new.hub_quic_endpoint = hub.quic_addr.to_string();

    let a_old = start_node_agent(j5_old).await.unwrap();
    assert!(a_old.wait_connected(Duration::from_secs(5)).await);
    a_old.shutdown();

    let a_new = start_node_agent(j5_new).await.unwrap();
    assert!(a_new.wait_connected(Duration::from_secs(5)).await);
    a_new.shutdown();

    hub.shutdown();
}

#[tokio::test]
async fn connects_with_raw_ip_public_host_using_dns_sni_and_cert_pin() {
    let tmp = tempfile::tempdir().unwrap();
    let (_, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: Some("127.0.0.1:0".into()),
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "127.0.0.1".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::MlDsa65V1,
        local_t3_url: None,
        local_tags: vec!["linux".into()],
        local_exec_enabled: false,
    })
    .unwrap();
    assert_eq!(hub_cfg.public_server_name, "t3-link.local");

    let mut spoke_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "j3".into(),
            label: "J3".into(),
            role: PeerRole::Spoke,
            alg: AuthAlg::PskBlake3V1,
            tags: vec!["gpu".into()],
            local_http_bind: None,
            local_t3_url: None,
            exec_enabled: false,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();

    let hub = start_hub(hub_cfg).await.unwrap();
    spoke_cfg.hub_quic_endpoint = hub.quic_addr.to_string();
    spoke_cfg.hub_tcp_fallback_endpoint = hub.tcp_addr.map(|a| a.to_string());

    let agent = start_node_agent(spoke_cfg).await.unwrap();
    assert!(agent.wait_connected(Duration::from_secs(5)).await);
    assert_eq!(agent.status().await.transport.as_deref(), Some("quic"));
    agent.shutdown();
    hub.shutdown();
}

#[tokio::test]
async fn hot_reload_updates_peer_acls_and_revokes_removed_peers() {
    let tmp = tempfile::tempdir().unwrap();
    let (hetz_t3_addr, _) = start_mock_t3_server("env-hetz", "Hetz", 0).await;
    let (cfg_path, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: None,
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "localhost".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::MlDsa65V1,
        local_t3_url: Some(format!("http://{hetz_t3_addr}")),
        local_tags: vec!["linux".into(), "hub".into()],
        local_exec_enabled: false,
    })
    .unwrap();

    let mut j3_cfg = add_node(
        &mut hub_cfg,
        AddNodeParams {
            node_id: "j3".into(),
            label: "J3".into(),
            role: PeerRole::Spoke,
            alg: AuthAlg::PskBlake3V1,
            tags: vec!["gpu".into()],
            local_http_bind: Some("127.0.0.1:0".into()),
            local_t3_url: None,
            exec_enabled: false,
            allow_proxy_to: None,
            allow_exec_to: None,
        },
    )
    .unwrap();
    save_toml(&cfg_path, &hub_cfg).unwrap();

    let hub = start_hub_from_path(cfg_path.clone()).await.unwrap();
    let hub_http = format!("http://{}", hub.local_http_addr.unwrap());
    j3_cfg.hub_quic_endpoint = hub.quic_addr.to_string();

    let j3 = start_node_agent(j3_cfg).await.unwrap();
    assert!(j3.wait_connected(Duration::from_secs(5)).await);
    let j3_http = format!("http://{}", j3.local_http_addr.unwrap());
    let http = new_local_http_client();

    // Initially blocked from reaching hub.
    let (status, _, _) = execute_local_http(
        &http,
        &j3_http,
        None,
        "GET",
        "/nodes/hetz/.well-known/t3/environment",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 403);

    // Grant `hetz` proxy access in hub.toml and hot-reload via POST /_cluster/reload.
    hub_cfg.peers[0].allow_proxy_to = Some(vec!["hetz".into()]);
    save_toml(&cfg_path, &hub_cfg).unwrap();
    let (status, _, _) = execute_local_http(
        &http,
        &hub_http,
        None,
        "POST",
        "/_cluster/reload",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);

    let (status, _, body) = execute_local_http(
        &http,
        &j3_http,
        None,
        "GET",
        "/nodes/hetz/.well-known/t3/environment",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["environmentId"],
        "env-hetz"
    );

    // Revoke peer and reload -> live session is closed immediately.
    hub_cfg.peers.clear();
    save_toml(&cfg_path, &hub_cfg).unwrap();
    let (status, _, _) = execute_local_http(
        &http,
        &hub_http,
        None,
        "POST",
        "/_cluster/reload",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);

    let deadline = Instant::now() + Duration::from_secs(3);
    while j3.status().await.connected && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!j3.status().await.connected, "revoked peer should be disconnected");

    j3.shutdown();
    hub.shutdown();
}

#[tokio::test]
async fn single_use_pair_invite_enrolls_persists_burns_and_rotates() {
    let tmp = tempfile::tempdir().unwrap();
    let (hetz_t3_addr, _) = start_mock_t3_server("env-hetz", "Hetz", 0).await;
    let (cfg_path, mut hub_cfg) = init_hub(InitHubParams {
        dir: tmp.path().join("hub"),
        hub_node_id: "hetz".into(),
        label: "Hetz".into(),
        quic_bind: "127.0.0.1:0".into(),
        tcp_fallback_bind: None,
        local_http_bind: "127.0.0.1:0".into(),
        public_host: "127.0.0.1".into(),
        cert_kind: CertKeyKind::MlDsa65,
        hub_auth_alg: AuthAlg::HybridMlDsa65SlhDsaV1,
        local_t3_url: Some(format!("http://{hetz_t3_addr}")),
        local_tags: vec!["hub".into()],
        local_exec_enabled: false,
    })
    .unwrap();
    hub_cfg.public_quic_endpoint = None;
    hub_cfg.public_tcp_endpoint = None;
    save_toml(&cfg_path, &hub_cfg).unwrap();

    let hub = start_hub_from_path(cfg_path.clone()).await.unwrap();
    let hub_http = format!("http://{}", hub.local_http_addr.unwrap());
    let http = new_local_http_client();

    // 1. Mint a single-use pairing invite for a new `phone` client over loopback HTTP.
    let (status, _, body) = execute_local_http(
        &http,
        &hub_http,
        None,
        "POST",
        "/_cluster/pair-invite",
        &[("content-type".into(), "application/json".into())],
        serde_json::to_vec(&json!({
            "node_id": "phone",
            "label": "Pixel",
            "role": "client",
            "ttl_secs": 120
        }))
        .unwrap()
        .into(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let invite: Value = serde_json::from_slice(&body).unwrap();
    let uri = invite["uri"].as_str().unwrap().to_owned();
    assert!(uri.starts_with("t3code://link-pair?"));

    // 2. Wrong pairing code is rejected over cert-pinned PQ QUIC and leaves hub.toml untouched.
    let wrong_uri = format!(
        "{}&code=WRONG_CODE_0123456789_INVALID",
        uri.split("&code=").next().unwrap()
    );
    assert!(t3_link_core::config::claim_pair_invite_uri(&wrong_uri).await.is_err());
    let persisted_before: t3_link_core::config::HubConfig =
        t3_link_core::config::load_toml(&cfg_path).unwrap();
    assert!(persisted_before.peers.is_empty());

    // 3. Valid code succeeds once, returns a working NodeConfig JSON, and persists peer to hub.toml.
    let claimed_json = t3_link_core::config::claim_pair_invite_uri(&uri).await.unwrap();
    let claimed_cfg: t3_link_core::config::NodeConfig =
        serde_json::from_str(&claimed_json).unwrap();
    assert_eq!(claimed_cfg.node_id, "phone");
    assert_eq!(claimed_cfg.role, PeerRole::Client);

    let persisted_after: t3_link_core::config::HubConfig =
        t3_link_core::config::load_toml(&cfg_path).unwrap();
    assert_eq!(persisted_after.peers.len(), 1);
    assert_eq!(persisted_after.peers[0].node_id, "phone");

    // 4. Replaying the exact same single-use URI is immediately rejected.
    assert!(t3_link_core::config::claim_pair_invite_uri(&uri).await.is_err());

    // 5. Claimed config connects over strict PQ QUIC and proxies to hetz.
    let phone1 = start_node_agent(claimed_cfg).await.unwrap();
    assert!(phone1.wait_connected(Duration::from_secs(8)).await);
    let phone1_http = format!("http://{}", phone1.local_http_addr.unwrap());
    let (status, _, body) = execute_local_http(
        &http,
        &phone1_http,
        None,
        "GET",
        "/nodes/hetz/.well-known/t3/environment",
        &[],
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["environmentId"], "env-hetz");

    // 6. Re-pairing `phone` with default `replace_existing: true` rotates its key and drops phone1.
    let invite2 = hub
        .create_pair_invite(serde_json::from_str(r#"{"node_id":"phone"}"#).unwrap())
        .unwrap();
    let claimed2_json = t3_link_core::config::claim_pair_invite_uri(&invite2.uri)
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while phone1.status().await.connected && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!phone1.status().await.connected, "previous phone session must be disconnected on replace");

    let claimed2_cfg: t3_link_core::config::NodeConfig =
        serde_json::from_str(&claimed2_json).unwrap();
    let phone2 = start_node_agent(claimed2_cfg).await.unwrap();
    assert!(phone2.wait_connected(Duration::from_secs(8)).await);

    phone1.shutdown();
    phone2.shutdown();
    hub.shutdown();
}
