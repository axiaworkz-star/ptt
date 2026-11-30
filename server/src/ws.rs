//! WebSocket signaling handler: authenticate the upgrade, then relay typed
//! client messages through the shared registry.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use tokio::sync::mpsc;

use crate::protocol::{ClientMessage, ErrorCode, ServerMessage};
use crate::registry::Membership;
use crate::AppState;

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    token: Option<String>,
}

pub async fn health(State(state): State<AppState>) -> String {
    format!("n={}", state.connected.load(Ordering::SeqCst))
}

pub async fn connect(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    websocket: WebSocketUpgrade,
) -> Response {
    if let Err(err) = state.auth.verify_signal_token(query.token.as_deref()) {
        tracing::warn!(%err, "rejecting websocket upgrade");
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }

    state.connected.fetch_add(1, Ordering::SeqCst);
    websocket.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerMessage>();

    let writer = tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            let text = match serde_json::to_string(&message) {
                Ok(text) => text,
                Err(err) => {
                    tracing::error!(%err, "failed to serialize server message");
                    continue;
                }
            };
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    let mut connection = Connection {
        state,
        tx,
        membership: None,
    };

    while let Some(frame) = stream.next().await {
        match frame {
            Ok(Message::Text(text)) => match serde_json::from_str::<ClientMessage>(&text) {
                Ok(message) => {
                    if !connection.handle(message).await {
                        break;
                    }
                }
                Err(err) => {
                    tracing::warn!(%err, "bad client message");
                    let _ = connection.tx.send(ServerMessage::error(
                        ErrorCode::BadMessage,
                        "invalid message",
                    ));
                }
            },
            Ok(Message::Close(_)) => break,
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Binary(_)) => {}
            Err(err) => {
                tracing::debug!(%err, "websocket read error");
                break;
            }
        }
    }

    if let Some(leaving) = connection.membership.take() {
        connection.leave_peer(&leaving).await;
    }

    let Connection { state, tx, .. } = connection;
    drop(tx);
    let _ = writer.await;
    state.connected.fetch_sub(1, Ordering::SeqCst);
}

/// Per-socket state: the shared app state, this socket's outbound queue, and
/// the single channel membership this connection currently holds.
struct Connection {
    state: AppState,
    tx: mpsc::UnboundedSender<ServerMessage>,
    membership: Option<Membership>,
}

impl Connection {
    async fn leave_peer(&self, membership: &Membership) {
        let fanout = self.state.registry.lock().await.leave(membership);
        if let Some(fanout) = fanout {
            fanout.dispatch();
        }
    }

    /// Returns `false` when the connection must be closed after an auth/protocol
    /// rejection.
    async fn handle(&mut self, message: ClientMessage) -> bool {
        match message {
            ClientMessage::Join {
                channel,
                peer,
                channel_token,
            } => {
                if let Err(err) = self
                    .state
                    .auth
                    .verify_channel_token(&channel, channel_token.as_deref())
                {
                    let _ = self.tx.send(ServerMessage::error(
                        ErrorCode::ChannelTokenInvalid,
                        err.to_string(),
                    ));
                    return false;
                }

                if let Some(previous) = self.membership.take() {
                    self.leave_peer(&previous).await;
                }

                let joined = Membership { channel, peer };
                let outcome = {
                    let mut registry = self.state.registry.lock().await;
                    registry.join(&joined, self.tx.clone())
                };

                match outcome {
                    Ok(join) => {
                        join.broadcast.dispatch();
                        let _ = self.tx.send(ServerMessage::Joined {
                            channel: joined.channel.clone(),
                            peer: joined.peer.clone(),
                            peers: join.peers,
                        });
                        self.membership = Some(joined);
                        true
                    }
                    Err(err) => {
                        let _ = self
                            .tx
                            .send(ServerMessage::error(ErrorCode::PeerTaken, err.to_string()));
                        false
                    }
                }
            }
            ClientMessage::Signal { to, payload } => {
                let Some(joined) = self.membership.as_ref() else {
                    let _ = self.tx.send(ServerMessage::error(
                        ErrorCode::NotJoined,
                        "join a channel first",
                    ));
                    return true;
                };
                let fanout = {
                    let registry = self.state.registry.lock().await;
                    registry.signal(joined, to.as_deref(), payload)
                };
                if let Some(fanout) = fanout {
                    fanout.dispatch();
                }
                true
            }
            ClientMessage::Key { down } => {
                let Some(joined) = self.membership.as_ref() else {
                    let _ = self.tx.send(ServerMessage::error(
                        ErrorCode::NotJoined,
                        "join a channel first",
                    ));
                    return true;
                };
                let fanout = {
                    let registry = self.state.registry.lock().await;
                    registry.key(joined, down)
                };
                if let Some(fanout) = fanout {
                    fanout.dispatch();
                }
                true
            }
            ClientMessage::Leave => {
                if let Some(leaving) = self.membership.take() {
                    self.leave_peer(&leaving).await;
                }
                true
            }
        }
    }
}
