import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTransport } from '../lib/transport';
import type { SignalingChannel } from '../lib/transport/types';

function stubSignaling(): SignalingChannel {
  return {
    send: () => {},
    onMessage: () => () => {},
    close: () => {},
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createTransport', () => {
  it('uses the mesh engine in local mode', () => {
    vi.stubEnv('VITE_PTT_SIGNALING', 'local');
    const transport = createTransport('peer-me', stubSignaling());
    expect(transport.kind).toBe('webrtc');
  });

  it('uses the SFU client in ws mode', () => {
    vi.stubEnv('VITE_PTT_SIGNALING', 'ws');
    const transport = createTransport('peer-me', stubSignaling());
    expect(transport.kind).toBe('sfu');
  });

  it('defaults to the SFU client when signaling is unset', () => {
    vi.stubEnv('VITE_PTT_SIGNALING', '');
    const transport = createTransport('peer-me', stubSignaling());
    expect(transport.kind).toBe('sfu');
  });
});
