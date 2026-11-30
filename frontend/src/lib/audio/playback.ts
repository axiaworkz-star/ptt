/** Remote audio playback: MediaStreamSource -> GainNode -> speakers. */
export interface Playback {
  attach(stream: MediaStream): void;
  detach(): void;
  setVolume(v: number): void;
  dispose(): void;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function createPlayback(ctx: AudioContext): Playback {
  const gain = ctx.createGain();
  gain.gain.value = 1;
  gain.connect(ctx.destination);

  let source: MediaStreamAudioSourceNode | null = null;
  let attached: MediaStream | null = null;

  const detach = (): void => {
    if (source !== null) {
      source.disconnect();
      source = null;
    }
    attached = null;
  };

  const attach = (stream: MediaStream): void => {
    if (attached === stream) {
      return;
    }
    detach();
    source = ctx.createMediaStreamSource(stream);
    source.connect(gain);
    attached = stream;
  };

  const setVolume = (v: number): void => {
    gain.gain.value = clamp01(v);
  };

  const dispose = (): void => {
    detach();
    gain.disconnect();
  };

  return { attach, detach, setVolume, dispose };
}
