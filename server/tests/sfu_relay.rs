//! End-to-end SFU relay test: real str0m peers, in-process datagram pump.
//!
//! Four clients (publisher, two subscribers in one channel, one outsider in a
//! different channel) are wired to four server `Rtc`s owned by a `Router`.
//! The test proves server-authoritative PTT gating, per-subscriber SSRC/seq/time
//! rewriting, and channel isolation without any mock or real UDP socket.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use ptt_server::sfu::router::Router;
use ptt_server::sfu::{new_participant, SfuConfig};
use str0m::format::Codec;
use str0m::media::{MediaKind, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{RtpPacket, RtpWrite, SeqNo, Ssrc};
use str0m::{Candidate, Event, Input, Output, Rtc};

const CHANNEL: &str = "ch";
const OTHER_CHANNEL: &str = "other";
/// Mids are client-chosen, so each direction gets its own id here: the relay
/// must resolve the subscriber's egress line instead of reusing the
/// publisher's mic mid.
const MIC: &str = "mic";
const SPK: &str = "spk";
const PUB_SSRC: u32 = 0x1000_0001;

struct TestClient {
    name: String,
    addr: SocketAddr,
    rtc: Rtc,
    events: Vec<Event>,
}

impl TestClient {
    fn new(name: &str, port: u16, start: Instant) -> Self {
        let mut rtc = Rtc::builder()
            .set_rtp_mode(true)
            .enable_raw_packets(true)
            .build(start);
        let addr = client_addr(port);
        let candidate = Candidate::host(addr, Protocol::Udp).expect("client candidate");
        rtc.add_local_candidate(candidate);
        Self {
            name: name.to_owned(),
            addr,
            rtc,
            events: Vec::new(),
        }
    }

    fn rtp_packets(&self) -> Vec<&RtpPacket> {
        self.events
            .iter()
            .filter_map(|event| match event {
                Event::RtpPacket(packet) => Some(packet),
                _ => None,
            })
            .collect()
    }
}

fn client_addr(port: u16) -> SocketAddr {
    SocketAddr::from((Ipv4Addr::LOCALHOST, port))
}

/// Wire one client/server pair with direct ICE/DTLS setup (mirrors str0m's
/// `connect_l_r`). The client is ICE-controlling and DTLS client; the server
/// is ICE-lite and DTLS server.
fn wire_pair(client: &mut Rtc, server: &mut Rtc, client_port: u16, server_addr: SocketAddr) {
    let client_candidate = Candidate::host(client_addr(client_port), Protocol::Udp).expect("candidate");
    let server_candidate = Candidate::host(server_addr, Protocol::Udp).expect("candidate");

    // Local candidates were added in TestClient::new / new_participant.
    client.add_remote_candidate(server_candidate);
    server.add_remote_candidate(client_candidate);

    let finger_client = client.direct_api().local_dtls_fingerprint().clone();
    let finger_server = server.direct_api().local_dtls_fingerprint().clone();
    client.direct_api().set_remote_fingerprint(finger_server);
    server.direct_api().set_remote_fingerprint(finger_client);

    let creds_client = client.direct_api().local_ice_credentials();
    let creds_server = server.direct_api().local_ice_credentials();
    client.direct_api().set_remote_ice_credentials(creds_server);
    server.direct_api().set_remote_ice_credentials(creds_client);

    client.direct_api().set_ice_controlling(true);
    server.direct_api().set_ice_controlling(false);

    client.direct_api().start_dtls(true).expect("client dtls");
    server.direct_api().start_dtls(false).expect("server dtls");
    client.direct_api().start_sctp(true);
    server.direct_api().start_sctp(false);
}

/// One virtual-time pump iteration: shuttle datagrams both ways, apply router
/// events (RTP forwarding), and feed timeouts to every peer.
fn pump_once(clients: &mut [TestClient], router: &mut Router, now: Instant) {
    let mut client_transmits = Vec::new();
    for client in clients.iter_mut() {
        loop {
            match client.rtc.poll_output() {
                Ok(Output::Transmit(transmit)) => client_transmits.push((
                    transmit.source,
                    transmit.destination,
                    transmit.contents.to_vec(),
                )),
                Ok(Output::Event(event)) => client.events.push(event),
                Ok(Output::Timeout(_)) | Err(_) => break,
            }
        }
    }

    let batch = router.poll_outputs();

    for (source, destination, contents) in client_transmits {
        let Ok(receive) = Receive::new(Protocol::Udp, source, destination, &contents) else {
            continue;
        };
        let input = Input::Receive(now, receive);
        if let Some(peer) = router.demux(&input) {
            let _ = router.handle_input(&peer, input);
        }
    }

    for transmit in batch.transmits {
        let contents = transmit.contents.to_vec();
        let Ok(receive) = Receive::new(
            Protocol::Udp,
            transmit.source,
            transmit.destination,
            &contents,
        ) else {
            continue;
        };
        let input = Input::Receive(now, receive);
        // One shared server socket: route by destination address, exactly as
        // the actor's UDP send_to does. `accepts()` cannot distinguish clients
        // here because they all share the same remote (server) candidate.
        if let Some(client) = clients
            .iter_mut()
            .find(|client| client.addr == transmit.destination)
        {
            let _ = client.rtc.handle_input(input);
        }
    }

    for (peer, event) in batch.events {
        if let Event::RtpPacket(packet) = event {
            router.forward_rtp(&peer, &packet, packet.timestamp);
        }
    }

    router.handle_timeout(now);
    for client in clients.iter_mut() {
        let _ = client.rtc.handle_input(Input::Timeout(now));
    }
}

fn wait_for_connection(clients: &mut [TestClient], router: &mut Router, start: Instant) -> Instant {
    let mut now = start;
    for _ in 0..500 {
        pump_once(clients, router, now);
        if clients.iter().all(|client| client.rtc.is_connected()) {
            return now;
        }
        now += Duration::from_millis(10);
    }
    panic!("ICE/DTLS did not converge within 5s of virtual time");
}

fn write_rtp(
    client: &mut TestClient,
    mid: Mid,
    pt: Pt,
    now: Instant,
    seq: u64,
    payload: &[u8],
) {
    let mut direct = client.rtc.direct_api();
    let stream = direct
        .stream_tx_by_mid(mid, None)
        .expect("publisher stream tx");
    stream.write_rtp(RtpWrite::new(
        pt,
        SeqNo::from(seq),
        48_000 + (seq as u32 - 1000) * 960,
        now,
        payload.to_vec(),
    ));
}

#[test]
fn sfu_relay_gates_and_rewrites_rtp() {
    let start = Instant::now();
    let server_addr = client_addr(8444);
    let mic: Mid = MIC.into();
    let spk: Mid = SPK.into();

    let mut clients = vec![
        TestClient::new("pub", 9001, start),
        TestClient::new("sub1", 9002, start),
        TestClient::new("sub2", 9003, start),
        TestClient::new("outsider", 9004, start),
    ];

    let mut router = Router::default();

    for (index, client) in clients.iter_mut().enumerate() {
        let mut server =
            new_participant(SfuConfig::default(), server_addr, start).expect("server participant");
        wire_pair(&mut client.rtc, &mut server, 9001 + index as u16, server_addr);

        client.rtc.direct_api().declare_media(mic, MediaKind::Audio);
        client.rtc.direct_api().declare_media(spk, MediaKind::Audio);
        server.direct_api().declare_media(spk, MediaKind::Audio);

        if index == 0 {
            client
                .rtc
                .direct_api()
                .declare_stream_tx(Ssrc::from(PUB_SSRC), None, mic, None);
            server.direct_api().declare_media(mic, MediaKind::Audio);
            server
                .direct_api()
                .expect_stream_rx(Ssrc::from(PUB_SSRC), None, mic, None);
        }

        let channel = if index == 3 { OTHER_CHANNEL } else { CHANNEL };
        router.add_participant(client.name.clone(), channel.to_owned(), server);
        assert!(router.set_egress_mid(&client.name, spk));
    }

    for client in clients.iter_mut().take(3).skip(1) {
        let ssrc = router.ssrc_of(&client.name).expect("subscriber ssrc");
        client
            .rtc
            .direct_api()
            .expect_stream_rx(ssrc, None, spk, None);
    }

    let mut now = wait_for_connection(&mut clients, &mut router, start);

    let pt = clients[0]
        .rtc
        .codec_config()
        .find(|params| params.spec().codec == Codec::Opus)
        .map(|params| params.pt())
        .expect("opus payload type");

    // No floor held: publisher packet is gated.
    write_rtp(&mut clients[0], mic, pt, now, 1000, &[0x01, 0x02, 0x03, 0x04]);
    for _ in 0..5 {
        now += Duration::from_millis(10);
        pump_once(&mut clients, &mut router, now);
    }
    assert!(clients[1].rtp_packets().is_empty());
    assert!(clients[2].rtp_packets().is_empty());

    // Floor granted; a second press cannot preempt.
    assert!(router.key_down("pub"));
    assert!(!router.key_down("sub1"));

    write_rtp(&mut clients[0], mic, pt, now, 1001, &[0x05, 0x06, 0x07, 0x08]);
    for _ in 0..10 {
        now += Duration::from_millis(10);
        pump_once(&mut clients, &mut router, now);
    }

    let sub1_ssrc = router.ssrc_of("sub1").expect("sub1 ssrc");
    let sub2_ssrc = router.ssrc_of("sub2").expect("sub2 ssrc");

    let sub1_packets = clients[1].rtp_packets();
    assert_eq!(sub1_packets.len(), 1);
    assert_eq!(sub1_packets[0].header.ssrc, sub1_ssrc);
    assert_eq!(sub1_packets[0].header.sequence_number, 0);
    assert_eq!(sub1_packets[0].header.timestamp, 0);
    assert_eq!(sub1_packets[0].payload.as_ref(), &[0x05, 0x06, 0x07, 0x08]);

    let sub2_packets = clients[2].rtp_packets();
    assert_eq!(sub2_packets.len(), 1);
    assert_eq!(sub2_packets[0].header.ssrc, sub2_ssrc);
    assert_eq!(sub2_packets[0].header.sequence_number, 0);
    assert_eq!(sub2_packets[0].header.timestamp, 0);
    assert_eq!(sub2_packets[0].payload.as_ref(), &[0x05, 0x06, 0x07, 0x08]);

    // Channel isolation: outsider is in a different channel.
    assert!(clients[3].rtp_packets().is_empty());

    // Rebasing continues across packets: one seq and 960 ticks per packet.
    write_rtp(&mut clients[0], mic, pt, now, 1002, &[0x11, 0x12]);
    for _ in 0..10 {
        now += Duration::from_millis(10);
        pump_once(&mut clients, &mut router, now);
    }
    assert_eq!(clients[1].rtp_packets().len(), 2);
    write_rtp(&mut clients[0], mic, pt, now, 1003, &[0x13, 0x14]);
    for _ in 0..10 {
        now += Duration::from_millis(10);
        pump_once(&mut clients, &mut router, now);
    }
    let stepped = clients[1].rtp_packets();
    assert_eq!(stepped.len(), 3);
    assert_eq!(stepped[1].header.sequence_number, 1);
    assert_eq!(stepped[1].header.timestamp, 960);
    assert_eq!(stepped[2].header.sequence_number, 2);
    assert_eq!(stepped[2].header.timestamp, 1_920);
    assert_eq!(stepped[2].payload.as_ref(), &[0x13, 0x14]);
    assert!(clients[3].rtp_packets().is_empty());

    // Floor released: no further packets are forwarded.
    router.key_up("pub");
    write_rtp(&mut clients[0], mic, pt, now, 1004, &[0x09, 0x0a, 0x0b, 0x0c]);
    for _ in 0..10 {
        now += Duration::from_millis(10);
        pump_once(&mut clients, &mut router, now);
    }
    assert_eq!(clients[1].rtp_packets().len(), 3);
    assert_eq!(clients[2].rtp_packets().len(), 3);
}
