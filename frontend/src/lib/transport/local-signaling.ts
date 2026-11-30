import { SignalDecodeError, decodeSignal, encodeSignal } from './types';
import type { SignalingChannel, SignalMessage } from './types';

/** Thrown when BroadcastChannel is unavailable (e.g. non-browser runtime). */
export class SignalingUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignalingUnsupportedError';
  }
}

/**
 * Phase 1 signaling harness: a BroadcastChannel room keyed by channel id.
 * Every tab in the same origin + room exchanges JSON-encoded SignalMessages.
 */
export function createLocalSignaling(
  channelId: string,
  selfPeerId: string,
): SignalingChannel {
  if (typeof BroadcastChannel === 'undefined') {
    throw new SignalingUnsupportedError(
      'BroadcastChannel is not available in this environment.',
    );
  }

  const bc = new BroadcastChannel(`ptt-signal-${channelId}`);
  const listeners = new Set<(msg: SignalMessage) => void>();

  bc.onmessage = (event: MessageEvent<unknown>) => {
    const raw = event.data;
    if (typeof raw !== 'string') {
      return;
    }
    let msg: SignalMessage;
    try {
      msg = decodeSignal(raw);
    } catch (cause) {
      if (cause instanceof SignalDecodeError) {
        return;
      }
      throw cause;
    }
    if (
      (msg.type === 'hello' || msg.type === 'bye') &&
      msg.peerId === selfPeerId
    ) {
      return;
    }
    for (const cb of listeners) {
      cb(msg);
    }
  };

  return {
    send(msg) {
      bc.postMessage(encodeSignal(msg));
    },
    onMessage(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    close() {
      bc.close();
      listeners.clear();
    },
  };
}
