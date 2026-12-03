import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelControl } from '../lib/transport/types';
import type { ChannelServerMessage, ChannelSummary } from '../models/channel';
import {
  clampVolume,
  effectiveGain,
  useChannelsStore,
} from '../viewmodels/useChannels';

interface FakeTransport extends ChannelControl {
  readonly sent: unknown[];
  emit(msg: ChannelServerMessage): void;
  fail(code: string, message: string): void;
}

function createFakeTransport(open = true): FakeTransport {
  const sent: unknown[] = [];
  const channelListeners = new Set<(msg: ChannelServerMessage) => void>();
  const errorListeners = new Set<(code: string, message: string) => void>();
  return {
    sent,
    isOpen: () => open,
    listChannels: () => {
      sent.push({ type: 'channels_list' });
    },
    createChannel: (name, kind) => {
      sent.push({ type: 'channel_create', name, kind });
    },
    joinChannel: (channel, inviteToken) => {
      sent.push(
        inviteToken === undefined
          ? { type: 'channel_join', channel }
          : { type: 'channel_join', channel, invite_token: inviteToken },
      );
    },
    leaveChannel: (channel) => {
      sent.push({ type: 'channel_leave', channel });
    },
    deleteChannel: (channel) => {
      sent.push({ type: 'channel_delete', channel });
    },
    onChannelMessage: (cb) => {
      channelListeners.add(cb);
      return () => {
        channelListeners.delete(cb);
      };
    },
    onError: (cb) => {
      errorListeners.add(cb);
      return () => {
        errorListeners.delete(cb);
      };
    },
    emit: (msg) => {
      for (const cb of channelListeners) {
        cb(msg);
      }
    },
    fail: (code, message) => {
      for (const cb of errorListeners) {
        cb(code, message);
      }
    },
  };
}

const summary: ChannelSummary = {
  id: 'ch-1',
  name: 'dispatch',
  kind: 'public',
  owner: 'peer-a',
  member_count: 3,
};

const privateSummary: ChannelSummary = {
  id: 'ch-2',
  name: 'tactical',
  kind: 'private',
  owner: 'peer-a',
  member_count: 1,
};

const state = () => useChannelsStore.getState();

function resetStore(): void {
  useChannelsStore.setState({
    channels: [],
    currentChannelId: null,
    error: null,
    lastInviteToken: null,
    volumes: {},
    mutedChannels: {},
    muteAllButMe: false,
  });
}

let detach: (() => void) | null = null;

afterEach(() => {
  detach?.();
  detach = null;
  resetStore();
});

describe('useChannels actions', () => {
  it('sends channels_list when attached and open', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    state().list();
    expect(fake.sent).toEqual([{ type: 'channels_list' }]);
    expect(state().error).toBeNull();
  });

  it('sends create, join, leave and delete frames', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    state().create('  dispatch  ', 'private');
    state().join('ch-2', 'tok');
    state().leave('ch-2');
    state().delete('ch-2');
    expect(fake.sent).toEqual([
      { type: 'channel_create', name: 'dispatch', kind: 'private' },
      { type: 'channel_join', channel: 'ch-2', invite_token: 'tok' },
      { type: 'channel_leave', channel: 'ch-2' },
      { type: 'channel_delete', channel: 'ch-2' },
    ]);
  });

  it('surfaces an error when no transport is attached', () => {
    state().list();
    expect(state().error).toMatch(/Not connected/);
  });

  it('surfaces an error when the socket is closed', () => {
    const fake = createFakeTransport(false);
    detach = state().attachTransport(fake);
    state().create('dispatch', 'public');
    expect(fake.sent).toEqual([]);
    expect(state().error).toMatch(/closed/);
  });

  it('surfaces an error when the transport lacks the method', () => {
    detach = state().attachTransport({ isOpen: () => true });
    state().list();
    expect(state().error).toMatch(/not available/);
  });

  it('rejects an empty channel name locally', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    state().create('   ', 'public');
    expect(fake.sent).toEqual([]);
    expect(state().error).toMatch(/name is required/);
  });

  it('applies pushed channel frames to the store', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    fake.emit({ type: 'channels', channels: [summary] });
    expect(state().channels).toEqual([summary]);
    fake.emit({ type: 'channel_created', channel: privateSummary, invite_token: 'tok' });
    expect(state().channels).toHaveLength(2);
    expect(state().lastInviteToken).toBe('tok');
    fake.emit({ type: 'channel_joined', channel: privateSummary, members: ['peer-a'] });
    expect(state().currentChannelId).toBe('ch-2');
    fake.emit({ type: 'channel_left', channel: 'ch-2' });
    expect(state().currentChannelId).toBeNull();
    fake.emit({ type: 'channel_deleted', channel: 'ch-2' });
    expect(state().channels.map((channel) => channel.id)).toEqual(['ch-1']);
  });

  it('upserts an existing channel instead of duplicating it', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    fake.emit({ type: 'channels', channels: [summary] });
    fake.emit({
      type: 'channel_joined',
      channel: { ...summary, member_count: 4 },
      members: ['peer-a'],
    });
    expect(state().channels).toEqual([{ ...summary, member_count: 4 }]);
  });

  it('maps channel error codes to readable messages', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    fake.fail('not_owner', 'raw');
    expect(state().error).toBe('Only the channel owner can do that.');
    fake.fail('channel_exists', 'raw');
    expect(state().error).toBe('A channel with that name already exists.');
    fake.fail('media_unavailable', 'raw');
    expect(state().error).toBe('Media is unavailable for this channel.');
    fake.fail('weird_code', 'server said no');
    expect(state().error).toBe('server said no');
  });

  it('stops receiving frames after detach', () => {
    const fake = createFakeTransport();
    const release = state().attachTransport(fake);
    release();
    fake.emit({ type: 'channels', channels: [summary] });
    expect(state().channels).toEqual([]);
  });

  it('clears the invite token on request', () => {
    const fake = createFakeTransport();
    detach = state().attachTransport(fake);
    fake.emit({ type: 'channel_created', channel: privateSummary, invite_token: 'tok' });
    expect(state().lastInviteToken).toBe('tok');
    state().clearInviteToken();
    expect(state().lastInviteToken).toBeNull();
  });
});

describe('channel volume and mute rules', () => {
  it('starts with full-volume, unmuted defaults', () => {
    resetStore();
    const current = state();
    expect(current.volumes).toEqual({});
    expect(current.mutedChannels).toEqual({});
    expect(current.muteAllButMe).toBe(false);
  });

  it('clamps volume into 0..1 with a default of 1', () => {
    expect(clampVolume(-2)).toBe(0);
    expect(clampVolume(2)).toBe(1);
    expect(clampVolume(0.4)).toBe(0.4);
    expect(clampVolume(Number.NaN)).toBe(1);
    expect(clampVolume(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('defaults to full gain for an unknown channel', () => {
    expect(
      effectiveGain({
        channelId: 'ch-x',
        currentChannelId: null,
        volumes: {},
        mutedChannels: {},
        muteAllButMe: false,
      }),
    ).toBe(1);
  });

  it('clamps stored volume through setChannelVolume', () => {
    state().setChannelVolume('ch-1', 5);
    expect(state().volumes['ch-1']).toBe(1);
    state().setChannelVolume('ch-1', -1);
    expect(state().volumes['ch-1']).toBe(0);
  });

  it('returns zero gain for an explicitly muted channel', () => {
    state().setChannelVolume('ch-1', 0.7);
    state().toggleMuteChannel('ch-1');
    expect(state().mutedChannels['ch-1']).toBe(true);
    const current = state();
    expect(
      effectiveGain({
        channelId: 'ch-1',
        currentChannelId: 'ch-1',
        volumes: current.volumes,
        mutedChannels: current.mutedChannels,
        muteAllButMe: false,
      }),
    ).toBe(0);
    state().toggleMuteChannel('ch-1');
    expect(state().mutedChannels['ch-1']).toBe(false);
  });

  it('mute all but me silences every other channel only', () => {
    state().setChannelVolume('ch-1', 0.8);
    state().setChannelVolume('ch-2', 0.6);
    state().toggleMuteAllButMe();
    const current = state();
    const gainFor = (channelId: string): number =>
      effectiveGain({
        channelId,
        currentChannelId: 'ch-1',
        volumes: current.volumes,
        mutedChannels: current.mutedChannels,
        muteAllButMe: current.muteAllButMe,
      });
    expect(gainFor('ch-1')).toBe(0.8);
    expect(gainFor('ch-2')).toBe(0);
    expect(gainFor('ch-3')).toBe(0);
  });

  it('silences every channel when mute all but me is on with no current channel', () => {
    state().setChannelVolume('ch-1', 0.8);
    state().toggleMuteAllButMe();
    const current = state();
    expect(
      effectiveGain({
        channelId: 'ch-1',
        currentChannelId: null,
        volumes: current.volumes,
        mutedChannels: current.mutedChannels,
        muteAllButMe: current.muteAllButMe,
      }),
    ).toBe(0);
  });
});
