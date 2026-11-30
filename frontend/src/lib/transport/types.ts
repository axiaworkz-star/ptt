import { SignalMessageSchema } from '../../models/radio';
import type {
  ConnectionState,
  SignalMessage,
  TransportKind,
} from '../../models/radio';

export type { SignalMessage } from '../../models/radio';

/** Thrown when a signaling message cannot be decoded from the wire. */
export class SignalDecodeError extends Error {
  readonly raw: string;

  constructor(message: string, raw: string) {
    super(message);
    this.name = 'SignalDecodeError';
    this.raw = raw;
  }
}

/** Pluggable message bus. Phase 1: BroadcastChannel. Phase 2: Rust WS. */
export interface SignalingChannel {
  send(msg: SignalMessage): void;
  onMessage(cb: (msg: SignalMessage) => void): () => void;
  close(): void;
  /** Push-to-talk state to the server; optional for local/BroadcastChannel mode. */
  sendKey?(down: boolean): void;
}

/** Media transport contract consumed by the ViewModel. */
export interface Transport {
  readonly kind: TransportKind;
  connect(channelId: string, gatedStream: MediaStream): Promise<void>;
  disconnect(): void;
  onRemoteStream(cb: (stream: MediaStream | null) => void): () => void;
  onStateChange(cb: (s: ConnectionState) => void): () => void;
  getLatencyMs(): number | null;
}

/** Deterministic offerer: the lexicographically smaller peer ID initiates. */
export function shouldInitiate(selfPeerId: string, otherPeerId: string): boolean {
  return selfPeerId < otherPeerId;
}

export function encodeSignal(msg: SignalMessage): string {
  return JSON.stringify(msg);
}

/** Parse + Zod-validate an inbound wire message; throws on malformed input. */
export function decodeSignal(raw: string): SignalMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      throw new SignalDecodeError('Malformed signaling JSON.', raw);
    }
    throw cause;
  }
  const result = SignalMessageSchema.safeParse(parsed);
  if (!result.success) {
    throw new SignalDecodeError('Unrecognized signaling message.', raw);
  }
  return result.data;
}
