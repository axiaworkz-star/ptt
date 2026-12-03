//! SDP helpers for the SFU.
//!
//! Media ids (`a=mid`) are chosen by the *client*, so two peers in the same
//! channel can use the same mid for opposite directions. The relay therefore
//! cannot forward into "the mid the publisher sent on"; it must resolve, per
//! subscriber, which m-line carries server-to-client audio. Clients signal that
//! by offering the speaker line as `recvonly` (two-transceiver layout) or
//! `sendrecv` (single-line layout).

use str0m::change::{SdpAnswer, SdpOffer};
use str0m::format::Codec;
use str0m::media::{Direction, Mid};
use str0m::rtp::Ssrc;

/// Mid of the audio m-line the server should send on for this offer.
///
/// Prefers a dedicated `recvonly` audio line over a bidirectional one: with a
/// mic + speaker offer, writing into the `sendrecv`/`sendonly` microphone line
/// would push audio in the wrong direction. Returns `None` when the client
/// offers no Opus audio it is willing to receive; the relay then forwards
/// nothing rather than guessing.
pub fn egress_audio_mid(offer: &SdpOffer) -> Option<Mid> {
    let mut bidirectional = None;

    for line in &offer.media_lines {
        let is_opus = line
            .rtp_params()
            .iter()
            .any(|params| params.spec().codec == Codec::Opus);
        if !is_opus {
            continue;
        }

        match line.direction() {
            Direction::RecvOnly => return Some(line.mid()),
            Direction::SendRecv => bidirectional = bidirectional.or(Some(line.mid())),
            Direction::SendOnly | Direction::Inactive => {}
        }
    }

    bidirectional
}

/// SSRC the answer advertises for the audio m-line with this mid.
///
/// str0m picks a random sender SSRC while answering, and libwebrtc discards RTP
/// whose SSRC the SDP never announced even when the MID demuxes correctly. The
/// relay therefore sends with the advertised value instead of one it allocated
/// before negotiation.
pub fn advertised_audio_ssrc(answer: &SdpAnswer, mid: Mid) -> Option<Ssrc> {
    let sdp = answer.to_sdp_string();
    let target = format!("a=mid:{mid}");

    for section in sdp.split("m=").skip(1) {
        let mut matches = false;
        let mut ssrc = None;
        for line in section.split(['\r', '\n']).filter(|line| !line.is_empty()) {
            if line == target {
                matches = true;
            } else if let Some(rest) = line.strip_prefix("a=ssrc:") {
                ssrc = rest
                    .split_whitespace()
                    .next()
                    .and_then(|value| value.parse::<u32>().ok());
            }
        }
        if matches {
            return ssrc.map(Ssrc::from);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const FINGERPRINT: &str = "00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:\
10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F";

    fn m_line(mid: &str, direction: &str, rtpmap: &str) -> String {
        format!(
            "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n\
             c=IN IP4 0.0.0.0\r\n\
             a=mid:{mid}\r\n\
             a={direction}\r\n\
             a=rtpmap:111 {rtpmap}\r\n"
        )
    }

    fn video_line(mid: &str, direction: &str) -> String {
        format!(
            "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n\
             c=IN IP4 0.0.0.0\r\n\
             a=mid:{mid}\r\n\
             a={direction}\r\n\
             a=rtpmap:96 VP8/90000\r\n"
        )
    }

    fn offer(body: &str) -> SdpOffer {
        let sdp = format!(
            "v=0\r\n\
             o=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n\
             s=-\r\n\
             t=0 0\r\n\
             a=group:BUNDLE {body}\r\n\
             a=ice-ufrag:abcd\r\n\
             a=ice-pwd:abcdefghijklmnopqrstuvwx\r\n\
             a=fingerprint:sha-256 {FINGERPRINT}\r\n\
             a=setup:actpass\r\n",
            body = "placeholder"
        );
        // The BUNDLE line is irrelevant to parsing; only the m-sections matter.
        SdpOffer::from_sdp_string(&format!("{sdp}{body}")).expect("offer parses")
    }

    fn m_line_with_ssrc(mid: &str, direction: &str, ssrc: u32) -> String {
        format!(
            "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n\
             c=IN IP4 0.0.0.0\r\n\
             a=mid:{mid}\r\n\
             a={direction}\r\n\
             a=rtpmap:111 opus/48000/2\r\n\
             a=ssrc:{ssrc} cname:srv\r\n\
             a=ssrc:{ssrc} msid:stream track\r\n"
        )
    }

    fn answer(body: &str) -> SdpAnswer {
        let sdp = format!(
            "v=0\r\n\
             o=- 4611731400430051336 3 IN IP4 127.0.0.1\r\n\
             s=-\r\n\
             t=0 0\r\n\
             a=ice-ufrag:abcd\r\n\
             a=ice-pwd:abcdefghijklmnopqrstuvwx\r\n\
             a=fingerprint:sha-256 {FINGERPRINT}\r\n\
             a=setup:active\r\n"
        );
        SdpAnswer::from_sdp_string(&format!("{sdp}{body}")).expect("answer parses")
    }

    #[test]
    fn finds_ssrc_advertised_for_the_egress_mid() {
        let body = [
            m_line("0", "recvonly", "opus/48000/2"),
            m_line_with_ssrc("1", "sendonly", 4_219_080_472),
        ]
        .concat();

        assert_eq!(
            advertised_audio_ssrc(&answer(&body), "1".into()),
            Some(Ssrc::from(4_219_080_472u32))
        );
    }

    #[test]
    fn ignores_ssrcs_from_other_mids() {
        let body = [
            m_line_with_ssrc("0", "sendonly", 111),
            m_line_with_ssrc("1", "sendonly", 222),
        ]
        .concat();
        let answer = answer(&body);

        assert_eq!(advertised_audio_ssrc(&answer, "0".into()), Some(Ssrc::from(111u32)));
        assert_eq!(advertised_audio_ssrc(&answer, "1".into()), Some(Ssrc::from(222u32)));
    }

    #[test]
    fn none_when_mid_is_absent_or_unannounced() {
        let body = m_line("0", "recvonly", "opus/48000/2");
        let answer = answer(&body);

        assert_eq!(advertised_audio_ssrc(&answer, "0".into()), None);
        assert_eq!(advertised_audio_ssrc(&answer, "9".into()), None);
    }

    #[test]
    fn picks_recvonly_speaker_over_sendonly_mic() {
        let body = [
            m_line("0", "sendonly", "opus/48000/2"),
            m_line("1", "recvonly", "opus/48000/2"),
        ]
        .concat();

        assert_eq!(egress_audio_mid(&offer(&body)), Some("1".into()));
    }

    #[test]
    fn picks_single_sendrecv_line() {
        let body = m_line("audio", "sendrecv", "opus/48000/2");

        assert_eq!(egress_audio_mid(&offer(&body)), Some("audio".into()));
    }

    #[test]
    fn prefers_recvonly_even_when_a_sendrecv_line_comes_first() {
        let body = [
            m_line("shared", "sendrecv", "opus/48000/2"),
            m_line("speaker", "recvonly", "opus/48000/2"),
        ]
        .concat();

        assert_eq!(egress_audio_mid(&offer(&body)), Some("speaker".into()));
    }

    #[test]
    fn none_when_client_only_sends() {
        let body = m_line("0", "sendonly", "opus/48000/2");

        assert_eq!(egress_audio_mid(&offer(&body)), None);
    }

    #[test]
    fn ignores_recvonly_video_lines() {
        let body = [
            m_line("0", "sendonly", "opus/48000/2"),
            video_line("1", "recvonly"),
        ]
        .concat();

        assert_eq!(egress_audio_mid(&offer(&body)), None);
    }
}
