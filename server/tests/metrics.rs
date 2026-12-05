//! `/metrics` integration: Prometheus exposition, live peer gauge, no auth.

use std::time::Duration;

use axum::serve;
use futures_util::{SinkExt, StreamExt};
use ptt_server::auth::AuthConfig;
use ptt_server::protocol::{ClientMessage, ServerMessage};
use ptt_server::sfu::session;
use ptt_server::sfu::MediaConfig;
use ptt_server::{app, AppState};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const REQUIRED: [&str; 9] = [
    "ptt_channels_active",
    "ptt_peers_active",
    "ptt_sfu_participants",
    "ptt_rtp_packets_forwarded_total",
    "ptt_rtp_bytes_forwarded_total",
    "ptt_signal_latency_ms_bucket",
    "ptt_signal_latency_ms_sum",
    "ptt_signal_latency_ms_count",
    "ptt_signal_latency_ms_p95",
];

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

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = serve(listener, app(state)).await;
    });
    format!("http://{addr}")
}

async fn get(base: &str, path: &str) -> (u16, String, String) {
    let authority = base.trim_start_matches("http://");
    let mut stream = TcpStream::connect(authority).await.expect("connect");
    let request = format!("GET {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read response");
    let text = String::from_utf8(raw).expect("utf8 response");
    let (head, body) = text.split_once("\r\n\r\n").expect("http headers");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status code");
    let content_type = head
        .lines()
        .find_map(|line| line.strip_prefix("content-type:"))
        .unwrap_or_default()
        .trim()
        .to_owned();
    (status, content_type, body.to_owned())
}

fn metric_value(body: &str, name: &str) -> f64 {
    body.lines()
        .find(|line| line.starts_with(&format!("{name} ")))
        .and_then(|line| line.split_whitespace().last())
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or_else(|| panic!("missing metric {name}"))
}

async fn recv(ws: &mut Ws) -> ServerMessage {
    let frame = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for server message")
        .expect("stream ended")
        .expect("websocket error");
    let Message::Text(text) = frame else {
        panic!("expected text frame, got {frame:?}");
    };
    serde_json::from_str(&text).expect("valid server message")
}

async fn join(ws: &mut Ws, channel: &str, peer: &str) {
    let message = ClientMessage::Join {
        channel: channel.into(),
        peer: peer.into(),
        channel_token: None,
        invite_token: None,
    };
    let text = serde_json::to_string(&message).expect("serialize client message");
    ws.send(Message::Text(text.into())).await.expect("send");
}

async fn wait_for_joined(ws: &mut Ws) {
    for _ in 0..4 {
        if matches!(recv(ws).await, ServerMessage::Joined { .. }) {
            return;
        }
    }
    panic!("no joined message");
}

#[tokio::test]
async fn exposition_has_every_series_and_numeric_values() {
    let base = spawn_server().await;
    let (status, content_type, body) = get(&base, "/metrics").await;

    assert_eq!(status, 200);
    assert_eq!(content_type, "text/plain; version=0.0.4; charset=utf-8");
    for name in REQUIRED {
        assert!(body.contains(name), "missing {name}");
    }
    assert!(body.contains("ptt_signal_latency_ms_bucket{le=\"+Inf\"}"));
    assert!(body.contains("# HELP ") && body.contains("# TYPE "));

    for line in body.lines().filter(|line| !line.starts_with('#')) {
        let value = line.split_whitespace().last().expect("value");
        assert!(
            value.parse::<f64>().is_ok(),
            "non-numeric value in {line:?}"
        );
    }
}

#[tokio::test]
async fn peers_gauge_reflects_two_joined_sockets() {
    let base = spawn_server().await;
    let ws_base = base.replace("http://", "ws://");
    let (mut alice, _) = connect_async(format!("{ws_base}/ws"))
        .await
        .expect("connect alice");
    let (mut bob, _) = connect_async(format!("{ws_base}/ws"))
        .await
        .expect("connect bob");

    join(&mut alice, "ch-1", "alice").await;
    join(&mut bob, "ch-1", "bob").await;
    wait_for_joined(&mut alice).await;
    wait_for_joined(&mut bob).await;

    let (_, _, body) = get(&base, "/metrics").await;
    assert_eq!(metric_value(&body, "ptt_peers_active"), 2.0);
}
