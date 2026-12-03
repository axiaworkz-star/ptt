//! One SFU participant: a single `Rtc` plus the state needed to rewrite
//! forwarded RTP into that participant's stable outgoing stream.

use std::sync::Arc;
use std::time::Instant;

use str0m::media::{Mid, Pt};
use str0m::rtp::{RtpWrite, SeqNo, Ssrc};
use str0m::Rtc;

/// Opus at 48 kHz / 20 ms. Only used as the per-subscriber timestamp step;
/// the SFU does not inspect codec payloads.
const TIMESTAMP_STEP: u32 = 960;

pub struct Participant {
    pub peer: String,
    pub channel: String,
    pub rtc: Rtc,
    /// Advertised in this participant's SDP answer; every forwarded packet uses
    /// it so the receiver recognises the stream.
    pub ssrc: Ssrc,
    /// Mid of the server-to-client audio m-line, resolved from the participant's
    /// own offer. Clients pick mids, so this is unrelated to the publisher's mid.
    egress_mid: Option<Mid>,
    next_seq: SeqNo,
    next_time: u32,
}

impl Participant {
    pub fn new(peer: String, channel: String, rtc: Rtc, ssrc: Ssrc) -> Self {
        Self {
            peer,
            channel,
            rtc,
            ssrc,
            egress_mid: None,
            next_seq: SeqNo::from(0_u64),
            next_time: 0,
        }
    }

    pub fn egress_mid(&self) -> Option<Mid> {
        self.egress_mid
    }

    pub fn set_egress_mid(&mut self, mid: Mid) {
        self.egress_mid = Some(mid);
    }

    pub fn adopt_ssrc(&mut self, ssrc: Ssrc) {
        self.ssrc = ssrc;
    }

    /// Write one forwarded packet into this subscriber's outgoing stream.
    ///
    /// Returns `false` when the subscriber has no negotiated audio egress line.
    /// The SSRC is fixed by `self.ssrc`; sequence numbers and timestamps are
    /// rebased per subscriber so a late joiner never inherits the publisher's
    /// ROC or timestamp discontinuities.
    pub fn write_forwarded(
        &mut self,
        pt: Pt,
        payload: Arc<[u8]>,
        marker: bool,
        now: Instant,
    ) -> bool {
        let Some(mid) = self.egress_mid else {
            return false;
        };
        if self.rtc.media(mid).is_none() {
            return false;
        }

        let seq = self.next_seq.inc();
        let time = self.next_time;
        self.next_time = self.next_time.wrapping_add(TIMESTAMP_STEP);

        let mut direct = self.rtc.direct_api();
        let stream = match direct.stream_tx_by_mid(mid, None) {
            Some(stream) => stream,
            None => direct.declare_stream_tx(self.ssrc, None, mid, None),
        };
        stream.write_rtp(RtpWrite::new(pt, seq, time, now, payload).marker(marker));
        true
    }
}
