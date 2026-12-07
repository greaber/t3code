pub mod dialer;
pub mod handshake;
pub mod mux;
pub mod quic;
pub mod tcp_fallback;
pub mod tls;

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::time::Duration;

    use t3_link_proto::auth::{AuthAlg, generate_keypair};
    use t3_link_proto::frame::{read_frame, write_frame};
    use t3_link_proto::priority::StreamPriority;
    use t3_link_proto::wire::PeerRole;

    use crate::dialer::{DialOptions, dial_hub};
    use crate::handshake::{AuthorizedPeer, accept_authenticated_peer};
    use crate::mux::TransportKind;
    use crate::quic::QuicServer;
    use crate::tcp_fallback::TcpFallbackServer;
    use crate::tls::{CertKeyKind, generate_self_signed_cert};

    #[tokio::test]
    async fn quic_end_to_end_mldsa65_cert_strict_pq_hybrid_auth() {
        let cert = generate_self_signed_cert("hetz", &["localhost".into()], CertKeyKind::MlDsa65)
            .unwrap();
        let (hub_sk, hub_vk) =
            generate_keypair("hub-1", AuthAlg::HybridMlDsa65SlhDsaV1).unwrap();
        let (spoke_sk, spoke_vk) =
            generate_keypair("j3-1", AuthAlg::HybridMlDsa65SlhDsaV1).unwrap();

        let server = QuicServer::bind(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            &cert.cert_pem,
            &cert.key_pem,
            true,
        )
        .unwrap();
        let server_addr = server.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let session = server.accept_session().await.unwrap().unwrap();
            let authed = accept_authenticated_peer(
                &session,
                "hetz",
                Some(&hub_sk),
                |id| {
                    (id == "j3").then(|| AuthorizedPeer {
                        node_id: "j3".into(),
                        allowed_roles: vec![PeerRole::Spoke],
                        trusted_keys: vec![spoke_vk.clone()],
                    })
                },
                |_| (vec![], Some(1)),
            )
            .await
            .unwrap();
            assert_eq!(authed.node_id, "j3");

            let (mut send, mut recv) = session.accept_bi().await.unwrap();
            let msg = read_frame(&mut recv).await.unwrap();
            write_frame(&mut send, &msg, true).await.unwrap();
            send.finish_stream().await.unwrap();
            let _ = read_frame(&mut recv).await;
            drop(server);
        });

        let connected = dial_hub(
            &DialOptions {
                quic_endpoint: server_addr.to_string(),
                tcp_fallback_endpoint: None,
                server_name: "localhost".into(),
                pinned_cert_sha256: vec![cert.sha256_pin],
                strict_pq: true,
                fallback_delay: Duration::from_millis(200),
                connect_timeout: Duration::from_secs(10),
            },
            "j3",
            PeerRole::Spoke,
            &spoke_sk,
            &[hub_vk],
            None,
        )
        .await
        .unwrap();

        assert_eq!(connected.session.kind(), TransportKind::Quic);
        let (mut send, mut recv) = connected
            .session
            .open_bi(StreamPriority::Interactive)
            .await
            .unwrap();
        write_frame(&mut send, b"hello pq quic", false)
            .await
            .unwrap();
        let echoed = read_frame(&mut recv).await.unwrap();
        assert_eq!(echoed, b"hello pq quic");
        send.finish_stream().await.unwrap();
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn falls_back_to_pq_tls_tcp_when_udp_is_blackholed() {
        let cert = generate_self_signed_cert("hetz", &["localhost".into()], CertKeyKind::MlDsa65)
            .unwrap();
        let (psk_local, psk_trusted) = generate_keypair("mac-1", AuthAlg::PskBlake3V1).unwrap();

        let tcp_server = TcpFallbackServer::bind(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            &cert.cert_pem,
            &cert.key_pem,
            true,
        )
        .await
        .unwrap();
        let tcp_addr = tcp_server.local_addr().unwrap();

        // Bind an unbound UDP socket that reads nothing to simulate UDP-blocking Wi-Fi.
        let blackhole = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let blackhole_addr = blackhole.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let session = tcp_server.accept_session().await.unwrap();
            assert_eq!(session.kind(), TransportKind::TcpTlsFallback);
            assert!(
                session.negotiated_kx().contains("MLKEM"),
                "expected PQ KEX, got {}",
                session.negotiated_kx()
            );
            let authed = accept_authenticated_peer(
                &session,
                "hetz",
                None,
                |id| {
                    (id == "macbook").then(|| AuthorizedPeer {
                        node_id: "macbook".into(),
                        allowed_roles: vec![PeerRole::SpokeClient],
                        trusted_keys: vec![psk_trusted.clone()],
                    })
                },
                |_| (vec![], None),
            )
            .await
            .unwrap();
            assert_eq!(authed.node_id, "macbook");
            let (mut send, mut recv) = session.accept_bi().await.unwrap();
            let msg = read_frame(&mut recv).await.unwrap();
            write_frame(&mut send, &msg, false).await.unwrap();
            send.finish_stream().await.unwrap();
        });

        let connected = dial_hub(
            &DialOptions {
                quic_endpoint: blackhole_addr.to_string(),
                tcp_fallback_endpoint: Some(tcp_addr.to_string()),
                server_name: "localhost".into(),
                pinned_cert_sha256: vec![cert.sha256_pin],
                strict_pq: true,
                fallback_delay: Duration::from_millis(120),
                connect_timeout: Duration::from_secs(10),
            },
            "macbook",
            PeerRole::SpokeClient,
            &psk_local,
            &[],
            None,
        )
        .await
        .unwrap();
        drop(blackhole);

        assert_eq!(connected.session.kind(), TransportKind::TcpTlsFallback);
        let (mut send, mut recv) = connected
            .session
            .open_bi(StreamPriority::Control)
            .await
            .unwrap();
        write_frame(&mut send, b"via-tcp-fallback", false)
            .await
            .unwrap();
        assert_eq!(read_frame(&mut recv).await.unwrap(), b"via-tcp-fallback");
        server_task.await.unwrap();
    }
}
