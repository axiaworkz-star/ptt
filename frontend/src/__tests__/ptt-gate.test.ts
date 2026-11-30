import { describe, expect, it } from 'vitest';
import { GATE_RAMP_MS, pttReducer } from '../lib/audio/ptt-gate';

describe('pttReducer', () => {
  it('opens the gate on press from idle', () => {
    expect(pttReducer('idle', { type: 'press' })).toBe('transmitting');
  });

  it('closes the gate on release from transmitting', () => {
    expect(pttReducer('transmitting', { type: 'release' })).toBe('idle');
  });

  it('resets to idle from transmitting', () => {
    expect(pttReducer('transmitting', { type: 'reset' })).toBe('idle');
  });

  it('leaves idle unchanged on reset', () => {
    expect(pttReducer('idle', { type: 'reset' })).toBe('idle');
  });
});

describe('GATE_RAMP_MS', () => {
  it('stays inside the 50 ms PTT response budget', () => {
    expect(GATE_RAMP_MS).toBeGreaterThan(0);
    expect(GATE_RAMP_MS).toBeLessThan(50);
  });
});
