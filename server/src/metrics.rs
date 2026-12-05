//! Prometheus text exposition for operational metrics.
//!
//! Ops endpoint: bind `/metrics` to a private interface in production.

use std::fmt::Write;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

/// Cumulative histogram boundaries in milliseconds; the final slot is `+Inf`.
const LATENCY_BUCKETS_MS: [u64; 9] = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
const LATENCY_SLOTS: usize = LATENCY_BUCKETS_MS.len() + 1;

/// Lock-free recorder shared by the signaling handler and the SFU actor.
#[derive(Debug)]
pub struct Metrics {
    rtp_packets_forwarded: AtomicU64,
    rtp_bytes_forwarded: AtomicU64,
    latency_buckets: [AtomicU64; LATENCY_SLOTS],
    latency_sum_ms: AtomicU64,
    latency_count: AtomicU64,
    sfu_participants: AtomicUsize,
    sfu_alive: AtomicUsize,
    sfu_io_errors: AtomicU64,
    peers_active: AtomicUsize,
    channels_active: AtomicUsize,
}

impl Default for Metrics {
    fn default() -> Self {
        Self {
            rtp_packets_forwarded: AtomicU64::new(0),
            rtp_bytes_forwarded: AtomicU64::new(0),
            latency_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            latency_sum_ms: AtomicU64::new(0),
            latency_count: AtomicU64::new(0),
            sfu_participants: AtomicUsize::new(0),
            sfu_alive: AtomicUsize::new(0),
            sfu_io_errors: AtomicU64::new(0),
            peers_active: AtomicUsize::new(0),
            channels_active: AtomicUsize::new(0),
        }
    }
}

fn format_float(value: f64) -> String {
    if value == f64::INFINITY {
        "+Inf".to_owned()
    } else {
        format!("{value:.6}")
    }
}

impl Metrics {
    /// First cumulative bucket containing `ms`; the last slot is always `+Inf`.
    fn bucket_index(ms: u64) -> usize {
        LATENCY_BUCKETS_MS
            .iter()
            .position(|&upper| ms <= upper)
            .unwrap_or(LATENCY_BUCKETS_MS.len())
    }

    pub fn record_latency_ms(&self, ms: u64) {
        for bucket in &self.latency_buckets[Self::bucket_index(ms)..] {
            bucket.fetch_add(1, Ordering::Relaxed);
        }
        self.latency_sum_ms.fetch_add(ms, Ordering::Relaxed);
        self.latency_count.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_forwarded(&self, packets: u64, bytes: u64) {
        self.rtp_packets_forwarded
            .fetch_add(packets, Ordering::Relaxed);
        self.rtp_bytes_forwarded.fetch_add(bytes, Ordering::Relaxed);
    }

    pub fn set_sfu_participants(&self, count: usize) {
        self.sfu_participants.store(count, Ordering::Relaxed);
    }

    /// False means every offer fails until the process restarts.
    pub fn set_sfu_alive(&self, alive: bool) {
        self.sfu_alive.store(usize::from(alive), Ordering::Relaxed);
    }

    /// A peer closing yields ICMP port-unreachable; that must not stop the relay.
    pub fn record_sfu_io_error(&self) {
        self.sfu_io_errors.fetch_add(1, Ordering::Relaxed);
    }

    pub fn set_gauges(&self, peers: usize, channels: usize) {
        self.peers_active.store(peers, Ordering::Relaxed);
        self.channels_active.store(channels, Ordering::Relaxed);
    }

    fn p95_ms(&self) -> f64 {
        let count = self.latency_count.load(Ordering::Relaxed);
        if count == 0 {
            return 0.0;
        }
        let target = count - count / 20;
        for (index, upper) in LATENCY_BUCKETS_MS.iter().enumerate() {
            if self.latency_buckets[index].load(Ordering::Relaxed) >= target {
                return *upper as f64;
            }
        }
        f64::INFINITY
    }

    pub fn render(&self) -> String {
        let mut out = String::new();

        let _ = writeln!(out, "# HELP ptt_channels_active Channels with at least one live peer.");
        let _ = writeln!(out, "# TYPE ptt_channels_active gauge");
        let _ = writeln!(
            out,
            "ptt_channels_active {}",
            self.channels_active.load(Ordering::Relaxed)
        );

        let _ = writeln!(out, "# HELP ptt_peers_active Live signaling sockets.");
        let _ = writeln!(out, "# TYPE ptt_peers_active gauge");
        let _ = writeln!(
            out,
            "ptt_peers_active {}",
            self.peers_active.load(Ordering::Relaxed)
        );

        let _ = writeln!(out, "# HELP ptt_sfu_participants Active SFU participants.");
        let _ = writeln!(out, "# TYPE ptt_sfu_participants gauge");
        let _ = writeln!(
            out,
            "ptt_sfu_participants {}",
            self.sfu_participants.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_sfu_alive Whether the SFU actor task is running (1) or exited (0)."
        );
        let _ = writeln!(out, "# TYPE ptt_sfu_alive gauge");
        let _ = writeln!(
            out,
            "ptt_sfu_alive {}",
            self.sfu_alive.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_sfu_io_errors_total Media socket send/receive errors survived by the actor."
        );
        let _ = writeln!(out, "# TYPE ptt_sfu_io_errors_total counter");
        let _ = writeln!(
            out,
            "ptt_sfu_io_errors_total {}",
            self.sfu_io_errors.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_rtp_packets_forwarded_total RTP packets written to subscribers."
        );
        let _ = writeln!(out, "# TYPE ptt_rtp_packets_forwarded_total counter");
        let _ = writeln!(
            out,
            "ptt_rtp_packets_forwarded_total {}",
            self.rtp_packets_forwarded.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_rtp_bytes_forwarded_total RTP payload bytes written to subscribers."
        );
        let _ = writeln!(out, "# TYPE ptt_rtp_bytes_forwarded_total counter");
        let _ = writeln!(
            out,
            "ptt_rtp_bytes_forwarded_total {}",
            self.rtp_bytes_forwarded.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_signal_latency_ms Signaling frame handling latency in milliseconds."
        );
        let _ = writeln!(out, "# TYPE ptt_signal_latency_ms histogram");
        for (index, upper) in LATENCY_BUCKETS_MS.iter().enumerate() {
            let _ = writeln!(
                out,
                "ptt_signal_latency_ms_bucket{{le=\"{upper}\"}} {}",
                self.latency_buckets[index].load(Ordering::Relaxed)
            );
        }
        let _ = writeln!(
            out,
            "ptt_signal_latency_ms_bucket{{le=\"+Inf\"}} {}",
            self.latency_buckets[LATENCY_BUCKETS_MS.len()].load(Ordering::Relaxed)
        );
        let _ = writeln!(
            out,
            "ptt_signal_latency_ms_sum {}",
            format_float(self.latency_sum_ms.load(Ordering::Relaxed) as f64)
        );
        let _ = writeln!(
            out,
            "ptt_signal_latency_ms_count {}",
            self.latency_count.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP ptt_signal_latency_ms_p95 Approximate p95 signaling latency in milliseconds."
        );
        let _ = writeln!(out, "# TYPE ptt_signal_latency_ms_p95 gauge");
        let _ = writeln!(
            out,
            "ptt_signal_latency_ms_p95 {}",
            format_float(self.p95_ms())
        );

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_assignment_covers_boundaries_and_overflow() {
        assert_eq!(Metrics::bucket_index(0), 0);
        assert_eq!(Metrics::bucket_index(1), 0);
        assert_eq!(Metrics::bucket_index(7), 2);
        assert_eq!(Metrics::bucket_index(600), 8);
        assert_eq!(Metrics::bucket_index(5000), 9);
    }

    #[test]
    fn p95_is_zero_without_samples() {
        assert_eq!(Metrics::default().p95_ms(), 0.0);
    }

    #[test]
    fn p95_uses_smallest_bucket_reaching_target() {
        let metrics = Metrics::default();
        for _ in 0..19 {
            metrics.record_latency_ms(1);
        }
        metrics.record_latency_ms(5000);
        assert_eq!(metrics.p95_ms(), 1.0);
    }

    #[test]
    fn render_emits_counters_gauges_and_histogram() {
        let metrics = Metrics::default();
        metrics.set_gauges(2, 1);
        metrics.set_sfu_participants(3);
        metrics.set_sfu_alive(true);
        metrics.record_sfu_io_error();
        metrics.record_forwarded(7, 140);
        metrics.record_latency_ms(7);

        let body = metrics.render();
        assert!(body.contains("ptt_channels_active 1\n"));
        assert!(body.contains("ptt_peers_active 2\n"));
        assert!(body.contains("ptt_sfu_participants 3\n"));
        assert!(body.contains("ptt_sfu_alive 1\n"));
        assert!(body.contains("ptt_sfu_io_errors_total 1\n"));
        assert!(body.contains("ptt_rtp_packets_forwarded_total 7\n"));
        assert!(body.contains("ptt_rtp_bytes_forwarded_total 140\n"));
        assert!(body.contains("ptt_signal_latency_ms_bucket{le=\"10\"} 1\n"));
        assert!(body.contains("ptt_signal_latency_ms_bucket{le=\"+Inf\"} 1\n"));
        assert!(body.contains("ptt_signal_latency_ms_sum 7.000000\n"));
        assert!(body.contains("ptt_signal_latency_ms_count 1\n"));
        assert!(body.contains("ptt_signal_latency_ms_p95 10.000000\n"));
    }
}
