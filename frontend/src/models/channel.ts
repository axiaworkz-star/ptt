/**
 * Channel wire models (per AGENTS.md MVVM: Model layer).
 *
 * The signaling server pushes channel state over the same WebSocket used for
 * radio signaling. Every inbound frame is validated with Zod at the transport
 * boundary before it reaches a ViewModel, so malformed or hostile payloads are
 * discarded instead of being trusted.
 *
 * Plain `z.object` is used deliberately: like the existing signaling models,
 * unknown/extra fields are stripped rather than preserved or rejected.
 */
import { z } from 'zod';

/** Visibility of a channel. Private channels are joined with an invite token. */
export const ChannelKindSchema = z.enum(['public', 'private']);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

/**
 * Public channel description sent by the server. The server never includes
 * `invite_hash` or an invite token in a summary.
 */
export const ChannelSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(64),
  kind: ChannelKindSchema,
  owner: z.string().min(1),
  member_count: z.number().int().nonnegative(),
});
export type ChannelSummary = z.infer<typeof ChannelSummarySchema>;

/** Full channel list, sent in response to `channels_list`. */
export const ChannelsMessageSchema = z.object({
  type: z.literal('channels'),
  channels: z.array(ChannelSummarySchema),
});

/** Acknowledgement of `channel_create`; the token is only ever sent here. */
export const ChannelCreatedMessageSchema = z.object({
  type: z.literal('channel_created'),
  channel: ChannelSummarySchema,
  invite_token: z.string().optional(),
});

/** Acknowledgement of `channel_join`, including the current member ids. */
export const ChannelJoinedMessageSchema = z.object({
  type: z.literal('channel_joined'),
  channel: ChannelSummarySchema,
  members: z.array(z.string()),
});

/** Confirmation that the peer left a channel. */
export const ChannelLeftMessageSchema = z.object({
  type: z.literal('channel_left'),
  channel: z.string().min(1),
});

/** Broadcast that a channel was deleted. */
export const ChannelDeletedMessageSchema = z.object({
  type: z.literal('channel_deleted'),
  channel: z.string().min(1),
});

/** Every server -> client channel frame, discriminated by `type`. */
export const ChannelServerMessageSchema = z.discriminatedUnion('type', [
  ChannelsMessageSchema,
  ChannelCreatedMessageSchema,
  ChannelJoinedMessageSchema,
  ChannelLeftMessageSchema,
  ChannelDeletedMessageSchema,
]);
export type ChannelServerMessage = z.infer<typeof ChannelServerMessageSchema>;

/**
 * Safe boundary parser. Returns `null` for malformed payloads and for unknown
 * `type` values so the transport can ignore them rather than throw.
 */
export function parseChannelServerMessage(raw: unknown): ChannelServerMessage | null {
  const result = ChannelServerMessageSchema.safeParse(raw);
  return result.success ? result.data : null;
}
