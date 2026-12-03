import { describe, expect, it, vi } from 'vitest';
import { WebSocketSignaling } from '../lib/transport/ws-signaling';
import type {
  WebSocketEvent,
  WebSocketLike,
} from '../lib/transport/ws-signaling';
import type { SignalMessage } from '../models/radio';
import {
  IceServersMessageSchema,
  MediaAnswerMessageSchema,
  MediaIceMessageSchema,
  MediaServerMessageSchema,
  ServerMessageSchema,
} from '../models/signaling';
import type { MediaServerMessage } from '../models/signaling';

const iceServer = {
  urls: ['turn:127.0.0.1:3478'],
  username: 'alice',
  credential: 'secret',
};

describe('media signaling models', () => {
  it('parses a valid ice_servers frame', () => {
    const parsed = IceServersMessageSchema.parse({
      type: 'ice_servers',
      servers: [iceServer],
    });
    expect(parsed.servers).toEqual([iceServer]);
  });

  it('rejects malformed ice_servers frames', () => {
    expect(
      IceServersMessageSchema.safeParse({
        type: 'ice_servers',
        servers: [{ urls: [], username: 'alice', credential: 'secret' }],
      }).success,
    ).toBe(false);
    expect(
      IceServersMessageSchema.safeParse({
        type: 'ice_servers',
        servers: [{ urls: ['turn:x'], username: 'alice' }],
      }).success,
    ).toBe(false);
  });

  it('parses media_answer and media_ice frames', () => {
    expect(
      MediaAnswerMessageSchema.parse({ type: 'media_answer', answer: 'v=0' }),
    ).toEqual({ type: 'media_answer', answer: 'v=0' });
    expect(
      MediaIceMessageSchema.parse({
        type: 'media_ice',
        candidate: 'candidate:1',
      }),
    ).toEqual({ type: 'media_ice', candidate: 'candidate:1' });
  });

  it('rejects empty media payloads', () => {
    expect(
      MediaAnswerMessageSchema.safeParse({ type: 'media_answer', answer: '' })
        .success,
    ).toBe(false);
    expect(
      MediaIceMessageSchema.safeParse({ type: 'media_ice', candidate: '' })
        .success,
    ).toBe(false);
  });

  it('discriminates all media frames', () => {
    expect(
      MediaServerMessageSchema.parse({ type: 'ice_servers', servers: [] }),
    ).toEqual({ type: 'ice_servers', servers: [] });
    expect(
      MediaServerMessageSchema.safeParse({ type: 'media_answer' }).success,
    ).toBe(false);
  });

  it('accepts media frames alongside existing server frames', () => {
    expect(
      ServerMessageSchema.parse({
        type: 'ice_servers',
        servers: [iceServer],
      }),
    ).toEqual({ type: 'ice_servers', servers: [iceServer] });
    expect(
      ServerMessageSchema.parse({ type: 'media_answer', answer: 'v=0' }),
    ).toEqual({ type: 'media_answer', answer: 'v=0' });
    expect(
      ServerMessageSchema.parse({
        type: 'media_ice',
        candidate: 'candidate:1',
      }),
    ).toEqual({ type: 'media_ice', candidate: 'candidate:1' });
  });
});

class FakeWebSocket implements WebSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<
    string,
    Set<(event: WebSocketEvent) => void>
  >();

  addEventListener(
    type: string,
    listener: (event: WebSocketEvent) => void,
  ): void {
    const set =
      this.listeners.get(type) ?? new Set<(event: WebSocketEvent) => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.dispatch('open', { type: 'open' });
  }

  message(payload: unknown): void {
    this.dispatch('message', { type: 'message', data: payload });
  }

  private dispatch(type: string, event: WebSocketEvent): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function frames(socket: FakeWebSocket): unknown[] {
  return socket.sent.map((raw): unknown => JSON.parse(raw));
}

interface Harness {
  socket: FakeWebSocket;
  signaling: WebSocketSignaling;
  media: MediaServerMessage[];
}

function createHarness(): Harness {
  const socket = new FakeWebSocket();
  const signaling = new WebSocketSignaling({
    channelId: 'ch-1',
    peerId: 'peer-me',
    socketFactory: () => socket,
  });
  const media: MediaServerMessage[] = [];
  signaling.onMediaMessage((msg) => {
    media.push(msg);
  });
  return { socket, signaling, media };
}

describe('WebSocketSignaling media frames', () => {
  it('sends media_offer and media_ice frames', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    signaling.sendMediaOffer('offer-sdp');
    signaling.sendMediaIce('candidate:1');
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'media_offer', offer: 'offer-sdp' },
      { type: 'media_ice', candidate: 'candidate:1' },
    ]);
    signaling.close();
  });

  it('queues media frames before the socket opens', () => {
    const { socket, signaling } = createHarness();
    signaling.sendMediaOffer('offer-sdp');
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'media_offer', offer: 'offer-sdp' },
    ]);
    signaling.close();
  });

  it('dispatches media server frames to media listeners', () => {
    const { socket, signaling, media } = createHarness();
    socket.message(JSON.stringify({ type: 'ice_servers', servers: [iceServer] }));
    socket.message(JSON.stringify({ type: 'media_answer', answer: 'v=0' }));
    socket.message(
      JSON.stringify({ type: 'media_ice', candidate: 'candidate:1' }),
    );
    expect(media).toEqual([
      { type: 'ice_servers', servers: [iceServer] },
      { type: 'media_answer', answer: 'v=0' },
      { type: 'media_ice', candidate: 'candidate:1' },
    ]);
    signaling.close();
  });

  it('ignores malformed media frames without throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, signaling, media } = createHarness();
    socket.message(JSON.stringify({ type: 'ice_servers', servers: [{ urls: [] }] }));
    socket.message(JSON.stringify({ type: 'media_answer', answer: '' }));
    expect(media).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    signaling.close();
  });

  it('stops dispatching media frames after close', () => {
    const { socket, signaling, media } = createHarness();
    signaling.close();
    socket.message(JSON.stringify({ type: 'media_answer', answer: 'v=0' }));
    expect(media).toEqual([]);
  });

  it('does not route media frames to signal listeners', () => {
    const { socket, signaling } = createHarness();
    const signals: SignalMessage[] = [];
    signaling.onMessage((msg) => {
      signals.push(msg);
    });
    socket.message(JSON.stringify({ type: 'media_answer', answer: 'v=0' }));
    expect(signals).toEqual([]);
    signaling.close();
  });
});
