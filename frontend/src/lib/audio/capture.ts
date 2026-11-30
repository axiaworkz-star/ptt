/** Microphone capture: getUserMedia -> MediaStreamAudioSourceNode. */
import { buildAudioConstraints } from './constraints';
import { getAudioContext } from './context';

export interface Capture {
  readonly stream: MediaStream;
  readonly source: MediaStreamAudioSourceNode;
}

export interface CaptureOptions {
  readonly deviceId?: string;
}

/** Acquire the microphone and wrap it in a Web Audio source node. */
export async function createCapture(opts?: CaptureOptions): Promise<Capture> {
  const stream = await navigator.mediaDevices.getUserMedia(
    buildAudioConstraints(opts?.deviceId),
  );
  const source = getAudioContext().createMediaStreamSource(stream);
  return { stream, source };
}

/** Release every track owned by a captured stream. */
export function stopCapture(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}
