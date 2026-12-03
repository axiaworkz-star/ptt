//! Bridge between WebSocket connections and the single-owner SFU actor.
//!
//! Handlers never touch an `Rtc`: they push commands into the actor's channel.
//! Actor events come back on a separate channel and are routed to the owning
//! peer's socket through the shared registry.

use std::sync::Arc;
use std::time::Duration;

use str0m::change::SdpOffer;
use str0m::Candidate;
use tokio::sync::{mpsc, oneshot, Mutex};

use crate::metrics::Metrics;
use crate::protocol::ServerMessage;
use crate::registry::Registry;
use crate::sfu::{spawn, MediaConfig, SfuCommand, SfuError, SfuEvent};

const COMMAND_BUFFER: usize = 256;

#[derive(Debug, Clone)]
pub struct SfuHandle {
    commands: mpsc::Sender<SfuCommand>,
    metrics: Arc<Metrics>,
}

impl SfuHandle {
    pub fn metrics(&self) -> Arc<Metrics> {
        Arc::clone(&self.metrics)
    }

    pub fn add_participant(&self, peer: &str, channel: &str) -> bool {
        self.send(SfuCommand::AddParticipant {
            peer: peer.to_owned(),
            channel: channel.to_owned(),
        })
    }

    pub fn offer(&self, peer: &str, offer: SdpOffer) -> bool {
        self.send(SfuCommand::Offer {
            peer: peer.to_owned(),
            offer,
        })
    }

    pub fn ice(&self, peer: &str, candidate: Candidate) -> bool {
        self.send(SfuCommand::Ice {
            peer: peer.to_owned(),
            candidate,
        })
    }

    pub async fn key_down(&self, peer: &str) -> bool {
        let (reply, verdict) = oneshot::channel();
        let queued = self
            .commands
            .try_send(SfuCommand::KeyDown {
                peer: peer.to_owned(),
                reply: Some(reply),
            })
            .is_ok();
        if !queued {
            return false;
        }
        matches!(
            tokio::time::timeout(Duration::from_secs(1), verdict).await,
            Ok(Ok(true))
        )
    }

    pub fn key_up(&self, peer: &str) -> bool {
        self.send(SfuCommand::KeyUp {
            peer: peer.to_owned(),
        })
    }

    pub fn remove(&self, peer: &str) -> bool {
        self.send(SfuCommand::Remove {
            peer: peer.to_owned(),
        })
    }

    fn send(&self, command: SfuCommand) -> bool {
        self.commands.try_send(command).is_ok()
    }
}

/// Bind the media socket and start both the actor and its event router.
pub async fn start(
    config: MediaConfig,
    registry: Arc<Mutex<Registry>>,
) -> Result<SfuHandle, SfuError> {
    let (commands, command_rx) = mpsc::channel(COMMAND_BUFFER);
    let (event_tx, mut event_rx) = mpsc::channel(COMMAND_BUFFER);
    let metrics = Arc::new(Metrics::default());

    spawn(config, command_rx, event_tx, Arc::clone(&metrics)).await?;

    tokio::spawn(async move {
        while let Some(event) = event_rx.recv().await {
            deliver(&registry, event).await;
        }
    });

    Ok(SfuHandle { commands, metrics })
}

async fn deliver(registry: &Arc<Mutex<Registry>>, event: SfuEvent) {
    match event {
        SfuEvent::Answer { peer, answer } => {
            forward(
                registry,
                &peer,
                ServerMessage::MediaAnswer {
                    answer: answer.to_sdp_string(),
                },
            )
            .await;
        }
        SfuEvent::Ice { peer, candidate } => {
            forward(
                registry,
                &peer,
                ServerMessage::MediaIce {
                    candidate: candidate.to_sdp_string(),
                },
            )
            .await;
        }
        SfuEvent::Error {
            peer: Some(peer),
            code,
            message,
        } => forward(registry, &peer, ServerMessage::error(code, message)).await,
        SfuEvent::Error {
            peer: None,
            code,
            message,
        } => tracing::warn!(?code, %message, "sfu error without peer"),
        SfuEvent::Metrics(metrics) => tracing::trace!(?metrics, "sfu metrics"),
    }
}

async fn forward(registry: &Arc<Mutex<Registry>>, peer: &str, message: ServerMessage) {
    let sender = registry.lock().await.sender(peer);
    if let Some(sender) = sender {
        let _ = sender.send(message);
    }
}
