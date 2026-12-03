import { SignalMessageSchema } from '../../models/radio';
import type {
  ConnectionState,
  SignalMessage,
  TransportKind,
} from '../../models/radio';
import type { ChannelKind, ChannelServerMessage } from '../../models/channel';
import type { MediaServerMessage } from '../../models/signaling';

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

/**
 * Optional channel-management surface. Implemented by the WebSocket adapter;
 * absent on the local/mesh transports, which is why every member is optional.
 * The ViewModel checks for a method before calling it and surfaces an error
 * rather than silently dropping an action.
 */
export interface ChannelControl {
  /** Whether the underlying socket can accept channel frames right now. */
  isOpen?(): boolean;
  listChannels?(): void;
  createChannel?(name: string, kind: ChannelKind): void;
  joinChannel?(channelId: string, inviteToken?: string): void;
  leaveChannel?(channelId: string): void;
  deleteChannel?(channelId: string): void;
  onChannelMessage?(cb: (msg: ChannelServerMessage) => void): () => void;
  onError?(cb: (code: string, message: string) => void): () => void;
}

/** Pluggable message bus. Phase 1: BroadcastChannel. Phase 2: Rust WS. */
export interface SignalingChannel extends ChannelControl {
  send(msg: SignalMessage): void;
  onMessage(cb: (msg: SignalMessage) => void): () => void;
  close(): void;
  /** Push-to-talk state to the server; optional for local/BroadcastChannel mode. */
  sendKey?(down: boolean): void;
  sendMediaOffer?(offer: string): void;
  sendMediaIce?(candidate: string): void;
  onMediaMessage?(cb: (msg: MediaServerMessage) => void): () => void;
}

/** Media transport contract consumed by the ViewModel. */
export interface Transport extends ChannelControl {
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
