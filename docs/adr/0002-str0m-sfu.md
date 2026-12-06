# ADR 0002 — str0m 0.26 as the in-process SFU

- Status: accepted
- Date: 2026-11-30
- Scope: Phase 3 (Channels + SFU Relay), Slice 0 spike

## Context

Phase 3 replaces the two-peer WebRTC mesh with a server-side SFU so 5+ clients can share
one public channel. The SFU must live in the existing `ptt-server` binary — one process,
one binary, one signaling endpoint (`/ws`); no Node/Go sidecar.

Alternatives considered (from `.omo/plans/phase-3.md`):

- **webrtc-rs 0.21.2** is endpoint-shaped. An SFU needs one `PeerConnection` per viewer,
  per-viewer `TrackLocalStaticRTP`, manual SSRC rewrite and RTCP relay. Rejected.
- **LiveKit / mediasoup** require a separate service and a different client protocol
  (protobuf `/rtc` + JS SDK). Rejected for Phase 3; revisit past ~50 peers or simulcast.
- **str0m 0.26.0** is sans-IO, `#![forbid(unsafe_code)]`, MSRV 1.89.0, MIT. The vendored
  `examples/chat.rs` is a working SFU: one UDP socket, `accepts()` demux by ICE ufrag,
  one `Rtc` per participant, media forwarded between clients. Chosen.

Local toolchain is cargo 1.95.0 — compatible with MSRV 1.89.0.

## Decision

Implement the SFU in `server/src/sfu/` on `str0m` 0.26.0. One UDP socket is shared by all
participants; the SFU actor is the single owner of every `Rtc`. WS handlers talk to it over
an `mpsc` command channel; no `Rtc` is shared across tasks.

Every signature below was read from the vendored crate source under
`$CARGO_HOME/registry/src/index.crates.io-1949cf8c6b5b557f/str0m-0.26.0/`
(and `str0m-proto-0.8.0/` where noted). Nothing here is from memory.

### Verified API

| Need | Verified signature | Source |
|---|---|---|
| Construct `Rtc` at a start time | `Rtc::new(start: Instant) -> Self` | `str0m-0.26.0/src/lib.rs:1217` |
| Builder entry point | `Rtc::builder() -> RtcConfig` | `str0m-0.26.0/src/lib.rs:1231` |
| Config constructor | `RtcConfig::new() -> Self` | `str0m-0.26.0/src/config.rs:83` |
| ICE-lite config | `RtcConfig::set_ice_lite(mut self, enabled: bool) -> Self` | `str0m-0.26.0/src/config.rs:150` |
| RTP-mode config | `RtcConfig::set_rtp_mode(mut self, enabled: bool) -> Self` | `str0m-0.26.0/src/config.rs:764` |
| Build `Rtc` from config | `RtcConfig::build(self, start: Instant) -> Rtc` | `str0m-0.26.0/src/config.rs:898` |
| Read back ICE-lite | `RtcConfig::ice_lite(&self) -> bool` | `str0m-0.26.0/src/config.rs:214` |
| Read back RTP mode | `RtcConfig::rtp_mode(&self) -> bool` | `str0m-0.26.0/src/config.rs:779` |
| Add local ICE candidate | `Rtc::add_local_candidate(&mut self, c: Candidate) -> Option<&Candidate>` | `str0m-0.26.0/src/lib.rs:1392` |
| Build a host candidate | `Candidate::host(addr: SocketAddr, proto: impl TryInto<Protocol>) -> Result<Self, IceError>` | `is-0.12.1/src/candidate.rs:231` (re-exported `str0m-0.26.0/src/lib.rs:734`) |
| Demux input to the right `Rtc` | `Rtc::accepts(&self, input: &Input) -> bool` | `str0m-0.26.0/src/lib.rs:1977` |
| Feed input / advance time | `Rtc::handle_input(&mut self, input: Input) -> Result<(), RtcError>` | `str0m-0.26.0/src/lib.rs:2027` |
| Drain output | `Rtc::poll_output(&mut self) -> Result<Output, RtcError>` | `str0m-0.26.0/src/lib.rs:1587` |
| Liveness / shutdown | `Rtc::is_alive(&self) -> bool` / `Rtc::disconnect(&mut self)` | `str0m-0.26.0/src/lib.rs:1346` / `1363` |
| SDP API entry | `Rtc::sdp_api(&mut self) -> SdpApi` | `str0m-0.26.0/src/lib.rs:1453` |
| Accept an offer | `SdpApi::accept_offer(mut self, offer: SdpOffer) -> Result<SdpAnswer, RtcError>` | `str0m-0.26.0/src/change/sdp.rs:86` |
| Accept an answer | `SdpApi::accept_answer(mut self, pending: SdpPendingOffer, answer: SdpAnswer) -> Result<(), RtcError>` | `str0m-0.26.0/src/change/sdp.rs:176` |
| Apply local changes | `SdpApi::apply(mut self) -> Option<(SdpOffer, SdpPendingOffer)>` | `str0m-0.26.0/src/change/sdp.rs:520` |
| Declare a media line | `SdpApi::add_media(&mut self, kind: MediaKind, dir: Direction, stream_id: Option<String>, track_id: Option<String>, simulcast: Option<crate::media::Simulcast>) -> Mid` | `str0m-0.26.0/src/change/sdp.rs:292` |
| SDP types re-export | `pub use crate::sdp::{SdpAnswer, SdpOffer};` | `str0m-0.26.0/src/change/sdp.rs:27` |
| Parse an SDP offer | `SdpOffer::from_sdp_string(&str) -> Result<SdpOffer, SdpError>` | `str0m-0.26.0/src/sdp/mod.rs:25` (used `src/change/sdp.rs:1893`) |
| Direct API entry | `Rtc::direct_api(&mut self) -> DirectApi` | `str0m-0.26.0/src/lib.rs:1460` |
| Declare outgoing stream | `DirectApi::declare_stream_tx(&mut self, ssrc: Ssrc, rtx: Option<Ssrc>, mid: Mid, rid: Option<Rid>) -> &mut StreamTx` | `str0m-0.26.0/src/change/direct.rs:311` |
| Look up outgoing stream | `DirectApi::stream_tx_by_mid(&mut self, mid: Mid, rid: Option<Rid>) -> Option<&mut StreamTx>` | `str0m-0.26.0/src/change/direct.rs:362` |
| Write RTP (RTP mode) | `StreamTx::write_rtp(&mut self, rtp: RtpWrite)` | `str0m-0.26.0/src/streams/send.rs:494` |
| Build an RTP write | `RtpWrite::new(pt: Pt, seq_no: SeqNo, time: u32, wallclock: Instant, payload: impl Into<Arc<[u8]>>) -> Self` | `str0m-0.26.0/src/streams/send.rs:290` |
| RTP write options | `RtpWrite::marker(bool)`, `.ext_vals(ExtensionValues)`, `.nackable(bool)`, `.csrc(&[u32])`, `.vp8_patch(Vp8Patch)` | `str0m-0.26.0/src/streams/send.rs:313,319,325,335,349` |
| Frame-level write (non-RTP mode) | `Writer::write(mut self, pt: Pt, wallclock: Instant, rtp_time: MediaTime, data: impl Into<Arc<[u8]>>) -> Result<(), RtcError>` (panics if RTP mode is on) | `str0m-0.26.0/src/media/writer.rs:182` (called `examples/chat.rs:662`) |
| Match incoming codec to outgoing PT | `Writer::match_params(&self, params: PayloadParams) -> Option<Pt>` | `str0m-0.26.0/src/media/writer.rs:75` (called `examples/chat.rs:658`) |
| Incoming media event | `Event::MediaData(MediaData)` | `str0m-0.26.0/src/lib.rs:988` |
| Incoming raw RTP event (RTP mode) | `Event::RtpPacket(RtpPacket)` | `str0m-0.26.0/src/lib.rs:1052` |
| `MediaData` fields | `mid: Mid`, `pt: Pt`, `rid: Option<Rid>`, `params: PayloadParams`, `time: MediaTime`, `network_time: Instant`, `seq_range: RangeInclusive<SeqNo>`, `contiguous: bool`, `data: Arc<[u8]>`, `ext_vals: ExtensionValues`, `codec_extra: CodecExtra`, `last_sender_info: Option<SenderInfo>`, `audio_start_of_talk_spurt: bool` | `str0m-0.26.0/src/media/event.rs:217` |
| `RtpPacket` fields | `seq_no: SeqNo`, `time: MediaTime`, `header: RtpHeader`, `payload: Arc<[u8]>`, `timestamp: Instant`, `last_sender_info: Option<SenderInfo>` | `str0m-0.26.0/src/streams/mod.rs:44` |
| Input enum | `Input::Timeout(Instant)` / `Input::Receive(Instant, net::Receive<'a>)` | `str0m-0.26.0/src/lib.rs:1095-1102` |
| Output enum | `Output::Timeout(Instant)` / `Output::Transmit(net::Transmit)` / `Output::Event(Event)` | `str0m-0.26.0/src/lib.rs:1107-1116` |
| Receive datagram | `Receive::new(proto: Protocol, source: SocketAddr, destination: SocketAddr, buf: &[u8]) -> Result<Self, NetError>` | `str0m-0.26.0/src/io/mod.rs:55` |
| Receive fields | `proto: Protocol`, `source: SocketAddr`, `destination: SocketAddr`, `contents: DatagramRecv<'a>` | `str0m-0.26.0/src/io/mod.rs:38` |
| Transmit fields | `proto: Protocol`, `source: SocketAddr`, `destination: SocketAddr`, `contents: DatagramSend` | `str0m-proto-0.8.0/src/net.rs:120` |
| Network re-exports | `pub mod net { pub use crate::io::{DatagramRecv, DatagramSend, Protocol, Receive, TcpType, Transmit}; }` | `str0m-0.26.0/src/lib.rs:871-873` |
| `Instant` type | `std::time::Instant` | `str0m-0.26.0/src/lib.rs:692` |

### Plan-assumed API mismatches

- The plan wrote `StreamTx::write(...)`/`write_rtp(...)`. The real RTP-mode method is
  `StreamTx::write_rtp(&mut self, rtp: RtpWrite)` — a **single `RtpWrite` argument**, not
  positional `(pt, time, data)`. Build the command with `RtpWrite::new(...)` first.
- `Input`/`Output` are in the `str0m` crate root, not `str0m::net`. `Receive` and
  `DatagramRecv` are str0m-native (`crate::io`); `Transmit`, `DatagramSend`, `Protocol` and
  `TcpType` are `str0m-proto` types re-exported through `str0m::net`.
- `Rtc::builder()` returns `RtcConfig`; `RtcConfig::new()` is an equivalent constructor
  (both used in the vendored examples).
- The vendored `examples/chat.rs` forwards **depayloaded frames** via `Writer::write`, not
  raw RTP. For RTP mode (the Phase 3 choice) the equivalent is `StreamTx::write_rtp` with
  `RtpWrite::new`, plus `Event::RtpPacket` on the receive side.

### Egress SSRC must be the SDP-advertised value

`accept_offer` returns the answer, and str0m assigns its own random `Ssrc::new()` to any
egress stream declared afterwards. libwebrtc discards RTP whose SSRC was never announced in
the SDP, which shows up as a growing `packetsDiscarded` counter with no decoded samples.
The SFU therefore reads `a=ssrc:<n>` for the egress mid out of its own answer
(`sfu::sdp::advertised_audio_ssrc`) and declares the stream TX with that value; the
pre-answer allocation stays reserved in `used_ssrcs` so it is never reused.

## Run loop (ground truth from `examples/chat.rs`)

1. `Rtc::builder().set_ice_lite(true).set_rtp_mode(true).build(Instant::now())`.
2. `rtc.add_local_candidate(Candidate::host(addr, "udp")?)`.
3. `rtc.sdp_api().accept_offer(offer)?` → answer back to the browser.
4. Loop: drain `poll_output()` until `Output::Timeout(t)`; `Output::Transmit` → `send_to`;
   `Output::Event` → handle `MediaData`/`RtpPacket`, ICE state, etc.
5. Demux inbound UDP with `rtc.accepts(&input)`; feed with `handle_input(input)`.
6. Drive time with `handle_input(Input::Timeout(Instant::now()))` each cycle.

## Consequences

- `server/src/sfu/mod.rs` depends only on verified APIs; no invented names.
- `#![deny(unsafe_code)]` stays at the crate root (`server/src/lib.rs:1`); str0m itself is
  `#![forbid(unsafe_code)]`, so no unsafe bridge is needed.
- No new dependencies beyond `str0m = "0.26"` (already in `server/Cargo.toml:19`).
- `docs/` is not gitignored; this ADR and `infra/` are committed with Phase 3.
