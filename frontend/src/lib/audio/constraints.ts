/**
 * Pure microphone constraint builder. Kept free of browser globals so it can
 * be unit tested in the Node Vitest environment.
 */

/** Voice-band, mono, echo-cancelled capture constraints used for Opus. */
export function buildAudioConstraints(deviceId?: string): MediaStreamConstraints {
  return {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    },
    video: false,
  };
}
