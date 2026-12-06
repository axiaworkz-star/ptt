import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PTT_HOTKEY,
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  clampInputGain,
  configureSettingsStorage,
  createMemoryStorage,
  loadSettings,
  normalizePttHotkey,
  parseSettings,
  saveSettings,
} from '../lib/settings';
import type { SettingsStorage } from '../lib/settings';

let storage: SettingsStorage;

beforeEach(() => {
  storage = createMemoryStorage();
  configureSettingsStorage(storage);
});

describe('settings defaults', () => {
  it('exposes the documented defaults', () => {
    expect(DEFAULT_SETTINGS).toEqual({
      inputGain: 1,
      inputDeviceId: null,
      soundEnabled: true,
      theme: 'dark',
      defaultChannel: 'ch-1',
      pttHotkey: DEFAULT_PTT_HOTKEY,
    });
  });

  it('loads defaults when storage is empty', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('parseSettings', () => {
  it('falls back to defaults for null, primitives, and malformed values', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings('not-json')).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings(42)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ inputGain: 5 })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ theme: 'neon' })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ soundEnabled: 'yes' })).toEqual(DEFAULT_SETTINGS);
  });

  it('merges valid partial data onto defaults', () => {
    const parsed = parseSettings({
      theme: 'light',
      soundEnabled: false,
      inputDeviceId: 'mic-2',
    });
    expect(parsed).toEqual({
      ...DEFAULT_SETTINGS,
      theme: 'light',
      soundEnabled: false,
      inputDeviceId: 'mic-2',
    });
  });
});

describe('save/load round trip', () => {
  it('persists a patch under the documented key', () => {
    const saved = saveSettings(
      {
        inputGain: 1.25,
        inputDeviceId: 'mic-2',
        soundEnabled: false,
        theme: 'light',
        defaultChannel: 'dispatch',
      },
      storage,
    );
    expect(loadSettings(storage)).toEqual(saved);
    expect(loadSettings()).toEqual(saved);

    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    expect(raw).not.toBeNull();
    if (raw !== null) {
      expect(JSON.parse(raw)).toMatchObject({ theme: 'light', inputGain: 1.25 });
    }
  });
});

describe('ptt hotkey normalization', () => {
  it('trims surrounding whitespace', () => {
    expect(normalizePttHotkey('  Control+Space  ')).toBe('Control+Space');
  });

  it('falls back to the default for empty or whitespace-only input', () => {
    expect(normalizePttHotkey('')).toBe(DEFAULT_PTT_HOTKEY);
    expect(normalizePttHotkey('   ')).toBe(DEFAULT_PTT_HOTKEY);
  });

  it('applies the default when a stored hotkey is blank', () => {
    expect(parseSettings({}).pttHotkey).toBe(DEFAULT_PTT_HOTKEY);
    expect(saveSettings({ pttHotkey: '   ' }, storage).pttHotkey).toBe(
      DEFAULT_PTT_HOTKEY,
    );
  });
});

describe('gain clamping', () => {
  it('clamps raw gains into 0..2 and defaults non-finite values', () => {
    expect(clampInputGain(-1)).toBe(0);
    expect(clampInputGain(3)).toBe(2);
    expect(clampInputGain(1.4)).toBe(1.4);
    expect(clampInputGain(Number.NaN)).toBe(DEFAULT_SETTINGS.inputGain);
    expect(clampInputGain(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_SETTINGS.inputGain,
    );
  });

  it('clamps a persisted gain through saveSettings', () => {
    const saved = saveSettings({ inputGain: 5 }, storage);
    expect(saved.inputGain).toBe(2);
    expect(loadSettings(storage).inputGain).toBe(2);
  });
});
