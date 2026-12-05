//! Media signaling over `/ws`: `ice_servers` on join, SDP offer/answer through
//! the SFU actor, trickled ICE, and the authz errors for media messages.

use std::time::{Duration, Instant};

use axum::serve;
use futures_util::{SinkExt, StreamExt};
use ptt_server::auth::AuthConfig;
use ptt_server::protocol::{ClientMessage, ErrorCode, ServerMessage};
use ptt_server::sfu::session;
use ptt_server::sfu::MediaConfig;
use ptt_server::turn::TurnConfig;
use ptt_server::{app, AppState};
use str0m::media::{Direction, MediaKind};
use str0m::net::Protocol;
use str0m::{Candidate, Rtc};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_server() -> String {
    let mut state = AppState::new(AuthConfig::default());
    let media = MediaConfig {
        media_addr: "127.0.0.1:0".parse().expect("ephemeral media addr"),
        ..MediaConfig::default()
    };
    let sfu = session::start(media, state.registry.clone())
        .await
        .expect("start sfu");
    state.metrics = sfu.metrics();
    state.sfu = Some(sfu);
    state.turn = Some(TurnConfig {
        secret: "north".into(),
        urls: vec!["turn:127.0.0.1:3478?transport=udp".into()],
        ttl_secs: 3600,
    });

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = serve(listener, app(state)).await;
    });
    format!("ws://{addr}/ws")
}

async fn send(ws: &mut Ws, message: &ClientMessage) {
    let text = serde_json::to_string(message).expect("serialize client message");
    ws.send(Message::Text(text.into())).await.expect("send");
}

async fn recv(ws: &mut Ws) -> ServerMessage {
    let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for server message")
        .expect("stream ended")
        .expect("websocket error");
    let text = match frame {
        Message::Text(text) => text,
        other => panic!("expected text frame, got {other:?}"),
    };
    serde_json::from_str(&text).expect("valid server message")
}

async fn join(ws: &mut Ws, channel: &str, peer: &str) {
    send(
        ws,
        &ClientMessage::Join {
            channel: channel.into(),
            peer: peer.into(),
            channel_token: None,
            invite_token: None,
        },
    )
    .await;
}

/// Build a real browser-shaped offer: sendonly microphone + recvonly speaker,
/// each with its own mid.
fn build_offer() -> (String, String, String) {
    let mut rtc = Rtc::builder().set_rtp_mode(true).build(Instant::now());
    let local = "127.0.0.1:9999".parse().expect("local addr");
    rtc.add_local_candidate(Candidate::host(local, Protocol::Udp).expect("candidate"));

    let mut api = rtc.sdp_api();
    let mic = api.add_media(
        MediaKind::Audio,
        Direction::SendOnly,
        Some("stream".into()),
        Some("mic".into()),
        None,
    );
    let speaker = api.add_media(
        MediaKind::Audio,
        Direction::RecvOnly,
        Some("stream".into()),
        Some("speaker".into()),
        None,
    );
    let (offer, _pending) = api.apply().expect("offer");

    (offer.to_sdp_string(), mic.to_string(), speaker.to_string())
}

fn m_section(sdp: &str, mid: &str) -> String {
    sdp.split("m=")
        .find(|part| part.contains(&format!("a=mid:{mid}")))
        .unwrap_or_default()
        .to_owned()
}

#[tokio::test]
async fn join_reports_turn_servers_when_the_relay_runs() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));

    match recv(&mut ws).await {
        ServerMessage::IceServers { servers } => {
            assert_eq!(servers.len(), 1);
            assert_eq!(servers[0].urls, ["turn:127.0.0.1:3478?transport=udp"]);
            let expiry = servers[0]
                .username
                .split(':')
                .next()
                .expect("username prefix")
                .parse::<u64>()
                .expect("expiry timestamp");
            assert!(expiry > 1_700_000_000);
            assert!(!servers[0].credential.is_empty());
        }
        other => panic!("expected ice_servers, got {other:?}"),
    }
}

#[tokio::test]
async fn media_offer_is_answered_with_egress_direction() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    let (offer, mic, speaker) = build_offer();
    send(&mut ws, &ClientMessage::MediaOffer { offer }).await;

    match recv(&mut ws).await {
        ServerMessage::MediaAnswer { answer } => {
            str0m::change::SdpAnswer::from_sdp_string(&answer).expect("valid answer sdp");
            assert!(
                m_section(&answer, &mic).contains("a=recvonly"),
                "server must receive on the mic line:\n{answer}"
            );
            assert!(
                m_section(&answer, &speaker).contains("a=sendonly"),
                "server must send on the speaker line:\n{answer}"
            );
        }
        other => panic!("expected media_answer, got {other:?}"),
    }
}

#[tokio::test]
async fn media_ice_is_accepted_after_an_offer() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    let (offer, _, _) = build_offer();
    send(&mut ws, &ClientMessage::MediaOffer { offer }).await;
    assert!(matches!(
        recv(&mut ws).await,
        ServerMessage::MediaAnswer { .. }
    ));

    let candidate = Candidate::host("127.0.0.1:9999".parse().expect("addr"), Protocol::Udp)
        .expect("candidate")
        .to_sdp_string();
    send(&mut ws, &ClientMessage::MediaIce { candidate }).await;
    send(&mut ws, &ClientMessage::ChannelsList).await;

    match recv(&mut ws).await {
        ServerMessage::Channels { .. } => {}
        other => panic!("media_ice must not produce an error, got {other:?}"),
    }
}

#[tokio::test]
async fn unparseable_media_ice_is_ignored() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    for candidate in [
        "candidate:1 1 udp 2122260223 8f2a-1b2c.local 54321 typ host",
        "not-a-candidate",
        "",
    ] {
        send(
            &mut ws,
            &ClientMessage::MediaIce {
                candidate: candidate.into(),
            },
        )
        .await;
    }
    send(&mut ws, &ClientMessage::ChannelsList).await;

    match recv(&mut ws).await {
        ServerMessage::Channels { .. } => {}
        other => panic!("unparseable ICE must be ignored, got {other:?}"),
    }
}

#[tokio::test]
async fn media_offer_is_answered_after_leaving_and_rejoining() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    let (offer, _, _) = build_offer();
    send(&mut ws, &ClientMessage::MediaOffer { offer }).await;
    assert!(matches!(
        recv(&mut ws).await,
        ServerMessage::MediaAnswer { .. }
    ));

    send(&mut ws, &ClientMessage::Leave).await;

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    let (offer, _, _) = build_offer();
    send(&mut ws, &ClientMessage::MediaOffer { offer }).await;
    match recv(&mut ws).await {
        ServerMessage::MediaAnswer { .. } => {}
        other => panic!("second offer after leave must be answered, got {other:?}"),
    }
}

#[tokio::test]
async fn media_offer_before_join_is_not_joined() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    let (offer, _, _) = build_offer();
    send(&mut ws, &ClientMessage::MediaOffer { offer }).await;

    match recv(&mut ws).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::NotJoined),
        other => panic!("expected not_joined, got {other:?}"),
    }
}

#[tokio::test]
async fn malformed_media_offer_is_rejected() {
    let url = spawn_server().await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    join(&mut ws, "ch-1", "alice").await;
    assert!(matches!(recv(&mut ws).await, ServerMessage::Joined { .. }));
    assert!(matches!(recv(&mut ws).await, ServerMessage::IceServers { .. }));

    send(
        &mut ws,
        &ClientMessage::MediaOffer {
            offer: "not an sdp".into(),
        },
    )
    .await;

    match recv(&mut ws).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::MediaUnavailable),
        other => panic!("expected media_unavailable, got {other:?}"),
    }
}
