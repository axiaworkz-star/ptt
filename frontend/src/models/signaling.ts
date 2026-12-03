/**
 * Server -> client signaling wire models (per AGENTS.md MVVM: Model layer).
 *
 * The Rust signaling server sends JSON text frames over WebSocket. Every
 * inbound frame is parsed with `ServerMessageSchema` at the transport boundary
 * before any of it reaches the ViewModel, so malformed or hostile payloads are
 * discarded instead of being trusted.
 */
import { z } from 'zod';
import {
  ChannelCreatedMessageSchema,
  ChannelDeletedMessageSchema,
  ChannelJoinedMessageSchema,
  ChannelLeftMessageSchema,
  ChannelsMessageSchema,
} from './channel';
import type { ChannelKind } from './channel';

/** A `signal` frame carries an opaque SignalMessage record from another peer. */
export const SignalPayloadSchema = z.record(z.string(), z.unknown());

export const IceServerSchema = z.object({
  urls: z.array(z.string().min(1)).min(1),
  username: z.string(),
  credential: z.string(),
});
export type IceServer = z.infer<typeof IceServerSchema>;

export const IceServersMessageSchema = z.object({
  type: z.literal('ice_servers'),
  servers: z.array(IceServerSchema),
});

export const MediaAnswerMessageSchema = z.object({
  type: z.literal('media_answer'),
  answer: z.string().min(1),
});

export const MediaIceMessageSchema = z.object({
  type: z.literal('media_ice'),
  candidate: z.string().min(1),
});

export const MediaServerMessageSchema = z.discriminatedUnion('type', [
  IceServersMessageSchema,
  MediaAnswerMessageSchema,
  MediaIceMessageSchema,
]);
export type MediaServerMessage = z.infer<typeof MediaServerMessageSchema>;

export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('joined'),
    channel: z.string(),
    peer: z.string(),
    peers: z.array(z.string()),
  }),
  z.object({
    type: z.literal('peer_joined'),
    peer: z.string(),
  }),
  z.object({
    type: z.literal('peer_left'),
    peer: z.string(),
  }),
  z.object({
    type: z.literal('signal'),
    from: z.string(),
    payload: SignalPayloadSchema,
  }),
  z.object({
    type: z.literal('key'),
    peer: z.string(),
    down: z.boolean(),
  }),
  z.object({
    type: z.literal('error'),
    code: z.string(),
    message: z.string(),
  }),
  IceServersMessageSchema,
  MediaAnswerMessageSchema,
  MediaIceMessageSchema,
  ChannelsMessageSchema,
  ChannelCreatedMessageSchema,
  ChannelJoinedMessageSchema,
  ChannelLeftMessageSchema,
  ChannelDeletedMessageSchema,
]);

export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type SignalPayload = z.infer<typeof SignalPayloadSchema>;

/**
 * Client -> server channel frames. These are constructed locally, so they are
 * typed rather than parsed; the server validates them again with serde.
 */
export type ChannelClientMessage =
  | { type: 'channels_list' }
  | { type: 'channel_create'; name: string; kind: ChannelKind }
  | { type: 'channel_join'; channel: string; invite_token?: string }
  | { type: 'channel_leave'; channel: string }
  | { type: 'channel_delete'; channel: string };

export type MediaClientMessage =
  | { type: 'media_offer'; offer: string }
  | { type: 'media_ice'; candidate: string };
