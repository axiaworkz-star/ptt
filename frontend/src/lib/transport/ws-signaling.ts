import { SignalMessageSchema } from '../../models/radio';
import type { SignalMessage } from '../../models/radio';
import { ServerMessageSchema } from '../../models/signaling';
import type { MediaServerMessage, ServerMessage } from '../../models/signaling';
import type { ChannelKind, ChannelServerMessage } from '../../models/channel';
import type { SignalingChannel } from './types';

/** Minimal event shape shared by native WebSocket and test doubles. */
export interface WebSocketEvent {
  readonly type: string;
  readonly data?: unknown;
}

/** The subset of WebSocket used here, injectable for Node-based tests. */
export interface WebSocketLike {
  addEventListener(type: string, listener: (event: WebSocketEvent) => void): void;
  send(data: string): void;
  close(): void;
}

export interface WebSocketSignalingOptions {
  url?: string;
  channelId?: string;
  peerId: string;
  token?: string;
  channelToken?: string;
  inviteToken?: string;
  socketFactory?: (url: string) => WebSocketLike;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}

function withToken(url: string, token: string): string {
  let separator = '?';
  if (url.includes('?')) {
    separator = url.endsWith('?') || url.endsWith('&') ? '' : '&';
  }
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}

function nonEmptyOrUndefined(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

function defaultSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url);
}

const FATAL_ERROR_CODES: ReadonlySet<string> = new Set([
  'auth_failed',
  'channel_token_invalid',
  'peer_taken',
]);

/** WebSocket adapter for the Rust signaling server (Phase 2). */
export class WebSocketSignaling implements SignalingChannel {
  private readonly socket: WebSocketLike;
  private readonly messageListeners = new Set<(msg: SignalMessage) => void>();
  private readonly keyListeners = new Set<(peer: string, down: boolean) => void>();
  private readonly errorListeners = new Set<
    (code: string, message: string) => void
  >();
  private readonly channelListeners = new Set<
    (msg: ChannelServerMessage) => void
  >();
  private readonly mediaListeners = new Set<
    (msg: MediaServerMessage) => void
  >();
  private readonly pending: string[] = [];
  private opened = false;
  private joined = false;
  private left = false;
  private closed = false;

  constructor(options: WebSocketSignalingOptions) {
    const baseUrl =
      options.url ??
      import.meta.env.VITE_PTT_SERVER_URL ??
      'ws://127.0.0.1:8443/ws';
    const token = nonEmptyOrUndefined(options.token);
    const channelToken = nonEmptyOrUndefined(options.channelToken);
    const inviteToken = nonEmptyOrUndefined(options.inviteToken);
    const channelId = nonEmptyOrUndefined(options.channelId);
    const url = token === undefined ? baseUrl : withToken(baseUrl, token);
    const factory = options.socketFactory ?? defaultSocketFactory;
    this.socket = factory(url);

    this.socket.addEventListener('open', () => {
      this.opened = true;
      this.socket.send(
        JSON.stringify(
          channelId === undefined
            ? { type: 'hello', peer: options.peerId }
            : {
                type: 'join',
                channel: channelId,
                peer: options.peerId,
                channelToken,
                inviteToken,
              },
        ),
      );
      const queued = this.pending.splice(0, this.pending.length);
      for (const raw of queued) {
        this.socket.send(raw);
      }
    });

    this.socket.addEventListener('message', (event) => {
      this.handleRaw(event.data);
    });
  }

  send(msg: SignalMessage): void {
    switch (msg.type) {
      case 'hello':
        return;
      case 'bye':
        if (this.left) {
          return;
        }
        this.left = true;
        this.enqueue(JSON.stringify({ type: 'leave' }));
        return;
      case 'offer':
      case 'answer':
      case 'ice':
        this.enqueue(JSON.stringify({ type: 'signal', to: null, payload: msg }));
        return;
      default:
        assertNever(msg);
    }
  }

  onMessage(cb: (msg: SignalMessage) => void): () => void {
    this.messageListeners.add(cb);
    return () => {
      this.messageListeners.delete(cb);
    };
  }

  onKey(cb: (peer: string, down: boolean) => void): () => void {
    this.keyListeners.add(cb);
    return () => {
      this.keyListeners.delete(cb);
    };
  }

  onError(cb: (code: string, message: string) => void): () => void {
    this.errorListeners.add(cb);
    return () => {
      this.errorListeners.delete(cb);
    };
  }

  onChannelMessage(cb: (msg: ChannelServerMessage) => void): () => void {
    this.channelListeners.add(cb);
    return () => {
      this.channelListeners.delete(cb);
    };
  }

  onMediaMessage(cb: (msg: MediaServerMessage) => void): () => void {
    this.mediaListeners.add(cb);
    return () => {
      this.mediaListeners.delete(cb);
    };
  }

  sendMediaOffer(offer: string): void {
    this.enqueue(JSON.stringify({ type: 'media_offer', offer }));
  }

  sendMediaIce(candidate: string): void {
    this.enqueue(JSON.stringify({ type: 'media_ice', candidate }));
  }

  isOpen(): boolean {
    return this.opened && !this.closed;
  }

  listChannels(): void {
    this.sendChannelFrame({ type: 'channels_list' });
  }

  createChannel(name: string, kind: ChannelKind): void {
    this.sendChannelFrame({ type: 'channel_create', name, kind });
  }

  joinChannel(channelId: string, inviteToken?: string): void {
    this.sendChannelFrame({
      type: 'channel_join',
      channel: channelId,
      invite_token: inviteToken,
    });
  }

  leaveChannel(channelId: string): void {
    this.sendChannelFrame({ type: 'channel_leave', channel: channelId });
  }

  deleteChannel(channelId: string): void {
    this.sendChannelFrame({ type: 'channel_delete', channel: channelId });
  }

  sendKey(down: boolean): void {
    if (!this.joined) {
      return;
    }
    this.enqueue(JSON.stringify({ type: 'key', down }));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    if (!this.left) {
      this.left = true;
      this.enqueue(JSON.stringify({ type: 'leave' }));
    }
    this.closed = true;
    this.socket.close();
    this.messageListeners.clear();
    this.keyListeners.clear();
    this.errorListeners.clear();
    this.channelListeners.clear();
    this.mediaListeners.clear();
    this.pending.length = 0;
  }

  private sendChannelFrame(frame: {
    readonly type: string;
    readonly [key: string]: unknown;
  }): void {
    this.enqueue(JSON.stringify(frame));
  }

  private enqueue(raw: string): void {
    if (this.closed) {
      return;
    }
    if (this.opened) {
      this.socket.send(raw);
    } else {
      this.pending.push(raw);
    }
  }

  private handleRaw(raw: unknown): void {
    if (typeof raw !== 'string') {
      console.warn('[signaling] ignored non-string frame', raw);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn('[signaling] ignored malformed JSON frame', raw);
      return;
    }
    const result = ServerMessageSchema.safeParse(parsed);
    if (!result.success) {
      console.warn('[signaling] ignored invalid server message', raw);
      return;
    }
    this.handleServerMessage(result.data);
  }

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'joined':
        this.joined = true;
        for (const peer of msg.peers) {
          this.emitMessage({ type: 'hello', peerId: peer });
        }
        break;
      case 'peer_joined':
        this.emitMessage({ type: 'hello', peerId: msg.peer });
        break;
      case 'peer_left':
        this.emitMessage({ type: 'bye', peerId: msg.peer });
        break;
      case 'signal': {
        const payload = SignalMessageSchema.safeParse(msg.payload);
        if (!payload.success) {
          console.warn('[signaling] ignored invalid signal payload', msg.payload);
          return;
        }
        this.emitMessage(payload.data);
        break;
      }
      case 'key':
        for (const cb of this.keyListeners) {
          cb(msg.peer, msg.down);
        }
        break;
      case 'error':
        for (const cb of this.errorListeners) {
          cb(msg.code, msg.message);
        }
        if (FATAL_ERROR_CODES.has(msg.code)) {
          this.socket.close();
        }
        break;
      case 'ice_servers':
      case 'media_answer':
      case 'media_ice':
        for (const cb of this.mediaListeners) {
          cb(msg);
        }
        break;
      case 'channels':
      case 'channel_created':
      case 'channel_joined':
      case 'channel_left':
      case 'channel_deleted':
        this.emitChannelMessage(msg);
        break;
      default:
        assertNever(msg);
    }
  }

  private emitMessage(msg: SignalMessage): void {
    for (const cb of this.messageListeners) {
      cb(msg);
    }
  }

  private emitChannelMessage(msg: ChannelServerMessage): void {
    for (const cb of this.channelListeners) {
      cb(msg);
    }
  }
}
