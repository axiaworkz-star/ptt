use std::collections::HashMap;
use std::time::Duration;

use axum::serve;
use futures_util::{SinkExt, StreamExt};
use ptt_server::auth::AuthConfig;
use ptt_server::protocol::{ClientMessage, ErrorCode, ServerMessage};
use ptt_server::{app, AppState};
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_server(auth: AuthConfig) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        if let Err(err) = serve(listener, app(AppState::new(auth))).await {
            eprintln!("server error: {err}");
        }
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

#[tokio::test]
async fn two_peers_relay_signals_and_membership_events() {
    let url = spawn_server(AuthConfig::default()).await;

    let (mut a, _) = connect_async(&url).await.expect("connect a");
    join(&mut a, "ch-1", "a").await;
    match recv(&mut a).await {
        ServerMessage::Joined {
            channel,
            peer,
            peers,
        } => {
            assert_eq!(channel, "ch-1");
            assert_eq!(peer, "a");
            assert!(peers.is_empty());
        }
        other => panic!("unexpected message: {other:?}"),
    }

    let (mut b, _) = connect_async(&url).await.expect("connect b");
    join(&mut b, "ch-1", "b").await;
    match recv(&mut a).await {
        ServerMessage::PeerJoined { peer } => assert_eq!(peer, "b"),
        other => panic!("unexpected message: {other:?}"),
    }
    match recv(&mut b).await {
        ServerMessage::Joined { peers, .. } => assert_eq!(peers, vec!["a"]),
        other => panic!("unexpected message: {other:?}"),
    }

    let offer = json!({"type": "offer", "sdp": "v=0"});
    send(
        &mut a,
        &ClientMessage::Signal {
            to: None,
            payload: offer.as_object().cloned().expect("object payload"),
        },
    )
    .await;
    match recv(&mut b).await {
        ServerMessage::Signal { from, payload } => {
            assert_eq!(from, "a");
            assert_eq!(payload, offer.as_object().cloned().expect("object payload"));
        }
        other => panic!("unexpected message: {other:?}"),
    }

    b.close(None).await.expect("close b");
    match recv(&mut a).await {
        ServerMessage::PeerLeft { peer } => assert_eq!(peer, "b"),
        other => panic!("unexpected message: {other:?}"),
    }
}

#[tokio::test]
async fn key_state_and_targeted_signals_are_relayed() {
    let url = spawn_server(AuthConfig::default()).await;
    let (mut a, _) = connect_async(&url).await.expect("connect a");
    let (mut b, _) = connect_async(&url).await.expect("connect b");
    join(&mut a, "ch-1", "a").await;
    assert!(matches!(recv(&mut a).await, ServerMessage::Joined { .. }));
    join(&mut b, "ch-1", "b").await;
    assert!(matches!(
        recv(&mut a).await,
        ServerMessage::PeerJoined { .. }
    ));
    assert!(matches!(recv(&mut b).await, ServerMessage::Joined { .. }));

    send(&mut a, &ClientMessage::Key { down: true }).await;
    match recv(&mut b).await {
        ServerMessage::Key { peer, down } => {
            assert_eq!(peer, "a");
            assert!(down);
        }
        other => panic!("unexpected message: {other:?}"),
    }

    let ice = json!({"type": "ice", "candidate": {"candidate": "candidate:1"}});
    send(
        &mut b,
        &ClientMessage::Signal {
            to: Some("a".into()),
            payload: ice.as_object().cloned().expect("object payload"),
        },
    )
    .await;
    match recv(&mut a).await {
        ServerMessage::Signal { from, payload } => {
            assert_eq!(from, "b");
            assert_eq!(payload, ice.as_object().cloned().expect("object payload"));
        }
        other => panic!("unexpected message: {other:?}"),
    }
}

#[tokio::test]
async fn server_token_is_required_at_upgrade() {
    let auth = AuthConfig {
        signal_token: Some("secret".into()),
        ..AuthConfig::default()
    };
    let url = spawn_server(auth).await;

    assert!(connect_async(&url).await.is_err());
    assert!(connect_async(format!("{url}?token=wrong")).await.is_err());

    let (mut ws, _) = connect_async(format!("{url}?token=secret"))
        .await
        .expect("authorized connect");
    let _ = ws.close(None).await;
}

#[tokio::test]
async fn bad_channel_token_is_rejected() {
    let auth = AuthConfig {
        channel_tokens: HashMap::from([("ch-1".to_owned(), "abc".to_owned())]),
        ..AuthConfig::default()
    };
    let url = spawn_server(auth).await;
    let (mut ws, _) = connect_async(&url).await.expect("connect");

    send(
        &mut ws,
        &ClientMessage::Join {
            channel: "ch-1".into(),
            peer: "a".into(),
            channel_token: Some("wrong".into()),
            invite_token: None,
        },
    )
    .await;

    match recv(&mut ws).await {
        ServerMessage::Error { code, .. } => {
            assert_eq!(code, ErrorCode::ChannelTokenInvalid);
        }
        other => panic!("unexpected message: {other:?}"),
    }
}
