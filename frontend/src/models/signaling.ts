/**
 * Server -> client signaling wire models (per AGENTS.md MVVM: Model layer).
 *
 * The Rust signaling server sends JSON text frames over WebSocket. Every
 * inbound frame is parsed with `ServerMessageSchema` at the transport boundary
 * before any of it reaches the ViewModel, so malformed or hostile payloads are
 * discarded instead of being trusted.
 */
import { z } from 'zod';

/** A `signal` frame carries an opaque SignalMessage record from another peer. */
export const SignalPayloadSchema = z.record(z.string(), z.unknown());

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
]);

export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type SignalPayload = z.infer<typeof SignalPayloadSchema>;
