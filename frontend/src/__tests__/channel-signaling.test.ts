import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketSignaling } from '../lib/transport/ws-signaling';
import type {
  WebSocketEvent,
  WebSocketLike,
} from '../lib/transport/ws-signaling';
import type { ChannelServerMessage } from '../models/channel';

class FakeSocket implements WebSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<
    string,
    Set<(event: WebSocketEvent) => void>
  >();

  addEventListener(type: string, listener: (event: WebSocketEvent) => void): void {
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

function harness() {
  const socket = new FakeSocket();
  const signaling = new WebSocketSignaling({
    channelId: 'ch-1',
    peerId: 'peer-me',
    socketFactory: () => socket,
  });
  return { socket, signaling };
}

function frames(socket: FakeSocket): unknown[] {
  return socket.sent.map((raw): unknown => JSON.parse(raw));
}

const summary = {
  id: 'ch-1',
  name: 'dispatch',
  kind: 'public',
  owner: 'peer-a',
  member_count: 3,
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WebSocketSignaling channel support', () => {
  it('sends the exact channel frames after open', () => {
    const { socket, signaling } = harness();
    socket.open();
    signaling.listChannels();
    signaling.createChannel('dispatch', 'private');
    signaling.joinChannel('ch-2', 'tok');
    signaling.leaveChannel('ch-2');
    signaling.deleteChannel('ch-2');
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'channels_list' },
      { type: 'channel_create', name: 'dispatch', kind: 'private' },
      { type: 'channel_join', channel: 'ch-2', invite_token: 'tok' },
      { type: 'channel_leave', channel: 'ch-2' },
      { type: 'channel_delete', channel: 'ch-2' },
    ]);
  });

  it('omits invite_token when joining without one', () => {
    const { socket, signaling } = harness();
    socket.open();
    signaling.joinChannel('ch-2');
    expect(frames(socket)[1]).toEqual({ type: 'channel_join', channel: 'ch-2' });
  });

  it('queues channel frames until open', () => {
    const { socket, signaling } = harness();
    signaling.listChannels();
    signaling.createChannel('dispatch', 'public');
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(frames(socket)).toEqual([
      { type: 'join', channel: 'ch-1', peer: 'peer-me' },
      { type: 'channels_list' },
      { type: 'channel_create', name: 'dispatch', kind: 'public' },
    ]);
  });

  it('reports socket openness', () => {
    const { socket, signaling } = harness();
    expect(signaling.isOpen()).toBe(false);
    socket.open();
    expect(signaling.isOpen()).toBe(true);
    signaling.close();
    expect(signaling.isOpen()).toBe(false);
  });

  it('dispatches validated channel frames to listeners', () => {
    const { socket, signaling } = harness();
    const received: ChannelServerMessage[] = [];
    signaling.onChannelMessage((msg) => {
      received.push(msg);
    });
    socket.message(JSON.stringify({ type: 'channels', channels: [summary] }));
    socket.message(
      JSON.stringify({ type: 'channel_created', channel: summary, invite_token: 'tok' }),
    );
    socket.message(
      JSON.stringify({ type: 'channel_joined', channel: summary, members: ['peer-a'] }),
    );
    socket.message(JSON.stringify({ type: 'channel_left', channel: 'ch-1' }));
    socket.message(JSON.stringify({ type: 'channel_deleted', channel: 'ch-1' }));
    expect(received).toEqual([
      { type: 'channels', channels: [summary] },
      { type: 'channel_created', channel: summary, invite_token: 'tok' },
      { type: 'channel_joined', channel: summary, members: ['peer-a'] },
      { type: 'channel_left', channel: 'ch-1' },
      { type: 'channel_deleted', channel: 'ch-1' },
    ]);
  });

  it('ignores invalid channel frames without throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, signaling } = harness();
    const received: ChannelServerMessage[] = [];
    signaling.onChannelMessage((msg) => {
      received.push(msg);
    });
    socket.message(JSON.stringify({ type: 'channel_created', channel: { id: 'x' } }));
    socket.message(JSON.stringify({ type: 'channel_unknown' }));
    expect(received).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });
});
