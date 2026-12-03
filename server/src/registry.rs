//! In-memory channel/peer registry.
//!
//! The registry never awaits: it only snapshots outbound senders into a
//! [`Fanout`]. The caller dispatches that fanout *after* releasing the mutex,
//! so no lock is ever held across an `.await`.

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use thiserror::Error;
use tokio::sync::mpsc;

use crate::protocol::{Payload, ServerMessage};

pub type Sender = mpsc::UnboundedSender<ServerMessage>;
type PeerMap = HashMap<String, Sender>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Membership {
    pub channel: String,
    pub peer: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RegistryError {
    #[error("peer {peer} is already joined to channel {channel}")]
    PeerTaken { channel: String, peer: String },
}

/// A snapshot of recipients plus the one message they should all receive.
#[derive(Debug)]
pub struct Fanout {
    pub recipients: Vec<(String, Sender)>,
    pub message: ServerMessage,
}

impl Fanout {
    pub fn dispatch(self) {
        let Self {
            recipients,
            message,
        } = self;
        for (peer, tx) in recipients {
            if tx.send(message.clone()).is_err() {
                tracing::trace!(peer, "outbound queue closed; dropping message");
            }
        }
    }
}

#[derive(Debug)]
pub struct JoinOutcome {
    /// Existing peers, excluding the joiner.
    pub peers: Vec<String>,
    /// `peer_joined` announcement for everyone already in the channel.
    pub broadcast: Fanout,
}

#[derive(Debug, Default)]
pub struct Registry {
    channels: HashMap<String, PeerMap>,
}

impl Registry {
    pub fn join(
        &mut self,
        membership: &Membership,
        tx: Sender,
    ) -> Result<JoinOutcome, RegistryError> {
        let peers = self.channels.entry(membership.channel.clone()).or_default();
        let recipients = peers
            .iter()
            .map(|(peer, tx)| (peer.clone(), tx.clone()))
            .collect();
        let existing = peers.keys().cloned().collect();

        match peers.entry(membership.peer.clone()) {
            Entry::Occupied(_) => Err(RegistryError::PeerTaken {
                channel: membership.channel.clone(),
                peer: membership.peer.clone(),
            }),
            Entry::Vacant(slot) => {
                slot.insert(tx);
                Ok(JoinOutcome {
                    peers: existing,
                    broadcast: Fanout {
                        recipients,
                        message: ServerMessage::PeerJoined {
                            peer: membership.peer.clone(),
                        },
                    },
                })
            }
        }
    }

    /// Number of channels that currently hold at least one live peer.
    pub fn active_channels(&self) -> usize {
        self.channels
            .values()
            .filter(|peers| !peers.is_empty())
            .count()
    }

    /// Outbound queue for a live peer, regardless of channel. Used by the SFU
    /// event bridge to deliver answers and ICE without owning the socket.
    pub fn sender(&self, peer: &str) -> Option<Sender> {
        self.channels
            .values()
            .find_map(|peers| peers.get(peer).cloned())
    }

    pub fn leave(&mut self, membership: &Membership) -> Option<Fanout> {        let recipients = {
            let peers = self.channels.get_mut(&membership.channel)?;
            peers.remove(&membership.peer)?;
            peers
                .iter()
                .map(|(peer, tx)| (peer.clone(), tx.clone()))
                .collect()
        };

        if let Entry::Occupied(entry) = self.channels.entry(membership.channel.clone()) {
            if entry.get().is_empty() {
                entry.remove();
            }
        }

        Some(Fanout {
            recipients,
            message: ServerMessage::PeerLeft {
                peer: membership.peer.clone(),
            },
        })
    }

    /// `to = None` broadcasts to every other peer; `to = Some(id)` targets one.
    /// An unknown target is ignored (traced) rather than treated as an error.
    pub fn signal(
        &self,
        membership: &Membership,
        to: Option<&str>,
        payload: Payload,
    ) -> Option<Fanout> {
        let peers = self.channels.get(&membership.channel)?;
        let recipients = match to {
            Some(target) => match peers.get(target) {
                Some(tx) => vec![(target.to_owned(), tx.clone())],
                None => {
                    tracing::trace!(
                        channel = %membership.channel,
                        peer = target,
                        "signal target not found; dropping"
                    );
                    return None;
                }
            },
            None => peers
                .iter()
                .filter(|(peer, _)| peer.as_str() != membership.peer)
                .map(|(peer, tx)| (peer.clone(), tx.clone()))
                .collect(),
        };

        Some(Fanout {
            recipients,
            message: ServerMessage::Signal {
                from: membership.peer.clone(),
                payload,
            },
        })
    }

    pub fn key(&self, membership: &Membership, down: bool) -> Option<Fanout> {
        let peers = self.channels.get(&membership.channel)?;
        let recipients = peers
            .iter()
            .filter(|(peer, _)| peer.as_str() != membership.peer)
            .map(|(peer, tx)| (peer.clone(), tx.clone()))
            .collect();

        Some(Fanout {
            recipients,
            message: ServerMessage::Key {
                peer: membership.peer.clone(),
                down,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn membership(peer: &str) -> Membership {
        Membership {
            channel: "ch-1".into(),
            peer: peer.into(),
        }
    }

    fn payload() -> Payload {
        json!({"type": "offer", "sdp": "v=0"})
            .as_object()
            .cloned()
            .expect("object payload")
    }

    /// Deliver a fanout into the test receivers so assertions can see who got what.
    fn drain(
        fanout: Fanout,
        receivers: &mut HashMap<String, mpsc::UnboundedReceiver<ServerMessage>>,
    ) -> Vec<(String, ServerMessage)> {
        let Fanout {
            recipients,
            message,
        } = fanout;
        recipients
            .into_iter()
            .map(|(peer, tx)| {
                tx.send(message.clone()).expect("send");
                let msg = receivers
                    .get_mut(&peer)
                    .expect("receiver")
                    .try_recv()
                    .expect("message");
                (peer, msg)
            })
            .collect()
    }

    #[test]
    fn join_returns_existing_peers_and_announces_to_them() {
        let mut registry = Registry::default();
        let (tx_a, rx_a) = mpsc::unbounded_channel();
        let (tx_b, rx_b) = mpsc::unbounded_channel();
        let mut receivers = HashMap::from([("a".to_owned(), rx_a), ("b".to_owned(), rx_b)]);

        let first = registry.join(&membership("a"), tx_a).expect("join a");
        assert!(first.peers.is_empty());
        assert!(first.broadcast.recipients.is_empty());

        let second = registry.join(&membership("b"), tx_b).expect("join b");
        assert_eq!(second.peers, vec!["a"]);
        let delivered = drain(second.broadcast, &mut receivers);
        assert_eq!(
            delivered,
            vec![(
                "a".to_owned(),
                ServerMessage::PeerJoined { peer: "b".into() }
            )]
        );
    }

    #[test]
    fn duplicate_peer_is_rejected() {
        let mut registry = Registry::default();
        let (tx_a, _rx_a) = mpsc::unbounded_channel();
        let (tx_dup, _rx_dup) = mpsc::unbounded_channel();
        registry.join(&membership("a"), tx_a).expect("join a");

        assert!(matches!(
            registry.join(&membership("a"), tx_dup),
            Err(RegistryError::PeerTaken { .. })
        ));
    }

    #[test]
    fn leave_removes_peer_and_notifies_remaining() {
        let mut registry = Registry::default();
        let (tx_a, _rx_a) = mpsc::unbounded_channel();
        let (tx_b, rx_b) = mpsc::unbounded_channel();
        let mut receivers = HashMap::from([("b".to_owned(), rx_b)]);
        registry.join(&membership("a"), tx_a).expect("join a");
        registry.join(&membership("b"), tx_b).expect("join b");

        let fanout = registry.leave(&membership("a")).expect("leave a");
        let delivered = drain(fanout, &mut receivers);
        assert_eq!(
            delivered,
            vec![("b".to_owned(), ServerMessage::PeerLeft { peer: "a".into() })]
        );
        assert!(registry.leave(&membership("a")).is_none());
    }

    #[test]
    fn broadcast_excludes_sender() {
        let mut registry = Registry::default();
        let (tx_a, _rx_a) = mpsc::unbounded_channel();
        let (tx_b, rx_b) = mpsc::unbounded_channel();
        let (tx_c, rx_c) = mpsc::unbounded_channel();
        let mut receivers = HashMap::from([("b".to_owned(), rx_b), ("c".to_owned(), rx_c)]);
        registry.join(&membership("a"), tx_a).expect("join a");
        registry.join(&membership("b"), tx_b).expect("join b");
        registry.join(&membership("c"), tx_c).expect("join c");

        let fanout = registry
            .signal(&membership("a"), None, payload())
            .expect("broadcast");
        let mut delivered = drain(fanout, &mut receivers);
        delivered.sort_by(|left, right| left.0.cmp(&right.0));

        let peers: Vec<&str> = delivered.iter().map(|(peer, _)| peer.as_str()).collect();
        assert_eq!(peers, vec!["b", "c"]);
        assert!(delivered.iter().all(|(_, msg)| matches!(
            msg,
            ServerMessage::Signal { from, .. } if from == "a"
        )));
    }

    #[test]
    fn targeted_signal_reaches_only_target() {
        let mut registry = Registry::default();
        let (tx_a, _rx_a) = mpsc::unbounded_channel();
        let (tx_b, rx_b) = mpsc::unbounded_channel();
        let (tx_c, rx_c) = mpsc::unbounded_channel();
        let mut receivers = HashMap::from([("b".to_owned(), rx_b), ("c".to_owned(), rx_c)]);
        registry.join(&membership("a"), tx_a).expect("join a");
        registry.join(&membership("b"), tx_b).expect("join b");
        registry.join(&membership("c"), tx_c).expect("join c");

        let fanout = registry
            .signal(&membership("a"), Some("b"), payload())
            .expect("targeted signal");
        let delivered = drain(fanout, &mut receivers);
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].0, "b");
        assert!(receivers
            .get_mut("c")
            .expect("receiver")
            .try_recv()
            .is_err());
        assert!(registry
            .signal(&membership("a"), Some("nobody"), payload())
            .is_none());
    }
}
