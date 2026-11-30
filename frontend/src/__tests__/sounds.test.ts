import { describe, expect, it } from 'vitest';
import {
  CHIRP_CONFIG,
  DISCONNECT_CONFIG,
  IDLE_BEEP_CONFIG,
  PRESS_CLICK_CONFIG,
  RELEASE_CLICK_CONFIG,
} from '../lib/audio/sounds';
import type { SoundConfig } from '../lib/audio/sounds';

const allConfigs: readonly SoundConfig[] = [
  CHIRP_CONFIG,
  PRESS_CLICK_CONFIG,
  RELEASE_CLICK_CONFIG,
  DISCONNECT_CONFIG,
  IDLE_BEEP_CONFIG,
];

describe('CHIRP_CONFIG', () => {
  it('uses two ascending blips from 500 Hz to 900 Hz', () => {
    const [first, second] = CHIRP_CONFIG.tones;
    expect(first?.frequencyHz).toBe(500);
    expect(second?.frequencyHz).toBe(900);
    expect(second?.frequencyHz ?? 0).toBeGreaterThan(first?.frequencyHz ?? 0);
  });

  it('lasts about 120 ms and stays under 200 ms', () => {
    expect(CHIRP_CONFIG.totalDurationMs).toBe(120);
    expect(CHIRP_CONFIG.totalDurationMs).toBeLessThan(200);
  });

  it('adds slight saturation for analog warmth', () => {
    expect(CHIRP_CONFIG.saturation).toBeGreaterThan(0);
    expect(CHIRP_CONFIG.saturation).toBeLessThanOrEqual(0.2);
  });
});

describe('sound configs', () => {
  it('keeps every tone between 400 Hz and 1000 Hz', () => {
    for (const config of allConfigs) {
      for (const tone of config.tones) {
        expect(tone.frequencyHz).toBeGreaterThanOrEqual(400);
        expect(tone.frequencyHz).toBeLessThanOrEqual(1000);
      }
    }
  });

  it('keeps every gain at or below 0.2', () => {
    for (const config of allConfigs) {
      for (const tone of config.tones) {
        expect(tone.gain).toBeGreaterThan(0);
        expect(tone.gain).toBeLessThanOrEqual(0.2);
      }
    }
  });

  it('keeps every sound under 200 ms with tones inside its budget', () => {
    for (const config of allConfigs) {
      expect(config.totalDurationMs).toBeLessThan(200);
      for (const tone of config.tones) {
        expect(tone.startMs + tone.durationMs).toBeLessThanOrEqual(
          config.totalDurationMs,
        );
      }
    }
  });

  it('uses short attack and release envelopes', () => {
    for (const config of allConfigs) {
      expect(config.attackMs).toBeGreaterThan(0);
      expect(config.releaseMs).toBeGreaterThan(0);
      expect(config.attackMs + config.releaseMs).toBeLessThan(
        config.totalDurationMs,
      );
    }
  });

  it('makes the release click lower than the press click', () => {
    const press = PRESS_CLICK_CONFIG.tones[0]?.frequencyHz ?? 0;
    const release = RELEASE_CLICK_CONFIG.tones[0]?.frequencyHz ?? 0;
    expect(release).toBeLessThan(press);
  });
});
