import { describe, expect, it } from 'vitest';
import {
  ChannelCreatedMessageSchema,
  ChannelDeletedMessageSchema,
  ChannelJoinedMessageSchema,
  ChannelKindSchema,
  ChannelLeftMessageSchema,
  ChannelsMessageSchema,
  ChannelServerMessageSchema,
  ChannelSummarySchema,
  parseChannelServerMessage,
} from '../models/channel';
import { ServerMessageSchema } from '../models/signaling';

const summary = {
  id: 'ch-1',
  name: 'dispatch',
  kind: 'public',
  owner: 'peer-a',
  member_count: 3,
} as const;

describe('channel wire models', () => {
  it('accepts both channel kinds and rejects others', () => {
    expect(ChannelKindSchema.parse('public')).toBe('public');
    expect(ChannelKindSchema.parse('private')).toBe('private');
    expect(ChannelKindSchema.safeParse('secret').success).toBe(false);
  });

  it('parses a channel summary', () => {
    expect(ChannelSummarySchema.parse(summary)).toEqual(summary);
  });

  it('rejects malformed summaries', () => {
    expect(ChannelSummarySchema.safeParse({ ...summary, member_count: -1 }).success).toBe(false);
    expect(ChannelSummarySchema.safeParse({ ...summary, member_count: 1.5 }).success).toBe(false);
    expect(ChannelSummarySchema.safeParse({ ...summary, kind: 'secret' }).success).toBe(false);
    expect(ChannelSummarySchema.safeParse({ ...summary, owner: '' }).success).toBe(false);
  });

  it('strips unknown fields like the existing signaling models', () => {
    expect(ChannelSummarySchema.parse({ ...summary, invite_hash: 'hash' })).toEqual(summary);
  });

  it('parses every server message variant', () => {
    expect(ChannelsMessageSchema.parse({ type: 'channels', channels: [summary] })).toEqual({
      type: 'channels',
      channels: [summary],
    });
    expect(
      ChannelCreatedMessageSchema.parse({
        type: 'channel_created',
        channel: summary,
        invite_token: 'tok',
      }),
    ).toEqual({ type: 'channel_created', channel: summary, invite_token: 'tok' });
    expect(
      ChannelCreatedMessageSchema.parse({
        type: 'channel_created',
        channel: summary,
        invite_token: null,
      }),
    ).toEqual({ type: 'channel_created', channel: summary, invite_token: null });
    expect(
      ChannelJoinedMessageSchema.parse({
        type: 'channel_joined',
        channel: summary,
        members: ['peer-a', 'peer-b'],
      }),
    ).toEqual({ type: 'channel_joined', channel: summary, members: ['peer-a', 'peer-b'] });
    expect(ChannelLeftMessageSchema.parse({ type: 'channel_left', channel: 'ch-1' })).toEqual({
      type: 'channel_left',
      channel: 'ch-1',
    });
    expect(ChannelDeletedMessageSchema.parse({ type: 'channel_deleted', channel: 'ch-1' })).toEqual({
      type: 'channel_deleted',
      channel: 'ch-1',
    });
  });

  it('accepts channel frames in the main server union', () => {
    expect(ServerMessageSchema.safeParse({ type: 'channels', channels: [] }).success).toBe(true);
    expect(
      ServerMessageSchema.safeParse({ type: 'channel_created', channel: summary }).success,
    ).toBe(true);
  });

  it('parses the discriminated union', () => {
    expect(ChannelServerMessageSchema.safeParse({ type: 'channels', channels: [] }).success).toBe(true);
    expect(ChannelServerMessageSchema.safeParse({ type: 'unknown' }).success).toBe(false);
  });

  it('returns null for unknown types and malformed payloads', () => {
    expect(parseChannelServerMessage({ type: 'unknown' })).toBeNull();
    expect(parseChannelServerMessage({ type: 'channels', channels: 'nope' })).toBeNull();
    expect(parseChannelServerMessage(null)).toBeNull();
    expect(parseChannelServerMessage('channels')).toBeNull();
  });

  it('accepts a created channel without an invite token', () => {
    expect(parseChannelServerMessage({ type: 'channel_created', channel: summary })).toEqual({
      type: 'channel_created',
      channel: summary,
    });
  });
});
