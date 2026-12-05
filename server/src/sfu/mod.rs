//! Server-side SFU (str0m): RTP relay with server-authoritative PTT gating.
//!
//! One tokio task owns the single media UDP socket and every `Rtc`. Signaling
//! handlers reach it only through an mpsc command channel; no `Rtc` is shared
//! across tasks.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::change::{SdpAnswer, SdpOffer};
use str0m::error::IceError;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Rtc, RtcConfig, RtcError};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::metrics::Metrics;
use crate::protocol::ErrorCode;

pub mod participant;
pub mod router;
pub mod sdp;
pub mod session;

pub use router::{Router, RouterMetrics};

/// SFU-side `Rtc` configuration. ICE-lite and RTP mode are the server defaults.
#[derive(Debug, Clone, Copy)]
pub struct SfuConfig {
    pub ice_lite: bool,
    pub rtp_mode: bool,
}

impl Default for SfuConfig {
    fn default() -> Self {
        Self {
            ice_lite: true,
            rtp_mode: true,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SfuError {
    #[error("invalid local ICE candidate: {0}")]
    Candidate(#[from] IceError),
    #[error("SDP negotiation failed: {0}")]
    Rtc(#[from] RtcError),
    #[error("invalid configuration for {0}")]
    Config(&'static str),
    #[error("media socket error: {0}")]
    Io(#[from] std::io::Error),
}

/// Runtime media settings read from the environment by the binary.
#[derive(Debug, Clone)]
pub struct MediaConfig {
    pub sfu: SfuConfig,
    pub media_addr: SocketAddr,
    /// NAT host candidate override (`PTT_MEDIA_PUBLIC_IP`).
    pub public_ip: Option<IpAddr>,
    pub debug: bool,
}

impl Default for MediaConfig {
    fn default() -> Self {
        Self {
            sfu: SfuConfig::default(),
            media_addr: SocketAddr::from((Ipv4Addr::UNSPECIFIED, 8444)),
            public_ip: None,
            debug: false,
        }
    }
}

impl MediaConfig {
    pub fn from_env() -> Result<Self, SfuError> {
        let mut config = Self::default();
        if let Ok(value) = std::env::var("PTT_MEDIA_ADDR") {
            config.media_addr = value
                .parse()
                .map_err(|_| SfuError::Config("PTT_MEDIA_ADDR"))?;
        }
        if let Ok(value) = std::env::var("PTT_MEDIA_PUBLIC_IP") {
            config.public_ip = Some(
                value
                    .parse()
                    .map_err(|_| SfuError::Config("PTT_MEDIA_PUBLIC_IP"))?,
            );
        }
        if let Ok(value) = std::env::var("PTT_SFU_DEBUG") {
            config.debug = matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes");
        }
        Ok(config)
    }

    /// Address advertised as the ICE host candidate. The bound socket stays on
    /// `media_addr`; only the signaling-facing candidate is overridden.
    pub fn advertised_addr(&self) -> SocketAddr {
        match self.public_ip {
            Some(ip) => SocketAddr::new(ip, self.media_addr.port()),
            None => self.media_addr,
        }
    }
}

#[derive(Debug)]
pub enum SfuCommand {
    AddParticipant { peer: String, channel: String },
    Offer { peer: String, offer: SdpOffer },
    Ice { peer: String, candidate: Candidate },
    KeyDown { peer: String, reply: Option<oneshot::Sender<bool>> },
    KeyUp { peer: String },
    Remove { peer: String },
    Shutdown,
}

#[derive(Debug)]
pub enum SfuEvent {
    Answer {
        peer: String,
        answer: SdpAnswer,
    },
    Ice {
        peer: String,
        candidate: Candidate,
    },
    Error {
        peer: Option<String>,
        code: ErrorCode,
        message: String,
    },
    Metrics(SfuMetrics),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SfuMetrics {
    pub participants: usize,
    pub channels: usize,
    pub forwarded_packets: u64,
    pub gated_packets: u64,
    pub dropped_unknown_datagrams: u64,
}

/// Build an `Rtc` for one participant on the shared media socket.
pub fn new_participant(
    config: SfuConfig,
    local_addr: SocketAddr,
    start: Instant,
) -> Result<Rtc, SfuError> {
    let mut rtc = RtcConfig::new()
        .set_ice_lite(config.ice_lite)
        .set_rtp_mode(config.rtp_mode)
        .build(start);

    let candidate = Candidate::host(local_addr, Protocol::Udp)?;
    rtc.add_local_candidate(candidate);

    Ok(rtc)
}

/// Accept a browser offer and return the answer to send over `/ws`.
pub fn accept_offer(rtc: &mut Rtc, offer: SdpOffer) -> Result<SdpAnswer, SfuError> {
    Ok(rtc.sdp_api().accept_offer(offer)?)
}

/// Bind the shared media socket and spawn the single-owner actor task.
///
/// The bound address replaces `config.media_addr` so an ephemeral port (`:0`)
/// advertises the real one in SDP answers.
pub async fn spawn(
    mut config: MediaConfig,
    commands: mpsc::Receiver<SfuCommand>,
    events: mpsc::Sender<SfuEvent>,
    metrics: Arc<Metrics>,
) -> Result<JoinHandle<Result<(), SfuError>>, SfuError> {
    let socket = UdpSocket::bind(config.media_addr).await?;
    config.media_addr = socket.local_addr()?;
    metrics.set_sfu_alive(true);
    let actor_metrics = Arc::clone(&metrics);
    Ok(tokio::spawn(async move {
        let result = SfuActor {
            config,
            socket,
            router: Router::default(),
            commands,
            events,
            metrics: actor_metrics,
        }
        .run()
        .await;
        if let Err(err) = &result {
            tracing::error!(error = %err, "sfu actor exited");
        }
        metrics.set_sfu_alive(false);
        result
    }))
}

pub struct SfuActor {
    config: MediaConfig,
    socket: UdpSocket,
    router: Router,
    commands: mpsc::Receiver<SfuCommand>,
    events: mpsc::Sender<SfuEvent>,
    metrics: Arc<Metrics>,
}

impl SfuActor {
    pub async fn run(mut self) -> Result<(), SfuError> {
        let mut buf = vec![0_u8; 2000];
        let mut metrics_tick = tokio::time::interval(Duration::from_secs(5));
        metrics_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            let batch = self.router.poll_outputs();
            let local_addr = self.socket.local_addr()?;
            let advertised_addr = self.config.advertised_addr();

            for transmit in batch.transmits {
                // One socket: str0m's source is informational. Normalize an
                // unspecified source to the bound address before sending.
                let source = if transmit.source.ip().is_unspecified() {
                    local_addr
                } else {
                    transmit.source
                };
                if self.config.debug {
                    tracing::debug!(
                        %source,
                        destination = %transmit.destination,
                        len = transmit.contents.len(),
                        "sfu transmit"
                    );
                }
                if let Err(err) = self
                    .socket
                    .send_to(&transmit.contents, transmit.destination)
                    .await
                {
                    self.metrics.record_sfu_io_error();
                    if self.config.debug {
                        tracing::debug!(
                            destination = %transmit.destination,
                            %err,
                            "sfu send failed"
                        );
                    }
                }
            }

            for (peer, message) in batch.errors {
                self.emit_error(Some(peer), message);
            }
            for (peer, event) in batch.events {
                self.handle_event(&peer, event);
            }

            let deadline = batch
                .deadline
                .unwrap_or_else(|| Instant::now() + Duration::from_secs(1))
                .max(Instant::now());

            tokio::select! {
                command = self.commands.recv() => {
                    match command {
                        Some(SfuCommand::Shutdown) | None => break,
                        Some(command) => self.handle_command(command),
                    }
                }
                received = self.socket.recv_from(&mut buf) => {
                    let (len, source) = match received {
                        Ok(received) => received,
                        Err(err) => {
                            self.metrics.record_sfu_io_error();
                            tracing::warn!(%err, "sfu receive failed; continuing");
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            continue;
                        }
                    };
                    let receive = match Receive::new(Protocol::Udp, source, advertised_addr, &buf[..len]) {
                        Ok(receive) => receive,
                        Err(_) => {
                            self.router.note_unknown_datagram();
                            continue;
                        }
                    };
                    let input = Input::Receive(Instant::now(), receive);
                    match self.router.demux(&input) {
                        Some(peer) => {
                            if let Err(err) = self.router.handle_input(&peer, input) {
                                self.emit_error(Some(peer), err.to_string());
                            }
                        }
                        None => {
                            self.router.note_unknown_datagram();
                            if self.config.debug {
                                tracing::debug!(%source, "dropped unclaimed datagram");
                            }
                        }
                    }
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                    self.router.handle_timeout(Instant::now());
                }
                _ = metrics_tick.tick() => {
                    self.emit_metrics();
                }
            }
        }
        Ok(())
    }

    fn handle_command(&mut self, command: SfuCommand) {
        match command {
            SfuCommand::AddParticipant { peer, channel } => {
                if self.router.has_participant(&peer, &channel) {
                    return;
                }
                self.router.remove(&peer);
                let now = Instant::now();
                match new_participant(self.config.sfu, self.config.advertised_addr(), now) {
                    Ok(rtc) => {
                        self.router.add_participant(peer, channel, rtc);
                        self.metrics
                            .set_sfu_participants(self.router.metrics().participants);
                    }
                    Err(err) => self.emit_error(Some(peer), err.to_string()),
                }
            }
            SfuCommand::Offer { peer, offer } => match self.router.accept_offer(&peer, offer) {
                Ok(answer) => self.emit(SfuEvent::Answer { peer, answer }),
                Err(err) => self.emit_error(Some(peer), err.to_string()),
            },
            SfuCommand::Ice { peer, candidate } => {
                if let Err(err) = self.router.add_remote_candidate(&peer, candidate) {
                    self.emit_error(Some(peer), err.to_string());
                }
            }
            SfuCommand::KeyDown { peer, reply } => {
                // A peer without a media session cannot hold the floor; letting
                // it through keeps signaling-only clients working.
                let accepted = !self.router.has_peer(&peer) || self.router.key_down(&peer);
                if let Some(reply) = reply {
                    let _ = reply.send(accepted);
                }
            }
            SfuCommand::KeyUp { peer } => self.router.key_up(&peer),
            SfuCommand::Remove { peer } => {
                let notify = self.router.remove(&peer);
                self.metrics
                    .set_sfu_participants(self.router.metrics().participants);
                if self.config.debug {
                    tracing::debug!(peer, ?notify, "participant removed");
                }
            }
            SfuCommand::Shutdown => {}
        }
    }

    fn handle_event(&mut self, peer: &str, event: Event) {
        match event {
            Event::RtpPacket(packet) => {
                let bytes = packet.payload.len() as u64;
                let delivered = self.router.forward_rtp(peer, &packet, packet.timestamp);
                if delivered > 0 {
                    self.metrics
                        .record_forwarded(delivered as u64, delivered as u64 * bytes);
                }
            }
            Event::MediaData(data) => {
                let bytes = data.data.len() as u64;
                let delivered = self
                    .router
                    .forward_media(peer, data.pt, data.data, data.network_time);
                if delivered > 0 {
                    self.metrics
                        .record_forwarded(delivered as u64, delivered as u64 * bytes);
                }
            }
            _ => {}
        }
    }

    fn emit(&self, event: SfuEvent) {
        if self.events.try_send(event).is_err() && self.config.debug {
            tracing::debug!("sfu event receiver dropped or full");
        }
    }

    fn emit_error(&self, peer: Option<String>, message: String) {
        self.emit(SfuEvent::Error {
            peer,
            code: ErrorCode::MediaUnavailable,
            message,
        });
    }

    fn emit_metrics(&self) {
        let metrics = self.router.metrics();
        self.emit(SfuEvent::Metrics(SfuMetrics {
            participants: metrics.participants,
            channels: metrics.channels,
            forwarded_packets: metrics.forwarded_packets,
            gated_packets: metrics.gated_packets,
            dropped_unknown_datagrams: metrics.dropped_unknown_datagrams,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use str0m::media::{Direction, MediaKind};
    use str0m::Input;

    fn local_addr() -> SocketAddr {
        SocketAddr::from((Ipv4Addr::LOCALHOST, 8444))
    }

    #[test]
    fn rtp_mode_rejects_foreign_datagram() {
        let start = Instant::now();
        let rtc =
            new_participant(SfuConfig::default(), local_addr(), start).expect("participant builds");

        let foreign = SocketAddr::from((Ipv4Addr::new(203, 0, 113, 7), 5000));
        let buf = [0x80, 0x65, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let receive =
            Receive::new(Protocol::Udp, foreign, local_addr(), &buf).expect("RTP datagram parses");
        let input = Input::Receive(start, receive);

        assert!(!rtc.accepts(&input));
    }

    #[test]
    fn timeout_input_is_always_accepted() {
        let start = Instant::now();
        let rtc =
            new_participant(SfuConfig::default(), local_addr(), start).expect("participant builds");

        assert!(rtc.accepts(&Input::Timeout(start)));
    }

    #[test]
    fn accept_offer_returns_answer() {
        let start = Instant::now();
        let mut offerer = Rtc::new(start);
        let mut api = offerer.sdp_api();
        api.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
        let (offer, _pending) = api.apply().expect("offerer produces an offer");

        let mut rtc =
            new_participant(SfuConfig::default(), local_addr(), start).expect("participant builds");
        let answer = accept_offer(&mut rtc, offer).expect("offer accepted");

        assert!(!answer.to_sdp_string().is_empty());
    }

    #[test]
    fn media_config_advertises_public_ip_override() {
        let config = MediaConfig {
            public_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 7))),
            ..MediaConfig::default()
        };
        assert_eq!(config.advertised_addr().port(), 8444);
        assert_eq!(
            config.advertised_addr().ip(),
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 7))
        );
    }
}
