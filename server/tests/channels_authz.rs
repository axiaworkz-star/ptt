use std::time::Duration;

use axum::serve;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use ptt_server::auth::AuthConfig;
use ptt_server::channels::{ChannelKind, ChannelStore, MemoryStore};
use ptt_server::protocol::{ChannelSummary, ClientMessage, ErrorCode, ServerMessage};
use ptt_server::{app, AppState};
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_server() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        if let Err(err) = serve(listener, app(AppState::new(AuthConfig::default()))).await {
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

async fn recv_error(ws: &mut Ws) -> ErrorCode {
    match recv(ws).await {
        ServerMessage::Error { code, .. } => code,
        other => panic!("expected error, got {other:?}"),
    }
}

async fn expect_silence(ws: &mut Ws) {
    assert!(
        tokio::time::timeout(Duration::from_millis(250), ws.next())
            .await
            .is_err(),
        "unexpected message from peer"
    );
}

async fn identify(ws: &mut Ws, peer: &str) {
    send(
        ws,
        &ClientMessage::Join {
            channel: format!("identity-{peer}"),
            peer: peer.into(),
            channel_token: None,
            invite_token: None,
        },
    )
    .await;
    match recv(ws).await {
        ServerMessage::Joined { .. } => {}
        other => panic!("unexpected message: {other:?}"),
    }
}

async fn create(ws: &mut Ws, name: &str, kind: ChannelKind) -> (ChannelSummary, Option<String>) {
    send(
        ws,
        &ClientMessage::ChannelCreate {
            name: name.into(),
            kind,
            invite_token: None,
        },
    )
    .await;
    match recv(ws).await {
        ServerMessage::ChannelCreated {
            channel,
            invite_token,
        } => (channel, invite_token),
        other => panic!("unexpected message: {other:?}"),
    }
}

async fn list(ws: &mut Ws) -> Vec<ChannelSummary> {
    send(ws, &ClientMessage::ChannelsList).await;
    match recv(ws).await {
        ServerMessage::Channels { channels } => channels,
        other => panic!("unexpected message: {other:?}"),
    }
}

async fn join_channel(ws: &mut Ws, channel: &str, token: Option<&str>) -> ServerMessage {
    send(
        ws,
        &ClientMessage::ChannelJoin {
            channel: channel.into(),
            invite_token: token.map(str::to_owned),
        },
    )
    .await;
    recv(ws).await
}

#[tokio::test]
async fn public_channel_is_listed_and_join_registers_one_member() {
    let url = spawn_server().await;
    let (mut a, _) = connect_async(&url).await.expect("connect a");
    identify(&mut a, "a1").await;

    let (summary, token) = create(&mut a, "Public-One", ChannelKind::Public).await;
    assert!(token.is_none());
    assert!(list(&mut a)
        .await
        .iter()
        .any(|c| c.id == summary.id && c.member_count == 1));

    match join_channel(&mut a, &summary.id, None).await {
        ServerMessage::ChannelJoined { channel, members } => {
            assert_eq!(channel.id, summary.id);
            assert_eq!(members, vec!["a1"]);
        }
        other => panic!("unexpected message: {other:?}"),
    }
}

#[tokio::test]
async fn duplicate_channel_name_is_rejected_case_insensitively() {
    let url = spawn_server().await;
    let (mut a, _) = connect_async(&url).await.expect("connect a");
    identify(&mut a, "a2").await;

    let _ = create(&mut a, "Dup-Two", ChannelKind::Public).await;
    send(
        &mut a,
        &ClientMessage::ChannelCreate {
            name: "dup-two".into(),
            kind: ChannelKind::Public,
            invite_token: None,
        },
    )
    .await;
    assert_eq!(recv_error(&mut a).await, ErrorCode::ChannelExists);
}

#[tokio::test]
async fn private_channel_is_hidden_from_non_members_but_visible_to_owner() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut stranger, _) = connect_async(&url).await.expect("connect stranger");
    identify(&mut owner, "a3").await;
    identify(&mut stranger, "b3").await;

    let (summary, token) = create(&mut owner, "Priv-Three", ChannelKind::Private).await;
    assert!(token.is_some());
    assert!(!list(&mut stranger).await.iter().any(|c| c.id == summary.id));
    assert!(list(&mut owner).await.iter().any(|c| c.id == summary.id));
}

#[tokio::test]
async fn private_join_requires_matching_invite_token() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut joiner, _) = connect_async(&url).await.expect("connect joiner");
    identify(&mut owner, "a4").await;
    identify(&mut joiner, "b4").await;

    let (summary, token) = create(&mut owner, "Priv-Four", ChannelKind::Private).await;
    let token = token.expect("private channel returns a token");

    assert!(matches!(
        join_channel(&mut joiner, &summary.id, Some("wrong")).await,
        ServerMessage::Error {
            code: ErrorCode::NotMember,
            ..
        }
    ));

    match join_channel(&mut joiner, &summary.id, Some(&token)).await {
        ServerMessage::ChannelJoined { channel, members } => {
            assert_eq!(channel.id, summary.id);
            assert!(members.contains(&"b4".to_owned()));
        }
        other => panic!("unexpected message: {other:?}"),
    }
}

#[tokio::test]
async fn media_join_private_channel_uses_invite_token() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut guest, _) = connect_async(&url).await.expect("connect guest");
    hello(&mut owner, "a9").await;
    hello(&mut guest, "b9").await;

    let (summary, token) = create(&mut owner, "Priv-Nine", ChannelKind::Private).await;
    let token = token.expect("private channel returns a token");

    send(
        &mut guest,
        &ClientMessage::Join {
            channel: summary.id.clone(),
            peer: "b9".into(),
            channel_token: None,
            invite_token: None,
        },
    )
    .await;
    assert_eq!(recv_error(&mut guest).await, ErrorCode::NotMember);

    send(
        &mut guest,
        &ClientMessage::Join {
            channel: summary.id.clone(),
            peer: "b9".into(),
            channel_token: None,
            invite_token: Some(token),
        },
    )
    .await;
    match recv(&mut guest).await {
        ServerMessage::Joined { channel, peer, .. } => {
            assert_eq!(channel, summary.id);
            assert_eq!(peer, "b9");
        }
        other => panic!("unexpected message: {other:?}"),
    }

    send(
        &mut owner,
        &ClientMessage::Join {
            channel: summary.id.clone(),
            peer: "a9".into(),
            channel_token: None,
            invite_token: None,
        },
    )
    .await;
    match recv(&mut owner).await {
        ServerMessage::Joined { channel, peer, .. } => {
            assert_eq!(channel, summary.id);
            assert_eq!(peer, "a9");
        }
        other => panic!("owner rejoin should not need a token, got {other:?}"),
    }
}

#[tokio::test]
async fn only_owner_can_delete_and_deleted_channel_cannot_be_joined() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut other, _) = connect_async(&url).await.expect("connect other");
    identify(&mut owner, "a5").await;
    identify(&mut other, "b5").await;

    let (summary, _) = create(&mut owner, "Del-Five", ChannelKind::Public).await;

    send(
        &mut other,
        &ClientMessage::ChannelDelete {
            channel: summary.id.clone(),
        },
    )
    .await;
    assert_eq!(recv_error(&mut other).await, ErrorCode::NotOwner);

    send(
        &mut owner,
        &ClientMessage::ChannelDelete {
            channel: summary.id.clone(),
        },
    )
    .await;
    assert!(matches!(
        recv(&mut owner).await,
        ServerMessage::ChannelDeleted { channel } if channel == summary.id
    ));

    assert!(matches!(
        join_channel(&mut other, &summary.id, None).await,
        ServerMessage::Error {
            code: ErrorCode::ChannelNotFound,
            ..
        }
    ));
}

#[tokio::test]
async fn key_without_membership_is_rejected_without_fanout() {
    let url = spawn_server().await;
    let (mut member, _) = connect_async(&url).await.expect("connect member");
    let (mut stranger, _) = connect_async(&url).await.expect("connect stranger");
    identify(&mut member, "a6").await;
    let (summary, _) = create(&mut member, "Key-Six", ChannelKind::Public).await;
    assert!(matches!(
        join_channel(&mut member, &summary.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));

    send(&mut stranger, &ClientMessage::Key { down: true }).await;
    assert_eq!(recv_error(&mut stranger).await, ErrorCode::NotJoined);
    expect_silence(&mut member).await;
}

#[tokio::test]
async fn signal_without_membership_is_rejected_without_fanout() {
    let url = spawn_server().await;
    let (mut member, _) = connect_async(&url).await.expect("connect member");
    let (mut stranger, _) = connect_async(&url).await.expect("connect stranger");
    identify(&mut member, "a7").await;
    let (summary, _) = create(&mut member, "Sig-Seven", ChannelKind::Public).await;
    assert!(matches!(
        join_channel(&mut member, &summary.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));

    let payload = json!({"type": "offer", "sdp": "v=0"})
        .as_object()
        .cloned()
        .expect("object payload");
    send(
        &mut stranger,
        &ClientMessage::Signal {
            to: Some("a7".into()),
            payload,
        },
    )
    .await;
    assert_eq!(recv_error(&mut stranger).await, ErrorCode::NotJoined);
    expect_silence(&mut member).await;
}

#[tokio::test]
async fn key_after_channel_delete_is_rejected() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut peer, _) = connect_async(&url).await.expect("connect peer");
    identify(&mut owner, "a10").await;
    identify(&mut peer, "b10").await;

    let (summary, _) = create(&mut owner, "Gone-Ten", ChannelKind::Public).await;
    assert!(matches!(
        join_channel(&mut owner, &summary.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));
    assert!(matches!(
        join_channel(&mut peer, &summary.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));
    assert!(matches!(
        recv(&mut owner).await,
        ServerMessage::PeerJoined { .. }
    ));

    send(
        &mut owner,
        &ClientMessage::ChannelDelete {
            channel: summary.id.clone(),
        },
    )
    .await;
    assert!(matches!(
        recv(&mut owner).await,
        ServerMessage::ChannelDeleted { .. }
    ));

    send(&mut peer, &ClientMessage::Key { down: true }).await;
    assert_eq!(recv_error(&mut peer).await, ErrorCode::NotMember);
    expect_silence(&mut owner).await;
}

#[tokio::test]
async fn failed_private_join_keeps_current_membership() {
    let url = spawn_server().await;
    let (mut owner, _) = connect_async(&url).await.expect("connect owner");
    let (mut peer, _) = connect_async(&url).await.expect("connect peer");
    identify(&mut owner, "a8").await;
    identify(&mut peer, "b8").await;

    let (shared, _) = create(&mut owner, "Stay-Eight", ChannelKind::Public).await;
    assert!(matches!(
        join_channel(&mut owner, &shared.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));
    assert!(matches!(
        join_channel(&mut peer, &shared.id, None).await,
        ServerMessage::ChannelJoined { .. }
    ));
    assert!(matches!(
        recv(&mut owner).await,
        ServerMessage::PeerJoined { .. }
    ));

    let (secret, _) = create(&mut owner, "Stay-Eight-Secret", ChannelKind::Private).await;
    match join_channel(&mut peer, &secret.id, Some("wrong")).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::NotMember),
        other => panic!("wrong token must be rejected, got {other:?}"),
    }

    send(&mut peer, &ClientMessage::Key { down: true }).await;
    match recv(&mut owner).await {
        ServerMessage::Key { peer, down } => {
            assert_eq!(peer, "b8");
            assert!(down);
        }
        other => panic!("failed join dropped the peer from its channel: {other:?}"),
    }
}

#[tokio::test]
async fn store_never_exposes_invite_token_or_hash() {
    let store = MemoryStore::new();
    let (channel, token) = store
        .create("owner", "Secret-Eight", ChannelKind::Private)
        .await
        .expect("create");
    let token = token.expect("token");
    let hash = channel.invite_hash.expect("hash");

    assert_ne!(token.as_bytes(), hash.as_slice());
    let summary = store
        .list_visible_to("owner")
        .await
        .into_iter()
        .find(|c| c.id == channel.id)
        .expect("summary");
    let json = serde_json::to_string(&summary).expect("serialize");

    assert!(!json.contains(&token));
    assert!(!json.contains(&format!("{hash:?}")));
    assert!(!json.contains(&URL_SAFE_NO_PAD.encode(hash)));
    assert!(!json.contains(&STANDARD.encode(hash)));
    let hex: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    assert!(!json.contains(&hex));
}

async fn hello(ws: &mut Ws, peer: &str) {
    send(ws, &ClientMessage::Hello { peer: peer.into() }).await;
}

#[tokio::test]
async fn hello_enables_channel_management_without_joining() {
    let url = spawn_server().await;
    let (mut client, _) = connect_async(&url).await.expect("connect");
    hello(&mut client, "guest-1").await;

    let (channel, _) = create(&mut client, "Lobby", ChannelKind::Public).await;
    assert_eq!(channel.owner, "guest-1");

    let listed = list(&mut client).await;
    assert!(listed.iter().any(|entry| entry.id == channel.id));

    send(
        &mut client,
        &ClientMessage::ChannelDelete {
            channel: channel.id.clone(),
        },
    )
    .await;
    assert!(matches!(
        recv(&mut client).await,
        ServerMessage::ChannelDeleted { channel: deleted } if deleted == channel.id
    ));
}
