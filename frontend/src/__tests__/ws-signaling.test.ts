import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketSignaling } from '../lib/transport/ws-signaling';
import type {
  WebSocketEvent,
  WebSocketLike,
  WebSocketSignalingOptions,
} from '../lib/transport/ws-signaling';
import type { SignalMessage } from '../models/radio';

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<
    string,
    Set<(event: WebSocketEvent) => void>
  >();

  constructor(url: string) {
    this.url = url;
  }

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
    this.dispatch('close', { type: 'close' });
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
  received: SignalMessage[];
}

function createHarness(
  overrides: Partial<WebSocketSignalingOptions> = {},
): Harness {
  const socket = new FakeWebSocket('ws://test/ws');
  const signaling = new WebSocketSignaling({
    channelId: 'ch-1',
    peerId: 'peer-me',
    ...overrides,
    socketFactory: () => socket,
  });
  const received: SignalMessage[] = [];
  signaling.onMessage((msg) => {
    received.push(msg);
  });
  return { socket, signaling, received };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WebSocketSignaling', () => {
  it('sends join on open', () => {
    const { socket, signaling } = createHarness({ channelToken: 'secret' });
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(frames(socket)).toEqual([
      {
        type: 'join',
        channel: 'ch-1',
        peer: 'peer-me',
        channelToken: 'secret',
      },
    ]);
    signaling.close();
  });

  it('includes inviteToken in the join frame when provided', () => {
    const { socket, signaling } = createHarness({ inviteToken: 'inv-123' });
    socket.open();
    expect(frames(socket)).toEqual([
      {
        type: 'join',
        channel: 'ch-1',
        peer: 'peer-me',
        inviteToken: 'inv-123',
      },
    ]);
    signaling.close();
  });

  it('omits inviteToken from the join frame when not provided', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    const first = frames(socket)[0];
    expect(first).toEqual({ type: 'join', channel: 'ch-1', peer: 'peer-me' });
    expect(first).not.toHaveProperty('inviteToken');
    signaling.close();
  });

  it('sends hello instead of join when no channel is given', () => {
    const { socket, signaling } = createHarness({ channelId: undefined });
    socket.open();
    expect(frames(socket)).toEqual([{ type: 'hello', peer: 'peer-me' }]);
    signaling.close();
  });

  it('queues channel frames until the socket opens', () => {
    const { socket, signaling } = createHarness({ channelId: undefined });
    signaling.listChannels();
    signaling.createChannel('dispatch', 'public');
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(frames(socket)).toEqual([
      { type: 'hello', peer: 'peer-me' },
      { type: 'channels_list' },
      { type: 'channel_create', name: 'dispatch', kind: 'public' },
    ]);
    signaling.close();
  });

  it('flushes messages queued before open', () => {
    const { socket, signaling } = createHarness();
    signaling.send({ type: 'offer', sdp: 'v=0' });
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'signal', to: null, payload: { type: 'offer', sdp: 'v=0' } },
    ]);
    signaling.close();
  });

  it('emits hello for every peer in joined', () => {
    const { socket, signaling, received } = createHarness();
    socket.message(
      JSON.stringify({
        type: 'joined',
        channel: 'ch-1',
        peer: 'peer-me',
        peers: ['peer-a', 'peer-b'],
      }),
    );
    expect(received).toEqual([
      { type: 'hello', peerId: 'peer-a' },
      { type: 'hello', peerId: 'peer-b' },
    ]);
    signaling.close();
  });

  it('emits hello on peer_joined', () => {
    const { socket, signaling, received } = createHarness();
    socket.message(JSON.stringify({ type: 'peer_joined', peer: 'peer-a' }));
    expect(received).toEqual([{ type: 'hello', peerId: 'peer-a' }]);
    signaling.close();
  });

  it('emits bye on peer_left', () => {
    const { socket, signaling, received } = createHarness();
    socket.message(JSON.stringify({ type: 'peer_left', peer: 'peer-a' }));
    expect(received).toEqual([{ type: 'bye', peerId: 'peer-a' }]);
    signaling.close();
  });

  it('emits the payload of a signal frame', () => {
    const { socket, signaling, received } = createHarness();
    socket.message(
      JSON.stringify({
        type: 'signal',
        from: 'peer-a',
        payload: { type: 'answer', sdp: 'v=0' },
      }),
    );
    expect(received).toEqual([{ type: 'answer', sdp: 'v=0' }]);
    signaling.close();
  });

  it('wraps offer, answer and ice in signal frames', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    signaling.send({ type: 'offer', sdp: 'o' });
    signaling.send({ type: 'answer', sdp: 'a' });
    signaling.send({ type: 'ice', candidate: { candidate: 'c' } });
    expect(frames(socket).slice(1)).toEqual([
      { type: 'signal', to: null, payload: { type: 'offer', sdp: 'o' } },
      { type: 'signal', to: null, payload: { type: 'answer', sdp: 'a' } },
      {
        type: 'signal',
        to: null,
        payload: { type: 'ice', candidate: { candidate: 'c' } },
      },
    ]);
    signaling.close();
  });

  it('sends leave once for bye', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    signaling.send({ type: 'bye', peerId: 'peer-me' });
    signaling.send({ type: 'bye', peerId: 'peer-me' });
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'leave' },
    ]);
    signaling.close();
  });

  it('sends leave and closes the socket on close', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    signaling.close();
    expect(socket.closed).toBe(true);
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'leave' },
    ]);
  });

  it('sends key frames only after joining', () => {
    const { socket, signaling } = createHarness();
    socket.open();
    signaling.sendKey(true);
    socket.message(
      JSON.stringify({
        type: 'joined',
        channel: 'ch-1',
        peer: 'peer-me',
        peers: [],
      }),
    );
    signaling.sendKey(true);
    signaling.sendKey(false);
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'key', down: true },
      { type: 'key', down: false },
    ]);
    signaling.close();
  });

  it('dispatches key frames to key listeners', () => {
    const { socket, signaling } = createHarness();
    const keys: Array<[string, boolean]> = [];
    signaling.onKey((peer, down) => {
      keys.push([peer, down]);
    });
    socket.message(JSON.stringify({ type: 'key', peer: 'peer-a', down: true }));
    expect(keys).toEqual([['peer-a', true]]);
    signaling.close();
  });

  it('reports errors and closes on fatal codes', () => {
    const { socket, signaling } = createHarness();
    const errors: Array<[string, string]> = [];
    signaling.onError((code, message) => {
      errors.push([code, message]);
    });
    socket.message(
      JSON.stringify({ type: 'error', code: 'auth_failed', message: 'nope' }),
    );
    expect(errors).toEqual([['auth_failed', 'nope']]);
    expect(socket.closed).toBe(true);
    signaling.close();
  });

  it('ignores invalid frames without throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, signaling, received } = createHarness();
    socket.message('{not json');
    socket.message(JSON.stringify({ type: 'unknown' }));
    socket.message(
      JSON.stringify({ type: 'signal', from: 'peer-a', payload: { nope: true } }),
    );
    expect(received).toEqual([]);
    expect(warn).toHaveBeenCalled();
    signaling.close();
  });

  it('appends an encoded token to a URL with a query string', () => {
    let url = '';
    const signaling = new WebSocketSignaling({
      channelId: 'ch-1',
      peerId: 'peer-me',
      url: 'ws://host/ws?x=1',
      token: 'a b&c',
      socketFactory: (u) => {
        url = u;
        return new FakeWebSocket(u);
      },
    });
    expect(url).toBe('ws://host/ws?x=1&token=a%20b%26c');
    signaling.close();
  });

  it('uses the default URL when none is configured', () => {
    let url = '';
    const signaling = new WebSocketSignaling({
      channelId: 'ch-1',
      peerId: 'peer-me',
      socketFactory: (u) => {
        url = u;
        return new FakeWebSocket(u);
      },
    });
    expect(url).toBe('ws://127.0.0.1:8443/ws');
    signaling.close();
  });
});
