import type { ConnectionState, TransportKind } from '../../models/radio';
import type { IceServer, MediaServerMessage } from '../../models/signaling';
import type { SignalingChannel, Transport } from './types';

export interface SessionDescriptionLike {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
}

export interface IceCandidateLike {
  readonly candidate: string;
}

export interface IceCandidateEventLike {
  readonly candidate: IceCandidateLike | null;
}

export interface TrackEventLike {
  readonly streams: readonly MediaStream[];
  readonly track: MediaStreamTrack;
}

export interface TransceiverInitLike {
  readonly direction?: 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive';
  readonly streams?: readonly MediaStream[];
}

export type PeerConnectionState =
  | 'new'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

/**
 * The slice of RTCPeerConnection the SFU session needs. Handler setters keep
 * the DOM event types out of the interface so Node tests can supply plain
 * objects without casts.
 */
export interface PeerConnectionLike {
  readonly remoteDescription: SessionDescriptionLike | null;
  readonly connectionState: PeerConnectionState;
  addTransceiver(
    trackOrKind: MediaStreamTrack | 'audio',
    init?: TransceiverInitLike,
  ): unknown;
  createOffer(): Promise<SessionDescriptionLike>;
  setLocalDescription(description: SessionDescriptionLike): Promise<void>;
  setRemoteDescription(description: SessionDescriptionLike): Promise<void>;
  addIceCandidate(candidate: IceCandidateLike): Promise<void>;
  close(): void;
  setIceCandidateHandler(
    cb: ((event: IceCandidateEventLike) => void) | null,
  ): void;
  setTrackHandler(cb: ((event: TrackEventLike) => void) | null): void;
  setStateHandler(cb: (() => void) | null): void;
}

export interface SfuClientOptions {
  readonly signaling: SignalingChannel;
  readonly peerConnectionFactory: (
    servers: readonly IceServer[],
  ) => PeerConnectionLike;
  readonly mediaStreamFactory?: (
    tracks: readonly MediaStreamTrack[],
  ) => MediaStream;
  readonly answerTimeoutMs?: number;
}

const DEFAULT_ANSWER_TIMEOUT_MS = 10_000;

interface Pending<T> {
  readonly promise: Promise<T>;
  settle(value: T): void;
  cancel(cause: unknown): void;
}

function createPending<T>(timeoutMs: number, timeoutMessage: string): Pending<T> {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  return {
    promise,
    settle(value) {
      clearTimeout(timer);
      resolve(value);
    },
    cancel(cause) {
      clearTimeout(timer);
      reject(cause);
    },
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}

function mapConnectionState(state: PeerConnectionState): ConnectionState {
  switch (state) {
    case 'connected':
      return 'connected';
    case 'connecting':
    case 'new':
      return 'connecting';
    case 'disconnected':
    case 'failed':
      return 'error';
    case 'closed':
      return 'idle';
    default:
      return assertNever(state);
  }
}

type IceTransportPolicy = NonNullable<RTCConfiguration['iceTransportPolicy']>;

const RELAY_ONLY: IceTransportPolicy = 'relay';

/** `VITE_PTT_FORCE_RELAY=1` or the dev-only `?ice=relay` forces TURN relay. */
export function shouldForceRelay(
  envValue: string | undefined,
  search: string,
): boolean {
  if (envValue === '1') return true;
  return new URLSearchParams(search).get('ice') === 'relay';
}

function browserForcesRelay(): boolean {
  return shouldForceRelay(
    import.meta.env.VITE_PTT_FORCE_RELAY,
    typeof window === 'undefined' ? '' : window.location.search,
  );
}

/** Adapts the platform RTCPeerConnection to the injectable interface. */
export function createBrowserPeerConnection(
  config: RTCConfiguration,
): PeerConnectionLike {
  const pc = new RTCPeerConnection(
    browserForcesRelay()
      ? { ...config, iceTransportPolicy: RELAY_ONLY }
      : config,
  );
  return {
    get remoteDescription() {
      const description = pc.remoteDescription;
      if (description === null) return null;
      if (description.type !== 'offer' && description.type !== 'answer') {
        return null;
      }
      return { type: description.type, sdp: description.sdp };
    },
    get connectionState() {
      return pc.connectionState;
    },
    addTransceiver(trackOrKind, init) {
      return pc.addTransceiver(trackOrKind, {
        direction: init?.direction,
        streams: init?.streams === undefined ? undefined : [...init.streams],
      });
    },
    async createOffer() {
      const description = await pc.createOffer();
      return { type: 'offer', sdp: description.sdp ?? '' };
    },
    async setLocalDescription(description) {
      await pc.setLocalDescription(description);
    },
    async setRemoteDescription(description) {
      await pc.setRemoteDescription(description);
    },
    async addIceCandidate(candidate) {
      await pc.addIceCandidate(candidate);
    },
    close() {
      pc.close();
    },
    setIceCandidateHandler(cb) {
      pc.onicecandidate =
        cb === null
          ? null
          : (event) => {
              cb({
                candidate:
                  event.candidate === null
                    ? null
                    : { candidate: event.candidate.candidate },
              });
            };
    },
    setTrackHandler(cb) {
      pc.ontrack =
        cb === null
          ? null
          : (event) => {
              cb({ streams: event.streams, track: event.track });
            };
    },
    setStateHandler(cb) {
      pc.onconnectionstatechange = cb;
    },
  };
}

/** Single-PeerConnection SFU transport driven by `media_*` signaling frames. */
export class SfuClient implements Transport {
  readonly kind: TransportKind = 'sfu';

  private readonly signaling: SignalingChannel;
  private readonly peerConnectionFactory: (
    servers: readonly IceServer[],
  ) => PeerConnectionLike;
  private readonly mediaStreamFactory:
    | ((tracks: readonly MediaStreamTrack[]) => MediaStream)
    | undefined;
  private readonly answerTimeoutMs: number;

  private pc: PeerConnectionLike | null = null;
  private iceServers: readonly IceServer[] | null = null;
  private pendingIce: IceCandidateLike[] = [];
  private pendingIceServers: Pending<readonly IceServer[]> | null = null;
  private pendingAnswer: Pending<string> | null = null;
  private unsubscribeMedia: (() => void) | null = null;
  private unsubscribeError: (() => void) | null = null;
  private generation = 0;

  private readonly remoteListeners = new Set<
    (stream: MediaStream | null) => void
  >();
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();

  constructor(options: SfuClientOptions) {
    this.signaling = options.signaling;
    this.peerConnectionFactory = options.peerConnectionFactory;
    this.mediaStreamFactory = options.mediaStreamFactory;
    this.answerTimeoutMs = options.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;
    this.startListening();
  }

  async connect(_channelId: string, gatedStream: MediaStream): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    this.teardownConnection();
    this.startListening();
    this.emitState('connecting');

    try {
      const servers = await this.awaitIceServers();
      if (generation !== this.generation) return;

      const pc = this.peerConnectionFactory(servers);
      this.pc = pc;
      this.wirePeerConnection(pc, generation);

      const mic = gatedStream.getAudioTracks()[0];
      if (mic !== undefined) {
        pc.addTransceiver(mic, {
          direction: 'sendonly',
          streams: [gatedStream],
        });
      }
      pc.addTransceiver('audio', { direction: 'recvonly' });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (generation !== this.generation) return;

      this.signaling.sendMediaOffer?.(offer.sdp);
      const answer = await this.awaitAnswer();
      if (generation !== this.generation) return;

      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      await this.flushIce(pc, generation);
    } catch (cause) {
      if (generation === this.generation) {
        this.emitState('error');
        throw cause;
      }
    }
  }

  disconnect(): void {
    this.generation += 1;
    this.teardownConnection();
    this.unsubscribeMedia?.();
    this.unsubscribeMedia = null;
    this.unsubscribeError?.();
    this.unsubscribeError = null;
    this.iceServers = null;
    this.emitRemote(null);
    this.emitState('idle');
  }

  onRemoteStream(cb: (stream: MediaStream | null) => void): () => void {
    this.remoteListeners.add(cb);
    return () => {
      this.remoteListeners.delete(cb);
    };
  }

  onStateChange(cb: (s: ConnectionState) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  getLatencyMs(): number | null {
    return null;
  }

  private startListening(): void {
    if (
      this.unsubscribeMedia === null &&
      this.signaling.onMediaMessage !== undefined
    ) {
      this.unsubscribeMedia = this.signaling.onMediaMessage((msg) => {
        this.handleMediaMessage(msg);
      });
    }
    if (this.unsubscribeError === null && this.signaling.onError !== undefined) {
      this.unsubscribeError = this.signaling.onError((code, message) => {
        if (code === 'media_unavailable') {
          const cause = new Error(message);
          this.pendingAnswer?.cancel(cause);
          this.pendingIceServers?.cancel(cause);
        }
      });
    }
  }

  private handleMediaMessage(msg: MediaServerMessage): void {
    switch (msg.type) {
      case 'ice_servers':
        this.iceServers = msg.servers;
        this.pendingIceServers?.settle(msg.servers);
        break;
      case 'media_answer':
        this.pendingAnswer?.settle(msg.answer);
        break;
      case 'media_ice':
        void this.addRemoteIce({ candidate: msg.candidate });
        break;
      default:
        assertNever(msg);
    }
  }

  private async awaitIceServers(): Promise<readonly IceServer[]> {
    if (this.iceServers !== null) return this.iceServers;
    const pending = createPending<readonly IceServer[]>(
      this.answerTimeoutMs,
      'Timed out waiting for ICE servers.',
    );
    this.pendingIceServers = pending;
    try {
      return await pending.promise;
    } finally {
      if (this.pendingIceServers === pending) this.pendingIceServers = null;
    }
  }

  private async awaitAnswer(): Promise<string> {
    const pending = createPending<string>(
      this.answerTimeoutMs,
      'Timed out waiting for a media answer.',
    );
    this.pendingAnswer = pending;
    try {
      return await pending.promise;
    } finally {
      if (this.pendingAnswer === pending) this.pendingAnswer = null;
    }
  }

  private wirePeerConnection(pc: PeerConnectionLike, generation: number): void {
    pc.setIceCandidateHandler((event) => {
      if (generation !== this.generation || event.candidate === null) {
        return;
      }
      this.signaling.sendMediaIce?.(event.candidate.candidate);
    });
    pc.setTrackHandler((event) => {
      if (generation !== this.generation) return;
      const stream =
        event.streams[0] ??
        (this.mediaStreamFactory === undefined
          ? new MediaStream([event.track])
          : this.mediaStreamFactory([event.track]));
      this.emitRemote(stream);
    });
    pc.setStateHandler(() => {
      if (generation !== this.generation) return;
      this.emitState(mapConnectionState(pc.connectionState));
    });
  }

  private async addRemoteIce(candidate: IceCandidateLike): Promise<void> {
    const pc = this.pc;
    if (pc === null || pc.remoteDescription === null) {
      // Candidates can arrive before the answer is applied; buffer them until
      // setRemoteDescription makes addIceCandidate safe.
      this.pendingIce.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      this.emitState('error');
    }
  }

  private async flushIce(
    pc: PeerConnectionLike,
    generation: number,
  ): Promise<void> {
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of queued) {
      if (generation !== this.generation) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        this.emitState('error');
      }
    }
  }

  private teardownConnection(): void {
    this.pendingIceServers?.cancel(new Error('Connection closed.'));
    this.pendingIceServers = null;
    this.pendingAnswer?.cancel(new Error('Connection closed.'));
    this.pendingAnswer = null;
    const pc = this.pc;
    this.pc = null;
    this.pendingIce = [];
    if (pc !== null) {
      pc.setIceCandidateHandler(null);
      pc.setTrackHandler(null);
      pc.setStateHandler(null);
      pc.close();
    }
  }

  private emitState(state: ConnectionState): void {
    for (const cb of this.stateListeners) {
      cb(state);
    }
  }

  private emitRemote(stream: MediaStream | null): void {
    for (const cb of this.remoteListeners) {
      cb(stream);
    }
  }
}
