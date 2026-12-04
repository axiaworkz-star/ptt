/**
 * Channel ViewModel (per AGENTS.md MVVM: ViewModel layer).
 *
 * Owns the channel list pushed over signaling plus local-only audio mix state.
 * No JSX here; the View consumes `useChannels()`. The store is module-scoped
 * and touches no browser API at import time, so it loads in Node tests.
 */
import { create } from 'zustand';
import type {
  ChannelKind,
  ChannelServerMessage,
  ChannelSummary,
} from '../models/channel';
import type { ChannelControl } from '../lib/transport/types';

export interface ChannelViewModel {
  readonly channels: readonly ChannelSummary[];
  readonly currentChannelId: string | null;
  readonly error: string | null;
  readonly lastInviteToken: string | null;
  readonly volumes: Readonly<Record<string, number>>;
  readonly mutedChannels: Readonly<Record<string, boolean>>;
  readonly muteAllButMe: boolean;
  attachTransport(control: ChannelControl): () => void;
  list(): void;
  create(name: string, kind: ChannelKind): void;
  join(channelId: string, inviteToken?: string): void;
  leave(channelId: string): void;
  delete(channelId: string): void;
  setChannelVolume(channelId: string, volume: number): void;
  toggleMuteChannel(channelId: string): void;
  toggleMuteAllButMe(): void;
  clearInviteToken(): void;
  clearError(): void;
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.min(1, Math.max(0, value));
}

const CHANNELS_STORAGE_KEY = 'ptt.channels.v1';

interface PersistedMix {
  volumes: Record<string, number>;
  mutedChannels: Record<string, boolean>;
  muteAllButMe: boolean;
}

const channelMemoryFallback = new Map<string, string>();

function readChannelsRaw(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const value = localStorage.getItem(CHANNELS_STORAGE_KEY);
      if (value !== null) {
        return value;
      }
    }
  } catch {
    // Fall through to the in-memory copy when storage is blocked.
  }
  return channelMemoryFallback.get(CHANNELS_STORAGE_KEY) ?? null;
}

function writeChannelsRaw(value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CHANNELS_STORAGE_KEY, value);
      return;
    }
  } catch {
    // Fall through to the in-memory copy when storage is full/unavailable.
  }
  channelMemoryFallback.set(CHANNELS_STORAGE_KEY, value);
}

function sanitizeVolumes(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (typeof raw !== 'object' || raw === null) {
    return result;
  }
  for (const [channelId, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[channelId] = clampVolume(value);
    }
  }
  return result;
}

function sanitizeMutes(raw: unknown): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (typeof raw !== 'object' || raw === null) {
    return result;
  }
  for (const [channelId, value] of Object.entries(raw)) {
    if (typeof value === 'boolean') {
      result[channelId] = value;
    }
  }
  return result;
}

function hydratePersistedMix(): PersistedMix {
  const empty: PersistedMix = {
    volumes: {},
    mutedChannels: {},
    muteAllButMe: false,
  };
  const raw = readChannelsRaw();
  if (raw === null) {
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return empty;
  }
  const record = parsed as Record<string, unknown>;
  return {
    volumes: sanitizeVolumes(record.volumes),
    mutedChannels: sanitizeMutes(record.mutedChannels),
    muteAllButMe: record.muteAllButMe === true,
  };
}

function persistMix(): void {
  const { volumes, mutedChannels, muteAllButMe } = useChannelsStore.getState();
  const payload: PersistedMix = { volumes, mutedChannels, muteAllButMe };
  writeChannelsRaw(JSON.stringify(payload));
}

export interface ChannelGainInput {
  readonly channelId: string;
  readonly currentChannelId: string | null;
  readonly volumes: Readonly<Record<string, number>>;
  readonly mutedChannels: Readonly<Record<string, boolean>>;
  readonly muteAllButMe: boolean;
}

export function effectiveGain(input: ChannelGainInput): number {
  const { channelId, currentChannelId, volumes, mutedChannels, muteAllButMe } =
    input;
  if (mutedChannels[channelId] === true) {
    return 0;
  }
  if (muteAllButMe && channelId !== currentChannelId) {
    return 0;
  }
  return clampVolume(volumes[channelId] ?? 1);
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  not_member: 'You are not a member of this channel.',
  channel_not_found: 'Channel not found.',
  channel_exists: 'A channel with that name already exists.',
  forbidden: 'You do not have permission to do that.',
  not_owner: 'Only the channel owner can do that.',
  media_unavailable: 'Media is unavailable for this channel.',
};

export function channelErrorMessage(code: string, message: string): string {
  return ERROR_MESSAGES[code] ?? message;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled channel message: ${JSON.stringify(value)}`);
}

function upsert(
  channels: readonly ChannelSummary[],
  channel: ChannelSummary,
): readonly ChannelSummary[] {
  const index = channels.findIndex((item) => item.id === channel.id);
  if (index === -1) {
    return [...channels, channel];
  }
  const next = channels.slice();
  next[index] = channel;
  return next;
}

let control: ChannelControl | null = null;
let detachMessages: (() => void) | null = null;
let detachErrors: (() => void) | null = null;

function requireControl(method: keyof ChannelControl): ChannelControl | null {
  if (control === null) {
    useChannelsStore.setState({
      error: 'Not connected. Connect to a channel before managing channels.',
    });
    return null;
  }
  if (control.isOpen !== undefined && !control.isOpen()) {
    useChannelsStore.setState({
      error: 'Connection is closed. Reconnect before managing channels.',
    });
    return null;
  }
  if (typeof control[method] !== 'function') {
    useChannelsStore.setState({
      error: 'Channel management is not available on this connection.',
    });
    return null;
  }
  return control;
}

function handleChannelMessage(msg: ChannelServerMessage): void {
  switch (msg.type) {
    case 'channels':
      useChannelsStore.setState({ channels: msg.channels, error: null });
      break;
    case 'channel_created':
      useChannelsStore.setState((state) => ({
        channels: upsert(state.channels, msg.channel),
        lastInviteToken: msg.invite_token ?? null,
        error: null,
      }));
      break;
    case 'channel_joined':
      useChannelsStore.setState((state) => ({
        channels: upsert(state.channels, msg.channel),
        currentChannelId: msg.channel.id,
        error: null,
      }));
      break;
    case 'channel_left':
      useChannelsStore.setState((state) => ({
        currentChannelId:
          state.currentChannelId === msg.channel ? null : state.currentChannelId,
        error: null,
      }));
      break;
    case 'channel_deleted':
      useChannelsStore.setState((state) => ({
        channels: state.channels.filter((item) => item.id !== msg.channel),
        currentChannelId:
          state.currentChannelId === msg.channel ? null : state.currentChannelId,
        error: null,
      }));
      break;
    default:
      assertNever(msg);
  }
}

const attachTransport = (next: ChannelControl): (() => void) => {
  detachMessages?.();
  detachErrors?.();
  control = next;
  detachMessages = next.onChannelMessage?.(handleChannelMessage) ?? null;
  detachErrors =
    next.onError?.((code, message) => {
      useChannelsStore.setState({ error: channelErrorMessage(code, message) });
    }) ?? null;
  return () => {
    if (control !== next) {
      return;
    }
    detachMessages?.();
    detachErrors?.();
    detachMessages = null;
    detachErrors = null;
    control = null;
  };
};

const list = (): void => {
  const active = requireControl('listChannels');
  if (active === null) {
    return;
  }
  useChannelsStore.setState({ error: null });
  active.listChannels?.();
};

const createChannelAction = (name: string, kind: ChannelKind): void => {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    useChannelsStore.setState({ error: 'Channel name is required.' });
    return;
  }
  const active = requireControl('createChannel');
  if (active === null) {
    return;
  }
  useChannelsStore.setState({ error: null });
  active.createChannel?.(trimmed, kind);
};

const join = (channelId: string, inviteToken?: string): void => {
  const trimmed = channelId.trim();
  if (trimmed.length === 0) {
    useChannelsStore.setState({ error: 'Select a channel to join.' });
    return;
  }
  const active = requireControl('joinChannel');
  if (active === null) {
    return;
  }
  useChannelsStore.setState({ error: null });
  active.joinChannel?.(trimmed, inviteToken);
};

const leave = (channelId: string): void => {
  const active = requireControl('leaveChannel');
  if (active === null) {
    return;
  }
  useChannelsStore.setState({ error: null });
  active.leaveChannel?.(channelId);
};

const removeChannel = (channelId: string): void => {
  const active = requireControl('deleteChannel');
  if (active === null) {
    return;
  }
  useChannelsStore.setState({ error: null });
  active.deleteChannel?.(channelId);
};

const setChannelVolume = (channelId: string, volume: number): void => {
  useChannelsStore.setState((state) => ({
    volumes: { ...state.volumes, [channelId]: clampVolume(volume) },
  }));
  persistMix();
};

const toggleMuteChannel = (channelId: string): void => {
  useChannelsStore.setState((state) => ({
    mutedChannels: {
      ...state.mutedChannels,
      [channelId]: state.mutedChannels[channelId] !== true,
    },
  }));
  persistMix();
};

const toggleMuteAllButMe = (): void => {
  useChannelsStore.setState((state) => ({ muteAllButMe: !state.muteAllButMe }));
  persistMix();
};

export const useChannelsStore = create<ChannelViewModel>()(() => ({
  channels: [],
  currentChannelId: null,
  error: null,
  lastInviteToken: null,
  ...hydratePersistedMix(),
  attachTransport,
  list,
  create: createChannelAction,
  join,
  leave,
  delete: removeChannel,
  setChannelVolume,
  toggleMuteChannel,
  toggleMuteAllButMe,
  clearInviteToken: () => useChannelsStore.setState({ lastInviteToken: null }),
  clearError: () => useChannelsStore.setState({ error: null }),
}));

export function useChannels(): ChannelViewModel {
  return useChannelsStore();
}
