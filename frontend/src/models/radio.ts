/**
 * Domain models + Zod validation (per AGENTS.md MVVM: Model layer).
 *
 * Phase 1 extends the Phase 0 user/channel models with the connection, PTT,
 * transport and signaling wire types used by the browser-only audio core.
 * All untrusted signaling payloads are parsed with Zod at the boundary.
 */
import { z } from 'zod';

export interface User {
  id: string;
  username: string;
  display_name: string;
}

export const UserSchema = z.object({
  id: z.string(),
  username: z.string().min(3).max(32),
  display_name: z.string().min(1).max(64),
});

export interface Channel {
  id: string;
  name: string;
  kind: 'public' | 'private';
}

export const ChannelSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(64),
  kind: z.enum(['public', 'private']),
});

/** Lifecycle of the media transport, surfaced to the View via `useRadio()`. */
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'error';

/** State of the push-to-talk gate (pure reducer input/output). */
export type PttState = 'idle' | 'transmitting';

/** Which transport implementation produced the media session. */
export type TransportKind = 'local' | 'webrtc' | 'sfu';

/**
 * `RTCIceCandidateInit` fields, validated at the signaling boundary.
 * Structurally compatible with the DOM `RTCIceCandidateInit` interface.
 */
export const IceCandidateSchema = z.object({
  candidate: z.string().optional(),
  sdpMid: z.string().nullish(),
  sdpMLineIndex: z.number().nullish(),
  usernameFragment: z.string().nullish(),
});

/**
 * Wire protocol shared by every signaling implementation. Phase 1 uses
 * BroadcastChannel; Phase 2 swaps in the Rust WebSocket server without
 * changing this schema.
 */
export const SignalMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), peerId: z.string().min(1) }),
  z.object({ type: z.literal('offer'), sdp: z.string().min(1) }),
  z.object({ type: z.literal('answer'), sdp: z.string().min(1) }),
  z.object({ type: z.literal('ice'), candidate: IceCandidateSchema }),
  z.object({ type: z.literal('bye'), peerId: z.string().min(1) }),
]);

export type SignalMessage = z.infer<typeof SignalMessageSchema>;
