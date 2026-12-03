//! WebSocket signaling handler: authenticate the upgrade, then relay typed
//! client messages through the shared registry and channel store.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::mpsc;

use crate::channels::{Channel, ChannelStore, MemoryStore};
use crate::protocol::{ChannelSummary, ClientMessage, ErrorCode, PeerId, ServerMessage};
use crate::registry::Membership;
use crate::AppState;

impl AppState {
    fn channels(&self) -> Arc<MemoryStore> {
        Arc::clone(&self.channels)
    }
}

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
        peer: None,
        membership: None,
    };

    while let Some(frame) = stream.next().await {
        match frame {
            Ok(Message::Text(text)) => {
                match serde_json::from_str::<ClientMessage>(&text) {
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
                }
            }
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

/// Per-socket state: the shared app state, this socket's outbound queue, the
/// peer id learned from `join`, and the single channel membership it holds.
struct Connection {
    state: AppState,
    tx: mpsc::UnboundedSender<ServerMessage>,
    peer: Option<PeerId>,
    membership: Option<Membership>,
}

impl Connection {
    fn error(&self, code: ErrorCode, message: impl Into<String>) {
        let _ = self.tx.send(ServerMessage::error(code, message));
    }

    fn membership_allowed(&self, membership: &Membership) -> bool {
        let store = self.state.channels();
        match store.get(&membership.channel) {
            Some(_) => store.is_member(&membership.peer, &membership.channel),
            None => !store.was_created(&membership.channel),
        }
    }

    async fn leave_peer(&self, membership: &Membership) {
        self.state
            .channels()
            .leave(&membership.peer, &membership.channel);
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

                self.peer = Some(peer.clone());

                let store = self.state.channels();
                if store.get(&channel).is_some() {
                    if let Err(err) = store.join(&peer, &channel, None) {
                        self.error(ErrorCode::from(&err), err.public_message());
                        return true;
                    }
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
                        self.state.channels().leave(&joined.peer, &joined.channel);
                        let _ = self
                            .tx
                            .send(ServerMessage::error(ErrorCode::PeerTaken, err.to_string()));
                        false
                    }
                }
            }
            ClientMessage::Signal { to, payload } => {
                let Some(joined) = self.membership.as_ref() else {
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                if !self.membership_allowed(joined) {
                    self.error(ErrorCode::NotMember, "not a member of this channel");
                    return true;
                }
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
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                if !self.membership_allowed(joined) {
                    self.error(ErrorCode::NotMember, "not a member of this channel");
                    return true;
                }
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
            ClientMessage::ChannelsList => {
                let Some(peer) = self.peer.clone() else {
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                let channels = self.state.channels().list_visible_to(&peer);
                let _ = self.tx.send(ServerMessage::Channels { channels });
                true
            }
            ClientMessage::ChannelCreate {
                name,
                kind,
                invite_token: _,
            } => {
                let Some(peer) = self.peer.clone() else {
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                let store = self.state.channels();
                match store.create(&peer, &name, kind) {
                    Ok((channel, invite_token)) => {
                        let _ = self.tx.send(ServerMessage::ChannelCreated {
                            channel: summary(&store, &channel),
                            invite_token,
                        });
                    }
                    Err(err) => self.error(ErrorCode::from(&err), err.public_message()),
                }
                true
            }
            ClientMessage::ChannelJoin {
                channel,
                invite_token,
            } => {
                let Some(peer) = self.peer.clone() else {
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                let store = self.state.channels();
                if let Err(err) = store.join(&peer, &channel, invite_token.as_deref()) {
                    self.error(ErrorCode::from(&err), err.public_message());
                    return true;
                }

                if let Some(previous) = self.membership.take() {
                    self.leave_peer(&previous).await;
                }
                let Some(created) = store.get(&channel) else {
                    self.error(ErrorCode::ChannelNotFound, "channel not found");
                    return true;
                };
                let summary = summary(&store, &created);
                let members = store.members(&channel);

                let joined = Membership {
                    channel: channel.clone(),
                    peer,
                };
                let outcome = {
                    let mut registry = self.state.registry.lock().await;
                    registry.join(&joined, self.tx.clone())
                };
                match outcome {
                    Ok(join) => {
                        join.broadcast.dispatch();
                        let _ = self.tx.send(ServerMessage::ChannelJoined {
                            channel: summary,
                            members,
                        });
                        self.membership = Some(joined);
                    }
                    Err(err) => {
                        store.leave(&joined.peer, &joined.channel);
                        self.error(ErrorCode::PeerTaken, err.to_string());
                    }
                }
                true
            }
            ClientMessage::ChannelLeave { channel } => {
                if self.membership.as_ref().map(|m| m.channel.as_str()) != Some(channel.as_str()) {
                    self.error(ErrorCode::NotMember, "not joined to this channel");
                    return true;
                }
                let Some(leaving) = self.membership.take() else {
                    self.error(ErrorCode::NotMember, "not joined to this channel");
                    return true;
                };
                self.leave_peer(&leaving).await;
                let _ = self.tx.send(ServerMessage::ChannelLeft { channel });
                true
            }
            ClientMessage::ChannelDelete { channel } => {
                let Some(peer) = self.peer.clone() else {
                    self.error(ErrorCode::NotJoined, "join a channel first");
                    return true;
                };
                match self.state.channels().delete(&peer, &channel) {
                    Ok(()) => {
                        let _ = self.tx.send(ServerMessage::ChannelDeleted { channel });
                    }
                    Err(err) => self.error(ErrorCode::from(&err), err.public_message()),
                }
                true
            }
            ClientMessage::MediaOffer { offer: _ } => {
                self.error(ErrorCode::MediaUnavailable, "media relay is not running");
                true
            }
            ClientMessage::MediaIce { candidate: _ } => {
                self.error(ErrorCode::MediaUnavailable, "media relay is not running");
                true
            }
        }
    }
}

fn summary(store: &MemoryStore, channel: &Channel) -> ChannelSummary {
    ChannelSummary {
        id: channel.id.clone(),
        name: channel.name.clone(),
        kind: channel.kind,
        owner: channel.owner.clone(),
        member_count: store.members(&channel.id).len(),
    }
}
