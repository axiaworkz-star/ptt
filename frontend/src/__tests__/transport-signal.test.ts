import { describe, expect, it } from 'vitest';
import {
  SignalDecodeError,
  decodeSignal,
  encodeSignal,
  shouldInitiate,
} from '../lib/transport/types';
import type { SignalMessage } from '../lib/transport/types';

describe('shouldInitiate', () => {
  it('picks the lexicographically smaller peer id', () => {
    expect(shouldInitiate('peer-a', 'peer-b')).toBe(true);
    expect(shouldInitiate('peer-b', 'peer-a')).toBe(false);
  });

  it('is deterministic when both ids are equal', () => {
    expect(shouldInitiate('peer-a', 'peer-a')).toBe(false);
  });
});

describe('signal codec', () => {
  const messages: readonly SignalMessage[] = [
    { type: 'hello', peerId: 'peer-a' },
    { type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1' },
    { type: 'answer', sdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1' },
    {
      type: 'ice',
      candidate: {
        candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    },
    { type: 'bye', peerId: 'peer-b' },
  ];

  it('round-trips every message variant', () => {
    for (const msg of messages) {
      expect(decodeSignal(encodeSignal(msg))).toEqual(msg);
    }
  });

  it('throws SignalDecodeError on malformed JSON', () => {
    expect(() => decodeSignal('{not json')).toThrow(SignalDecodeError);
  });

  it('throws SignalDecodeError on a wrong-shape message', () => {
    expect(() => decodeSignal('{"type":"offer"}')).toThrow(SignalDecodeError);
    expect(() => decodeSignal('{"type":"unknown"}')).toThrow(SignalDecodeError);
    expect(() => decodeSignal('[]')).toThrow(SignalDecodeError);
  });
});
