export * from './types';
export * from './local-signaling';
export * from './latency';
export * from './webrtc-engine';
export * from './ws-signaling';
export * from './sfu-client';

import { createLocalSignaling } from './local-signaling';
import {
  createBrowserPeerConnection,
  SfuClient,
} from './sfu-client';
import type { IceServer } from '../../models/signaling';
import type { PeerConnectionLike } from './sfu-client';
import type { SignalingChannel, Transport } from './types';
import { createWebRTCEngine } from './webrtc-engine';
import { WebSocketSignaling } from './ws-signaling';

/** Selects the signaling backend from VITE_PTT_SIGNALING (default: WebSocket). */
export function createSignaling(opts: {
  channelId: string;
  peerId: string;
  inviteToken?: string;
}): SignalingChannel {
  if (import.meta.env.VITE_PTT_SIGNALING === 'local') {
    return createLocalSignaling(opts.channelId, opts.peerId);
  }
  return new WebSocketSignaling({
    channelId: opts.channelId,
    peerId: opts.peerId,
    inviteToken: opts.inviteToken,
    token: import.meta.env.VITE_PTT_TOKEN,
    channelToken: import.meta.env.VITE_PTT_CHANNEL_TOKEN,
  });
}

/**
 * Identity-only socket used while idle: it can list/create/delete channels
 * before the user connects. Returns `null` for the in-browser local backend,
 * which has no server to ask.
 */
export function createControlSignaling(peerId: string): SignalingChannel | null {
  if (import.meta.env.VITE_PTT_SIGNALING === 'local') {
    return null;
  }
  return new WebSocketSignaling({
    peerId,
    token: import.meta.env.VITE_PTT_TOKEN,
  });
}

export interface TransportOptions {
  readonly peerConnectionFactory?: (
    servers: readonly IceServer[],
  ) => PeerConnectionLike;
  readonly mediaStreamFactory?: (
    tracks: readonly MediaStreamTrack[],
  ) => MediaStream;
}

export function createTransport(
  selfPeerId: string,
  signaling: SignalingChannel,
  options: TransportOptions = {},
): Transport {
  if (import.meta.env.VITE_PTT_SIGNALING === 'local') {
    return createWebRTCEngine(selfPeerId, signaling);
  }
  return new SfuClient({
    signaling,
    peerConnectionFactory:
      options.peerConnectionFactory ??
      ((servers) =>
        createBrowserPeerConnection({
          iceServers: [...servers],
        })),
    mediaStreamFactory: options.mediaStreamFactory,
  });
}
