import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  configureSettingsStorage,
  createMemoryStorage,
  loadSettings,
} from '../lib/settings';
import { useSettingsStore } from '../viewmodels/useSettings';

beforeEach(() => {
  configureSettingsStorage(createMemoryStorage());
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } });
});

afterEach(() => {
  configureSettingsStorage(null);
});

const state = () => useSettingsStore.getState();

describe('useSettingsStore setters', () => {
  it('updates state and persists the input gain', () => {
    state().setInputGain(1.5);
    expect(state().settings.inputGain).toBe(1.5);
    expect(loadSettings().inputGain).toBe(1.5);
  });

  it('clamps gains outside 0..2', () => {
    state().setInputGain(4);
    expect(state().settings.inputGain).toBe(2);
    state().setInputGain(-3);
    expect(state().settings.inputGain).toBe(0);
  });

  it('persists every scalar setting', () => {
    state().setInputDeviceId('mic-7');
    state().setSoundEnabled(false);
    state().setDefaultChannel('dispatch');
    expect(state().settings.inputDeviceId).toBe('mic-7');
    expect(state().settings.soundEnabled).toBe(false);
    expect(state().settings.defaultChannel).toBe('dispatch');
    expect(loadSettings()).toMatchObject({
      inputDeviceId: 'mic-7',
      soundEnabled: false,
      defaultChannel: 'dispatch',
    });
  });

  it('stores the selected theme', () => {
    state().setTheme('light');
    expect(state().settings.theme).toBe('light');
    expect(loadSettings().theme).toBe('light');
  });

  it('persists the push-to-talk hotkey and normalizes blank input', () => {
    state().setPttHotkey('Control+Space');
    expect(state().settings.pttHotkey).toBe('Control+Space');
    expect(loadSettings().pttHotkey).toBe('Control+Space');

    state().setPttHotkey('   ');
    expect(state().settings.pttHotkey).toBe(DEFAULT_SETTINGS.pttHotkey);
    expect(loadSettings().pttHotkey).toBe(DEFAULT_SETTINGS.pttHotkey);
  });

  it('does not throw when document is absent (node environment)', () => {
    expect(typeof document).toBe('undefined');
    expect(() => state().setTheme('system')).not.toThrow();
    expect(state().settings.theme).toBe('system');
  });
});

describe('useSettingsStore reset', () => {
  it('restores and persists defaults', () => {
    state().setInputGain(0.5);
    state().setTheme('light');
    state().setSoundEnabled(false);
    state().reset();
    expect(state().settings).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
