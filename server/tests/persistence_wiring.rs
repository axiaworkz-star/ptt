use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::serve;
use futures_util::{SinkExt, StreamExt};
use ptt_server::auth::AuthConfig;
use ptt_server::channels::{ChannelKind, SqliteStore};
use ptt_server::protocol::{ChannelSummary, ClientMessage, ErrorCode, ServerMessage};
use ptt_server::{app, AppState};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_server_with_store(store: Arc<SqliteStore>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let state = AppState::new(AuthConfig::default()).with_channels(store);
    tokio::spawn(async move {
        if let Err(err) = serve(listener, app(state)).await {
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

async fn hello(ws: &mut Ws, peer: &str) {
    send(ws, &ClientMessage::Hello { peer: peer.into() }).await;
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

fn temp_db_path() -> PathBuf {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).expect("entropy");
    let suffix: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    std::env::temp_dir().join(format!("ptt-persist-{}-{suffix}.db", std::process::id()))
}

fn cleanup_db(path: &Path) {
    let text = path.to_string_lossy();
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{text}-wal"));
    let _ = std::fs::remove_file(format!("{text}-shm"));
}

#[tokio::test]
async fn private_channel_and_invite_survive_store_reopen_through_ws() {
    let path = temp_db_path();
    let (channel_id, invite_token) = {
        let store = Arc::new(SqliteStore::open(&path).expect("open store"));
        let url = spawn_server_with_store(store).await;
        let (mut owner, _) = connect_async(&url).await.expect("connect owner");
        hello(&mut owner, "owner-1").await;
        let (channel, invite_token) =
            create(&mut owner, "Persisted Private", ChannelKind::Private).await;
        let invite_token = invite_token.expect("private invite token");
        owner.close(None).await.expect("close owner");
        (channel.id, invite_token)
    };

    {
        let store = Arc::new(SqliteStore::open(&path).expect("reopen store"));
        let url = spawn_server_with_store(store).await;

        let (mut owner, _) = connect_async(&url).await.expect("connect owner");
        hello(&mut owner, "owner-1").await;
        let owner_channels = list(&mut owner).await;
        assert!(owner_channels.iter().any(|channel| channel.id == channel_id));

        let (mut guest, _) = connect_async(&url).await.expect("connect guest");
        hello(&mut guest, "guest-1").await;

        send(
            &mut guest,
            &ClientMessage::ChannelJoin {
                channel: channel_id.clone(),
                invite_token: None,
            },
        )
        .await;
        match recv(&mut guest).await {
            ServerMessage::Error { code, .. } => assert_eq!(code, ErrorCode::NotMember),
            other => panic!("expected not-member error, got {other:?}"),
        }

        send(
            &mut guest,
            &ClientMessage::ChannelJoin {
                channel: channel_id.clone(),
                invite_token: Some(invite_token.clone()),
            },
        )
        .await;
        match recv(&mut guest).await {
            ServerMessage::ChannelJoined { channel, members } => {
                assert_eq!(channel.id, channel_id);
                assert!(members.contains(&"guest-1".to_owned()));
            }
            other => panic!("expected channel_joined, got {other:?}"),
        }
    }

    cleanup_db(&path);
}

#[tokio::test]
async fn sqlite_migration_is_idempotent_and_records_version() {
    let path = temp_db_path();
    {
        let _store = SqliteStore::open(&path).expect("open store");
    }
    {
        let _store = SqliteStore::open(&path).expect("reopen store");
    }

    let conn = rusqlite::Connection::open(&path).expect("open raw db");
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM schema_migrations WHERE version = 1", [], |row| row.get(0))
        .expect("count migration row");
    assert_eq!(count, 1);

    let index_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='memberships_peer_idx'",
            [],
            |row| row.get(0),
        )
        .expect("index exists");
    assert_eq!(index_exists, 1);

    let err = conn
        .execute(
            "INSERT INTO channels (id, name, name_key, kind, owner, invite_hash, created_at_ms)
             VALUES ('bad', 'Bad', 'bad', 'nope', 'owner', NULL, 0)",
            [],
        )
        .expect_err("kind check should fail");
    assert!(err.to_string().to_lowercase().contains("constraint"));

    cleanup_db(&path);
}
