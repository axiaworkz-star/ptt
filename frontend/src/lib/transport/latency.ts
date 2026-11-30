/**
 * Latency sampling for the WebRTC transport. Kept separate from negotiation
 * so the engine stays focused on signaling/peer lifecycle.
 */
const SAMPLE_INTERVAL_MS = 1000;

interface LatencySample {
  readonly rttMs: number | null;
  readonly jitterMs: number;
}

function readLatencySample(report: RTCStatsReport): LatencySample {
  let rttMs: number | null = null;
  let jitterDelay = 0;
  let jitterCount = 0;

  report.forEach((value: unknown) => {
    if (typeof value !== 'object' || value === null) {
      return;
    }
    if (!('type' in value) || typeof value.type !== 'string') {
      return;
    }
    const statType = value.type;
    if (
      statType === 'candidate-pair' &&
      'state' in value &&
      value.state === 'succeeded' &&
      'nominated' in value &&
      value.nominated === true &&
      'currentRoundTripTime' in value &&
      typeof value.currentRoundTripTime === 'number'
    ) {
      rttMs = value.currentRoundTripTime * 1000;
    }
    if (
      statType === 'inbound-rtp' &&
      'jitterBufferDelay' in value &&
      typeof value.jitterBufferDelay === 'number' &&
      'jitterBufferEmittedCount' in value &&
      typeof value.jitterBufferEmittedCount === 'number'
    ) {
      jitterDelay = value.jitterBufferDelay;
      jitterCount = value.jitterBufferEmittedCount;
    }
  });

  const jitterMs = jitterCount > 0 ? (jitterDelay / jitterCount) * 1000 : 0;
  return { rttMs, jitterMs };
}

export interface LatencyProbe {
  sample(): number | null;
  dispose(): void;
}

/**
 * Cache a rounded RTT + jitter-buffer estimate from `getStats()`. The probe
 * polls on an interval because `getLatencyMs()` on the Transport contract is
 * synchronous.
 */
export function createLatencyProbe(
  getConnection: () => RTCPeerConnection | null,
): LatencyProbe {
  let lastMs: number | null = null;
  const timer = setInterval(() => {
    const conn = getConnection();
    if (conn === null || conn.connectionState !== 'connected') {
      lastMs = null;
      return;
    }
    void conn
      .getStats()
      .then((report) => {
        const sample = readLatencySample(report);
        lastMs =
          sample.rttMs === null
            ? null
            : Math.round(sample.rttMs + sample.jitterMs);
      })
      .catch(() => {
        lastMs = null;
      });
  }, SAMPLE_INTERVAL_MS);

  return {
    sample() {
      return lastMs;
    },
    dispose() {
      clearInterval(timer);
      lastMs = null;
    },
  };
}
