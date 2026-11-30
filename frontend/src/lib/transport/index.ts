export * from './types';
export * from './local-signaling';
export * from './latency';
export * from './webrtc-engine';
export * from './ws-signaling';

import { createLocalSignaling } from './local-signaling';
import type { SignalingChannel } from './types';
import { WebSocketSignaling } from './ws-signaling';

/** Selects the signaling backend from VITE_PTT_SIGNALING (default: WebSocket). */
export function createSignaling(opts: {
  channelId: string;
  peerId: string;
}): SignalingChannel {
  if (import.meta.env.VITE_PTT_SIGNALING === 'local') {
    return createLocalSignaling(opts.channelId, opts.peerId);
  }
  return new WebSocketSignaling({
    channelId: opts.channelId,
    peerId: opts.peerId,
    token: import.meta.env.VITE_PTT_TOKEN,
    channelToken: import.meta.env.VITE_PTT_CHANNEL_TOKEN,
  });
}
