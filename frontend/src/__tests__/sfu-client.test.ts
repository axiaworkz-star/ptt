import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserPeerConnection,
  shouldForceRelay,
  SfuClient,
  type IceCandidateEventLike,
  type IceCandidateLike,
  type PeerConnectionLike,
  type PeerConnectionState,
  type SessionDescriptionLike,
  type TrackEventLike,
  type TransceiverInitLike,
} from '../lib/transport/sfu-client';
import type { SignalingChannel } from '../lib/transport/types';
import type {
  IceServer,
  MediaClientMessage,
  MediaServerMessage,
} from '../models/signaling';

function fakeTrack(): MediaStreamTrack {
  return {
    id: 'track-1',
    kind: 'audio',
    label: 'mic',
    enabled: true,
    muted: false,
    readyState: 'live',
    contentHint: '',
    onended: null,
    onmute: null,
    onunmute: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    clone: () => fakeTrack(),
    stop: () => {},
    getCapabilities: () => ({}),
    getConstraints: () => ({}),
    getSettings: () => ({}),
    applyConstraints: async () => {},
  };
}

function fakeStream(tracks: readonly MediaStreamTrack[]): MediaStream {
  const list = [...tracks];
  return {
    active: true,
    id: 'stream-1',
    onaddtrack: null,
    onremovetrack: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    addTrack: () => {},
    removeTrack: () => {},
    getTrackById: () => null,
    getTracks: () => list,
    getAudioTracks: () => list,
    getVideoTracks: () => [],
    clone: () => fakeStream(list),
  };
}

interface FakeSignaling extends SignalingChannel {
  readonly sent: MediaClientMessage[];
  emitMedia(msg: MediaServerMessage): void;
  emitError(code: string, message: string): void;
}

function createSignaling(): FakeSignaling {
  const mediaListeners = new Set<(msg: MediaServerMessage) => void>();
  const errorListeners = new Set<(code: string, message: string) => void>();
  const sent: MediaClientMessage[] = [];
  return {
    sent,
    send: () => {},
    onMessage: () => () => {},
    close: () => {},
    sendMediaOffer: (offer) => {
      sent.push({ type: 'media_offer', offer });
    },
    sendMediaIce: (candidate) => {
      sent.push({ type: 'media_ice', candidate });
    },
    onMediaMessage: (cb) => {
      mediaListeners.add(cb);
      return () => {
        mediaListeners.delete(cb);
      };
    },
    onError: (cb) => {
      errorListeners.add(cb);
      return () => {
        errorListeners.delete(cb);
      };
    },
    emitMedia: (msg) => {
      for (const cb of mediaListeners) {
        cb(msg);
      }
    },
    emitError: (code, message) => {
      for (const cb of errorListeners) {
        cb(code, message);
      }
    },
  };
}

class FakePeerConnection implements PeerConnectionLike {
  readonly transceivers: Array<{
    readonly trackOrKind: MediaStreamTrack | 'audio';
    readonly init: TransceiverInitLike | undefined;
  }> = [];
  readonly addedCandidates: IceCandidateLike[] = [];
  readonly localDescriptions: SessionDescriptionLike[] = [];
  readonly remoteDescriptions: SessionDescriptionLike[] = [];
  closeCount = 0;
  remoteDescription: SessionDescriptionLike | null = null;
  connectionState: PeerConnectionState = 'new';

  private iceHandler: ((event: IceCandidateEventLike) => void) | null = null;
  private trackHandler: ((event: TrackEventLike) => void) | null = null;
  private stateHandler: (() => void) | null = null;

  addTransceiver(
    trackOrKind: MediaStreamTrack | 'audio',
    init?: TransceiverInitLike,
  ): unknown {
    this.transceivers.push({ trackOrKind, init });
    return {};
  }

  async createOffer(): Promise<SessionDescriptionLike> {
    return { type: 'offer', sdp: 'offer-sdp' };
  }

  async setLocalDescription(description: SessionDescriptionLike): Promise<void> {
    this.localDescriptions.push(description);
  }

  async setRemoteDescription(
    description: SessionDescriptionLike,
  ): Promise<void> {
    this.remoteDescriptions.push(description);
    this.remoteDescription = description;
  }

  async addIceCandidate(candidate: IceCandidateLike): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  close(): void {
    this.closeCount += 1;
    this.connectionState = 'closed';
  }

  setIceCandidateHandler(
    cb: ((event: IceCandidateEventLike) => void) | null,
  ): void {
    this.iceHandler = cb;
  }

  setTrackHandler(cb: ((event: TrackEventLike) => void) | null): void {
    this.trackHandler = cb;
  }

  setStateHandler(cb: (() => void) | null): void {
    this.stateHandler = cb;
  }

  emitIce(candidate: IceCandidateLike | null): void {
    this.iceHandler?.({ candidate });
  }

  emitTrack(event: TrackEventLike): void {
    this.trackHandler?.(event);
  }

  emitState(state: PeerConnectionState): void {
    this.connectionState = state;
    this.stateHandler?.();
  }
}

const iceServer: IceServer = {
  urls: ['turn:127.0.0.1:3478'],
  username: 'alice',
  credential: 'secret',
};

function offerCount(signaling: FakeSignaling): number {
  return signaling.sent.filter((frame) => frame.type === 'media_offer').length;
}

async function waitForOffer(
  signaling: FakeSignaling,
  before = 0,
): Promise<void> {
  await vi.waitFor(() => {
    expect(offerCount(signaling)).toBeGreaterThan(before);
  });
}

async function completeHandshake(
  client: SfuClient,
  signaling: FakeSignaling,
  stream: MediaStream,
  answer = 'answer-sdp',
): Promise<void> {
  const before = offerCount(signaling);
  const connecting = client.connect('ch-1', stream);
  await waitForOffer(signaling, before);
  signaling.emitMedia({ type: 'media_answer', answer });
  await connecting;
}

describe('SfuClient', () => {
  it('sends a media offer and applies the answer', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });

    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    expect(signaling.sent).toContainEqual({
      type: 'media_offer',
      offer: 'offer-sdp',
    });
    expect(pc.localDescriptions).toEqual([{ type: 'offer', sdp: 'offer-sdp' }]);
    expect(pc.remoteDescriptions).toEqual([
      { type: 'answer', sdp: 'answer-sdp' },
    ]);
    expect(client.kind).toBe('sfu');
    expect(client.getLatencyMs()).toBeNull();
  });

  it('configures the peer connection from ICE servers before the offer', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const order: string[] = [];
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: (servers) => {
        order.push(`factory:${servers.length}`);
        expect(servers).toEqual([iceServer]);
        return pc;
      },
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [iceServer] });

    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    expect(order).toEqual(['factory:1']);
    expect(signaling.sent[0]).toEqual({
      type: 'media_offer',
      offer: 'offer-sdp',
    });
  });

  it('adds a sendonly mic transceiver and a recvonly speaker transceiver', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    const mic = fakeTrack();
    const stream = fakeStream([mic]);
    signaling.emitMedia({ type: 'ice_servers', servers: [] });

    await completeHandshake(client, signaling, stream);

    expect(pc.transceivers).toHaveLength(2);
    expect(pc.transceivers[0]?.trackOrKind).toBe(mic);
    expect(pc.transceivers[0]?.init).toEqual({
      direction: 'sendonly',
      streams: [stream],
    });
    expect(pc.transceivers[1]).toEqual({
      trackOrKind: 'audio',
      init: { direction: 'recvonly' },
    });
  });

  it('buffers remote ICE until the answer and then flushes it', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });

    const connecting = client.connect('ch-1', fakeStream([fakeTrack()]));
    await waitForOffer(signaling);
    signaling.emitMedia({ type: 'media_ice', candidate: 'candidate:remote-1' });
    expect(pc.addedCandidates).toEqual([]);

    signaling.emitMedia({ type: 'media_answer', answer: 'answer-sdp' });
    await connecting;

    expect(pc.addedCandidates).toEqual([
      { candidate: 'candidate:remote-1' },
    ]);
  });

  it('sends local ICE candidates as media_ice and ignores null candidates', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    pc.emitIce({ candidate: 'candidate:local-1' });
    pc.emitIce(null);

    expect(signaling.sent.filter((frame) => frame.type === 'media_ice')).toEqual(
      [{ type: 'media_ice', candidate: 'candidate:local-1' }],
    );
  });

  it('emits the remote stream from ontrack', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    const received: Array<MediaStream | null> = [];
    client.onRemoteStream((stream) => {
      received.push(stream);
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    const remote = fakeStream([fakeTrack()]);
    pc.emitTrack({ streams: [remote], track: fakeTrack() });

    expect(received).toEqual([remote]);
  });

  it('uses the injected media stream factory when ontrack has no streams', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const fallback = fakeStream([]);
    let tracks: readonly MediaStreamTrack[] = [];
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
      mediaStreamFactory: (injected) => {
        tracks = injected;
        return fallback;
      },
    });
    const received: Array<MediaStream | null> = [];
    client.onRemoteStream((stream) => {
      received.push(stream);
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    const track = fakeTrack();
    pc.emitTrack({ streams: [], track });

    expect(tracks).toEqual([track]);
    expect(received).toEqual([fallback]);
  });

  it('maps connection state changes to the app state', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    const states: string[] = [];
    client.onStateChange((state) => {
      states.push(state);
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    pc.emitState('connected');
    pc.emitState('failed');

    expect(states).toContain('connected');
    expect(states).toContain('error');
  });

  it('closes exactly once and is idempotent on disconnect', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    const received: Array<MediaStream | null> = [];
    client.onRemoteStream((stream) => {
      received.push(stream);
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    client.disconnect();
    client.disconnect();

    expect(pc.closeCount).toBe(1);
    expect(received.at(-1)).toBeNull();
  });

  it('tears down the first connection when connect is called again', async () => {
    const signaling = createSignaling();
    const first = new FakePeerConnection();
    const second = new FakePeerConnection();
    const factory = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const client = new SfuClient({ signaling, peerConnectionFactory: factory });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });
    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    await completeHandshake(client, signaling, fakeStream([fakeTrack()]));

    expect(first.closeCount).toBe(1);
    expect(second.closeCount).toBe(0);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('rejects connect when the server reports media_unavailable', async () => {
    const signaling = createSignaling();
    const pc = new FakePeerConnection();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => pc,
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });

    const connecting = client.connect('ch-1', fakeStream([fakeTrack()]));
    await waitForOffer(signaling);
    signaling.emitError('media_unavailable', 'another peer holds the floor');

    await expect(connecting).rejects.toThrow('another peer holds the floor');
  });

  it('rejects connect when the answer times out', async () => {
    const signaling = createSignaling();
    const client = new SfuClient({
      signaling,
      peerConnectionFactory: () => new FakePeerConnection(),
      answerTimeoutMs: 20,
    });
    signaling.emitMedia({ type: 'ice_servers', servers: [] });

    await expect(
      client.connect('ch-1', fakeStream([fakeTrack()])),
    ).rejects.toThrow(/Timed out/);
  });
});

class RecordingPeerConnection {
  static readonly configs: RTCConfiguration[] = [];

  constructor(config: RTCConfiguration) {
    RecordingPeerConnection.configs.push(config);
  }
}

describe('force relay policy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    RecordingPeerConnection.configs.length = 0;
  });

  it('defaults to all candidate gathering', () => {
    expect(shouldForceRelay(undefined, '')).toBe(false);
    expect(shouldForceRelay('0', '?ice=host')).toBe(false);
  });

  it('forces relay from VITE_PTT_FORCE_RELAY=1', () => {
    expect(shouldForceRelay('1', '')).toBe(true);
  });

  it('forces relay from ?ice=relay', () => {
    expect(shouldForceRelay(undefined, '?ice=relay')).toBe(true);
  });

  it('passes iceTransportPolicy relay into RTCPeerConnection when forced', () => {
    vi.stubEnv('VITE_PTT_FORCE_RELAY', '1');
    vi.stubGlobal('RTCPeerConnection', RecordingPeerConnection);

    createBrowserPeerConnection({ iceServers: [] });

    expect(RecordingPeerConnection.configs[0]?.iceTransportPolicy).toBe('relay');
  });

  it('leaves the production policy unchanged by default', () => {
    vi.stubEnv('VITE_PTT_FORCE_RELAY', '');
    vi.stubGlobal('RTCPeerConnection', RecordingPeerConnection);

    createBrowserPeerConnection({ iceServers: [] });

    expect(
      RecordingPeerConnection.configs[0]?.iceTransportPolicy,
    ).toBeUndefined();
  });
});
