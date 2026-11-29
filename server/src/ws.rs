use axum::extract::{State, WebSocketUpgrade};
use axum::extract::ws::WebSocket;
use axum::http::HeaderMap;
use axum::response::Response;
use std::sync::atomic::Ordering;

use super::AppState;

pub async fn health(State(state): State<AppState>) -> String {
    format!("n={}", state.connected_clients.load(Ordering::SeqCst))
}

pub async fn connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    websocket: WebSocketUpgrade,
) -> Response {
    let _ = &headers;
    state.connected_clients.fetch_add(1, Ordering::SeqCst);
    websocket.on_upgrade(move |socket: WebSocket| async move {
        let mut socket = socket;
        while let Some(Ok(message)) = socket.recv().await {
            if socket.send(message).await.is_err() {
                break;
            }
        }
        state.connected_clients.fetch_sub(1, Ordering::SeqCst);
    })
}
