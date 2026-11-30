import type { ConnectionState, SignalMessage } from '../../models/radio';
import { createLatencyProbe } from './latency';
import type { LatencyProbe } from './latency';
import { shouldInitiate } from './types';
import type { SignalingChannel, Transport } from './types';

const ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}

/**
 * WebRTC transport for Phase 1's two-tab harness. The deterministic initiator
 * (lexicographically smaller peer id) sends the single offer; the other peer
 * answers. Signaling is injected, so Phase 2 can swap BroadcastChannel for a
 * Rust WebSocket without touching this engine.
 */
export function createWebRTCEngine(
  selfPeerId: string,
  signaling: SignalingChannel,
): Transport {
  let pc: RTCPeerConnection | null = null;
  let remotePeerId: string | null = null;
  let disposed = false;
  let negotiationStarted = false;
  let makingOffer = false;
  // BroadcastChannel drops messages sent before the other tab subscribes, so
  // the first `hello` can be missed. Reply once to a peer's `hello` so the
  // late subscriber learns about the early one and the initiator rule resolves.
  let repliedHello = false;
  let pendingIce: RTCIceCandidateInit[] = [];
  let latencyProbe: LatencyProbe | null = null;
  let unsubscribeSignaling: (() => void) | null = null;

  const remoteListeners = new Set<(stream: MediaStream | null) => void>();
  const stateListeners = new Set<(s: ConnectionState) => void>();

  const setState = (next: ConnectionState): void => {
    for (const cb of stateListeners) {
      cb(next);
    }
  };

  const emitRemote = (stream: MediaStream | null): void => {
    for (const cb of remoteListeners) {
      cb(stream);
    }
  };

  const addIce = async (candidate: RTCIceCandidateInit): Promise<void> => {
    const conn = pc;
    if (conn === null || conn.remoteDescription === null) {
      pendingIce.push(candidate);
      return;
    }
    try {
      await conn.addIceCandidate(candidate);
    } catch {
      if (!disposed) {
        setState('error');
      }
    }
  };

  const flushIce = async (conn: RTCPeerConnection): Promise<void> => {
    const queued = pendingIce;
    pendingIce = [];
    for (const candidate of queued) {
      try {
        await conn.addIceCandidate(candidate);
      } catch {
        if (!disposed) {
          setState('error');
        }
      }
    }
  };

  const sendOffer = async (conn: RTCPeerConnection): Promise<void> => {
    if (makingOffer || negotiationStarted) {
      return;
    }
    makingOffer = true;
    try {
      const offer = await conn.createOffer();
      await conn.setLocalDescription(offer);
      const sdp = conn.localDescription?.sdp;
      if (sdp) {
        signaling.send({ type: 'offer', sdp });
        negotiationStarted = true;
      }
    } finally {
      makingOffer = false;
    }
  };

  const handleMessage = async (msg: SignalMessage): Promise<void> => {
    const conn = pc;
    if (conn === null || disposed) {
      return;
    }
    try {
      switch (msg.type) {
        case 'hello': {
          remotePeerId = msg.peerId;
          if (!repliedHello) {
            repliedHello = true;
            signaling.send({ type: 'hello', peerId: selfPeerId });
          }
          if (shouldInitiate(selfPeerId, msg.peerId)) {
            await sendOffer(conn);
          }
          break;
        }
        case 'offer': {
          // Glare guard: the deterministic initiator's offer always wins.
          if (makingOffer) {
            break;
          }
          await conn.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
          await flushIce(conn);
          const answer = await conn.createAnswer();
          await conn.setLocalDescription(answer);
          const sdp = conn.localDescription?.sdp;
          if (sdp) {
            signaling.send({ type: 'answer', sdp });
          }
          break;
        }
        case 'answer': {
          await conn.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
          await flushIce(conn);
          break;
        }
        case 'ice': {
          await addIce(msg.candidate);
          break;
        }
        case 'bye': {
          if (msg.peerId === remotePeerId) {
            emitRemote(null);
            setState('idle');
            remotePeerId = null;
            negotiationStarted = false;
            repliedHello = false;
            pendingIce = [];
            latencyProbe?.dispose();
            latencyProbe = null;
            conn.close();
            pc = null;
          }
          break;
        }
        default:
          assertNever(msg);
      }
    } catch {
      if (!disposed) {
        setState('error');
      }
    }
  };

  const connect = async (
    _channelId: string,
    gatedStream: MediaStream,
  ): Promise<void> => {
    if (pc !== null || disposed) {
      return;
    }
    setState('connecting');

    const conn = new RTCPeerConnection({ iceServers: [...ICE_SERVERS] });
    pc = conn;
    for (const track of gatedStream.getTracks()) {
      conn.addTrack(track, gatedStream);
    }

    conn.ontrack = (event: RTCTrackEvent) => {
      emitRemote(event.streams[0] ?? new MediaStream([event.track]));
    };

    conn.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate !== null) {
        signaling.send({ type: 'ice', candidate: event.candidate.toJSON() });
      }
    };

    conn.onconnectionstatechange = () => {
      if (disposed) {
        return;
      }
      switch (conn.connectionState) {
        case 'connected':
          setState('connected');
          break;
        case 'connecting':
        case 'new':
          setState('connecting');
          break;
        case 'disconnected':
        case 'failed':
          setState('error');
          break;
        case 'closed':
          setState('idle');
          break;
        default:
          assertNever(conn.connectionState);
      }
    };

    unsubscribeSignaling = signaling.onMessage((msg) => {
      void handleMessage(msg);
    });
    signaling.send({ type: 'hello', peerId: selfPeerId });
    latencyProbe = createLatencyProbe(() => pc);
  };

  const disconnect = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    if (pc !== null) {
      signaling.send({ type: 'bye', peerId: selfPeerId });
      pc.close();
      pc = null;
    }
    unsubscribeSignaling?.();
    unsubscribeSignaling = null;
    latencyProbe?.dispose();
    latencyProbe = null;
    signaling.close();
    pendingIce = [];
    remotePeerId = null;
    emitRemote(null);
    setState('idle');
  };

  return {
    kind: 'webrtc',
    connect,
    disconnect,
    onRemoteStream(cb) {
      remoteListeners.add(cb);
      return () => {
        remoteListeners.delete(cb);
      };
    },
    onStateChange(cb) {
      stateListeners.add(cb);
      return () => {
        stateListeners.delete(cb);
      };
    },
    getLatencyMs() {
      return latencyProbe?.sample() ?? null;
    },
  };
}
