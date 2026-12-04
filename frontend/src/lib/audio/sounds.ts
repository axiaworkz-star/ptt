/**
 * Original, fully synthesized UI sounds — no asset files.
 *
 * Config objects are exported as plain data so the frequency/duration/gain
 * envelope can be unit tested in Node without instantiating an AudioContext.
 */
let soundEnabled = true;

export function setSoundEnabled(enabled: boolean): void {
  soundEnabled = enabled;
}

export function isSoundEnabled(): boolean {
  return soundEnabled;
}

export interface ToneSpec {
  readonly frequencyHz: number;
  readonly startMs: number;
  readonly durationMs: number;
  readonly gain: number;
  readonly type: OscillatorType;
}

export interface SoundConfig {
  readonly tones: readonly ToneSpec[];
  readonly totalDurationMs: number;
  readonly attackMs: number;
  readonly releaseMs: number;
  /** 0 disables the waveshaper; > 0 adds subtle analog-style saturation. */
  readonly saturation: number;
}

/** Two ascending blips (500 -> 900 Hz), ~120 ms total — the connect chirp. */
export const CHIRP_CONFIG = {
  tones: [
    { frequencyHz: 500, startMs: 0, durationMs: 50, gain: 0.12, type: 'sine' },
    { frequencyHz: 900, startMs: 60, durationMs: 50, gain: 0.12, type: 'sine' },
  ],
  totalDurationMs: 120,
  attackMs: 5,
  releaseMs: 10,
  saturation: 0.15,
} as const satisfies SoundConfig;

/** Short high click on PTT key-down. */
export const PRESS_CLICK_CONFIG = {
  tones: [
    { frequencyHz: 800, startMs: 0, durationMs: 20, gain: 0.08, type: 'square' },
  ],
  totalDurationMs: 20,
  attackMs: 2,
  releaseMs: 6,
  saturation: 0,
} as const satisfies SoundConfig;

/** Slightly lower click on PTT key-up. */
export const RELEASE_CLICK_CONFIG = {
  tones: [
    { frequencyHz: 600, startMs: 0, durationMs: 20, gain: 0.08, type: 'square' },
  ],
  totalDurationMs: 20,
  attackMs: 2,
  releaseMs: 6,
  saturation: 0,
} as const satisfies SoundConfig;

/** Descending two-tone cue when the link drops. */
export const DISCONNECT_CONFIG = {
  tones: [
    { frequencyHz: 700, startMs: 0, durationMs: 60, gain: 0.1, type: 'sine' },
    { frequencyHz: 400, startMs: 70, durationMs: 60, gain: 0.1, type: 'sine' },
  ],
  totalDurationMs: 140,
  attackMs: 5,
  releaseMs: 15,
  saturation: 0.1,
} as const satisfies SoundConfig;

/** Quiet periodic reminder that the radio is idle. */
export const IDLE_BEEP_CONFIG = {
  tones: [
    { frequencyHz: 440, startMs: 0, durationMs: 80, gain: 0.06, type: 'sine' },
  ],
  totalDurationMs: 80,
  attackMs: 8,
  releaseMs: 20,
  saturation: 0,
} as const satisfies SoundConfig;

function createSaturationShaper(
  ctx: AudioContext,
  amount: number,
): WaveShaperNode {
  const shaper = ctx.createWaveShaper();
  const sampleCount = 1024;
  const curve = new Float32Array(sampleCount);
  const drive = 1 + amount * 4;
  const normalizer = Math.tanh(drive);
  for (let i = 0; i < sampleCount; i += 1) {
    const x = (i / (sampleCount - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive) / normalizer;
  }
  shaper.curve = curve;
  shaper.oversample = '2x';
  shaper.connect(ctx.destination);
  return shaper;
}

function playConfig(ctx: AudioContext, config: SoundConfig): void {
  if (!soundEnabled) {
    return;
  }
  const now = ctx.currentTime;
  const shaper =
    config.saturation > 0 ? createSaturationShaper(ctx, config.saturation) : null;
  const sink: AudioNode = shaper ?? ctx.destination;
  const lastTone = config.tones.at(-1);

  for (const tone of config.tones) {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = tone.type;
    osc.frequency.value = tone.frequencyHz;

    const start = now + tone.startMs / 1000;
    const end = start + tone.durationMs / 1000;
    const attackEnd = Math.min(end, start + config.attackMs / 1000);
    const releaseStart = Math.max(attackEnd, end - config.releaseMs / 1000);

    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(tone.gain, attackEnd);
    env.gain.setValueAtTime(tone.gain, releaseStart);
    env.gain.linearRampToValueAtTime(0, end);

    osc.connect(env);
    env.connect(sink);
    osc.onended = () => {
      osc.disconnect();
      env.disconnect();
      if (tone === lastTone && shaper !== null) {
        shaper.disconnect();
      }
    };
    osc.start(start);
    osc.stop(end);
  }
}

export function playChirp(ctx: AudioContext): void {
  playConfig(ctx, CHIRP_CONFIG);
}

export function playPressClick(ctx: AudioContext): void {
  playConfig(ctx, PRESS_CLICK_CONFIG);
}

export function playReleaseClick(ctx: AudioContext): void {
  playConfig(ctx, RELEASE_CLICK_CONFIG);
}

export function playDisconnect(ctx: AudioContext): void {
  playConfig(ctx, DISCONNECT_CONFIG);
}

export function playIdleBeep(ctx: AudioContext): void {
  playConfig(ctx, IDLE_BEEP_CONFIG);
}
