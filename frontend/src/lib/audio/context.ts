/**
 * Lazy Web Audio context singleton. Nothing is constructed at import time so
 * the module stays safe to import in Node (unit tests) and during SSR.
 */
import { AudioUnsupportedError } from './errors';

let context: AudioContext | null = null;

/** Return the shared low-latency AudioContext, creating it on first use. */
export function getAudioContext(): AudioContext {
  if (context !== null) {
    return context;
  }
  if (typeof window === 'undefined' || typeof window.AudioContext !== 'function') {
    throw new AudioUnsupportedError(
      'Web Audio API is not available in this environment.',
    );
  }
  context = new window.AudioContext({ latencyHint: 'interactive' });
  return context;
}

/**
 * Resume the context from a user gesture. Idempotent: a running context is
 * left untouched, so repeated PTT presses do not schedule redundant resumes.
 */
export async function resumeAudioContext(): Promise<void> {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
}
