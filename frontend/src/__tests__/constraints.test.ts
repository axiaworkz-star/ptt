import { describe, expect, it } from 'vitest';
import { buildAudioConstraints } from '../lib/audio/constraints';

describe('buildAudioConstraints', () => {
  it('enables AEC, NS and AGC with mono, video-free capture', () => {
    const constraints = buildAudioConstraints();
    expect(constraints.video).toBe(false);
    expect(constraints.audio).toMatchObject({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    });
  });

  it('does not pin a device when none is supplied', () => {
    expect(buildAudioConstraints().audio).not.toHaveProperty('deviceId');
  });

  it('pins the exact device when a device id is supplied', () => {
    expect(buildAudioConstraints('mic-42').audio).toMatchObject({
      deviceId: { exact: 'mic-42' },
    });
  });
});
