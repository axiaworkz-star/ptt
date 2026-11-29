/**
 * Domain models + Zod validation (per AGENTS.md MVVM: Model layer).
 * Phase 0 stub — extended as the server protocol settles in Phase 2.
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
