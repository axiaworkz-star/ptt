//! Pure SFU router: participant/channel bookkeeping, datagram demux and RTP
//! forwarding. No I/O and no tokio — every method is synchronous and operates
//! only on in-memory state owned by this struct.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Instant;

use str0m::change::{SdpAnswer, SdpOffer};
use str0m::media::{Mid, Pt};
use str0m::net::Transmit;
use str0m::rtp::{RtpPacket, Ssrc};
use str0m::{Candidate, Event, Input, Output, Rtc, RtcError};

use super::participant::Participant;
use super::sdp::{advertised_audio_ssrc, egress_audio_mid};

#[derive(Debug, thiserror::Error)]
pub enum RouterError {
    #[error("unknown peer: {0}")]
    UnknownPeer(String),
    #[error("RTC error: {0}")]
    Rtc(#[from] RtcError),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RouterMetrics {
    pub participants: usize,
    pub channels: usize,
    pub forwarded_packets: u64,
    pub gated_packets: u64,
    pub dropped_unknown_datagrams: u64,
}

/// Outputs collected from every `Rtc` in one drain pass. The actor sends the
/// transmits and interprets the events; the router never touches a socket.
#[derive(Debug, Default)]
pub struct PollBatch {
    pub transmits: Vec<Transmit>,
    pub events: Vec<(String, Event)>,
    pub errors: Vec<(String, String)>,
    pub deadline: Option<Instant>,
}

pub struct Router {
    participants: HashMap<String, Participant>,
    channels: HashMap<String, BTreeSet<String>>,
    active_speaker: HashMap<String, String>,
    used_ssrcs: BTreeSet<Ssrc>,
    next_ssrc: u32,
    forwarded_packets: u64,
    gated_packets: u64,
    dropped_unknown_datagrams: u64,
}

impl Default for Router {
    fn default() -> Self {
        Self {
            participants: HashMap::new(),
            channels: HashMap::new(),
            active_speaker: HashMap::new(),
            used_ssrcs: BTreeSet::new(),
            next_ssrc: Router::SSRC_START,
            forwarded_packets: 0,
            gated_packets: 0,
            dropped_unknown_datagrams: 0,
        }
    }
}

impl Router {
    /// First allocated SSRC is well above typical browser-chosen values.
    const SSRC_START: u32 = 0x5000_0000;

    pub fn add_participant(&mut self, peer: String, channel: String, rtc: Rtc) -> Ssrc {
        let ssrc = self.allocate_ssrc();
        self.used_ssrcs.insert(ssrc);
        self.participants.insert(
            peer.clone(),
            Participant::new(peer.clone(), channel.clone(), rtc, ssrc),
        );
        self.channels.entry(channel).or_default().insert(peer);
        ssrc
    }

    /// Drop the participant and all of its state. Returns the remaining peers
    /// in the channel so the signaling layer can notify them.
    pub fn remove(&mut self, peer: &str) -> Vec<String> {
        let Some(participant) = self.participants.remove(peer) else {
            return Vec::new();
        };
        let channel = participant.channel.clone();

        let remaining = match self.channels.get_mut(&channel) {
            Some(peers) => {
                peers.remove(peer);
                let remaining = peers.iter().cloned().collect();
                if peers.is_empty() {
                    self.channels.remove(&channel);
                }
                remaining
            }
            None => Vec::new(),
        };

        if self.active_speaker.get(&channel).map(String::as_str) == Some(peer) {
            self.active_speaker.remove(&channel);
        }
        self.used_ssrcs.remove(&participant.ssrc);
        remaining
    }

    /// Grant the floor to `peer`. No preemption: a second press while another
    /// peer holds the floor is rejected (the actor maps `false` to
    /// `ErrorCode::MediaUnavailable`).
    pub fn key_down(&mut self, peer: &str) -> bool {
        let Some(participant) = self.participants.get(peer) else {
            return false;
        };
        let channel = participant.channel.clone();
        if let Some(current) = self.active_speaker.get(&channel) {
            if current != peer {
                return false;
            }
        }
        self.active_speaker.insert(channel, peer.to_owned());
        true
    }

    pub fn key_up(&mut self, peer: &str) {
        let Some(participant) = self.participants.get(peer) else {
            return;
        };
        let channel = &participant.channel;
        if self.active_speaker.get(channel).map(String::as_str) == Some(peer) {
            self.active_speaker.remove(channel);
        }
    }

    /// Find the single participant whose ICE/DTLS state claims this datagram.
    /// More than one claimant is treated as ambiguous and dropped.
    pub fn demux(&self, input: &Input) -> Option<String> {
        let mut claimant = None;
        for (peer, participant) in &self.participants {
            if participant.rtc.accepts(input) {
                if claimant.is_some() {
                    return None;
                }
                claimant = Some(peer.clone());
            }
        }
        claimant
    }

    pub fn handle_input(&mut self, peer: &str, input: Input) -> Result<(), RouterError> {
        let participant = self
            .participants
            .get_mut(peer)
            .ok_or_else(|| RouterError::UnknownPeer(peer.to_owned()))?;
        participant.rtc.handle_input(input)?;
        Ok(())
    }

    pub fn handle_timeout(&mut self, now: Instant) {
        for participant in self.participants.values_mut() {
            if participant.rtc.is_alive() {
                let _ = participant.rtc.handle_input(Input::Timeout(now));
            }
        }
    }

    /// Drain every `Rtc` until its next timeout. Collected transmits/events are
    /// applied by the actor after this borrow ends.
    pub fn poll_outputs(&mut self) -> PollBatch {
        let mut batch = PollBatch::default();
        for (peer, participant) in &mut self.participants {
            if !participant.rtc.is_alive() {
                continue;
            }
            loop {
                match participant.rtc.poll_output() {
                    Ok(Output::Transmit(transmit)) => batch.transmits.push(transmit),
                    Ok(Output::Event(event)) => batch.events.push((peer.clone(), event)),
                    Ok(Output::Timeout(deadline)) => {
                        batch.deadline = Some(match batch.deadline {
                            Some(earliest) => earliest.min(deadline),
                            None => deadline,
                        });
                        break;
                    }
                    Err(err) => {
                        batch.errors.push((peer.clone(), err.to_string()));
                        break;
                    }
                }
            }
        }
        batch
    }

    /// Resolve the media line an incoming packet belongs to via its SSRC.
    pub fn incoming_mid(&mut self, peer: &str, ssrc: Ssrc) -> Option<Mid> {
        let participant = self.participants.get_mut(peer)?;
        participant
            .rtc
            .direct_api()
            .stream_rx(&ssrc)
            .map(|stream| stream.mid())
    }

    /// Forward a raw RTP packet from the active speaker to every other member.
    ///
    /// The publisher's mid is deliberately unused: mids are client-chosen, so
    /// the packet is written into each subscriber's own egress line instead.
    pub fn forward_rtp(&mut self, from: &str, packet: &RtpPacket, now: Instant) -> usize {
        self.forward_payload(
            from,
            packet.header.payload_type,
            packet.payload.clone(),
            packet.header.marker,
            now,
        )
    }

    /// Forward a depayloaded frame (used when the server is not in RTP mode).
    pub fn forward_media(&mut self, from: &str, pt: Pt, payload: Arc<[u8]>, now: Instant) -> usize {
        self.forward_payload(from, pt, payload, false, now)
    }

    fn forward_payload(
        &mut self,
        from: &str,
        pt: Pt,
        payload: Arc<[u8]>,
        marker: bool,
        now: Instant,
    ) -> usize {
        let Some(participant) = self.participants.get(from) else {
            return 0;
        };
        let channel = &participant.channel;

        // Gate is evaluated per packet: after key_up no further packet is forwarded.
        if self.active_speaker.get(channel).map(String::as_str) != Some(from) {
            self.gated_packets += 1;
            return 0;
        }

        let Some(peers) = self.channels.get(channel) else {
            return 0;
        };
        let subscribers: Vec<String> = peers
            .iter()
            .filter(|peer| peer.as_str() != from)
            .cloned()
            .collect();

        let mut delivered = 0;
        for peer in subscribers {
            if let Some(subscriber) = self.participants.get_mut(&peer) {
                if subscriber.write_forwarded(pt, payload.clone(), marker, now) {
                    delivered += 1;
                }
            }
        }
        self.forwarded_packets += delivered as u64;
        delivered
    }

    pub fn accept_offer(&mut self, peer: &str, offer: SdpOffer) -> Result<SdpAnswer, RouterError> {
        let egress = egress_audio_mid(&offer);
        let participant = self
            .participants
            .get_mut(peer)
            .ok_or_else(|| RouterError::UnknownPeer(peer.to_owned()))?;
        let answer = participant.rtc.sdp_api().accept_offer(offer)?;
        let mut adopted = None;
        if let Some(mid) = egress {
            let ssrc = advertised_audio_ssrc(&answer, mid).unwrap_or(participant.ssrc);
            participant.set_egress_mid(mid);
            if ssrc != participant.ssrc {
                participant.adopt_ssrc(ssrc);
                adopted = Some(ssrc);
            }
            participant
                .rtc
                .direct_api()
                .declare_stream_tx(ssrc, None, mid, None);
        }
        if let Some(ssrc) = adopted {
            self.used_ssrcs.insert(ssrc);
        }
        Ok(answer)
    }

    /// Bind a participant's egress audio line directly, for callers that build
    /// the `Rtc` through the direct API instead of accepting an SDP offer.
    pub fn set_egress_mid(&mut self, peer: &str, mid: Mid) -> bool {
        match self.participants.get_mut(peer) {
            Some(participant) => {
                participant.set_egress_mid(mid);
                true
            }
            None => false,
        }
    }

    pub fn add_remote_candidate(
        &mut self,
        peer: &str,
        candidate: Candidate,
    ) -> Result<(), RouterError> {
        let participant = self
            .participants
            .get_mut(peer)
            .ok_or_else(|| RouterError::UnknownPeer(peer.to_owned()))?;
        participant.rtc.add_remote_candidate(candidate);
        Ok(())
    }

    pub fn ssrc_of(&self, peer: &str) -> Option<Ssrc> {
        self.participants.get(peer).map(|participant| participant.ssrc)
    }

    pub fn has_participant(&self, peer: &str, channel: &str) -> bool {
        self.participants
            .get(peer)
            .is_some_and(|participant| participant.channel == channel)
    }

    pub fn has_peer(&self, peer: &str) -> bool {
        self.participants.contains_key(peer)
    }

    pub fn note_unknown_datagram(&mut self) {
        self.dropped_unknown_datagrams += 1;
    }

    pub fn metrics(&self) -> RouterMetrics {
        RouterMetrics {
            participants: self.participants.len(),
            channels: self.channels.len(),
            forwarded_packets: self.forwarded_packets,
            gated_packets: self.gated_packets,
            dropped_unknown_datagrams: self.dropped_unknown_datagrams,
        }
    }

    fn allocate_ssrc(&mut self) -> Ssrc {
        loop {
            let raw = self.next_ssrc;
            self.next_ssrc = self.next_ssrc.wrapping_add(1);
            let ssrc = Ssrc::from(raw);
            if !ssrc.is_probe() && !self.used_ssrcs.contains(&ssrc) {
                return ssrc;
            }
        }
    }
}
