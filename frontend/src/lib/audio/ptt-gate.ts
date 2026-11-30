/**
 * Push-to-talk gate.
 *
 * The mic track stays live for the whole session: a GainNode between the
 * capture source and a MediaStreamAudioDestinationNode is the only thing that
 * opens/closes. That keeps the WebRTC track warm, so re-pressing never
 * renegotiates and stays inside the 50 ms response budget.
 */
import type { PttState } from '../../models/radio';

/** Ramp time in milliseconds — well under the 50 ms PTT budget. */
export const GATE_RAMP_MS = 5;

export type PttAction =
  | { type: 'press' }
  | { type: 'release' }
  | { type: 'reset' };

function assertNever(value: never): never {
  throw new Error(`Unhandled PTT action: ${JSON.stringify(value)}`);
}

/** Pure state machine for the PTT flag (unit tested without Web Audio). */
export function pttReducer(_state: PttState, action: PttAction): PttState {
  switch (action.type) {
    case 'press':
      return 'transmitting';
    case 'release':
      return 'idle';
    case 'reset':
      return 'idle';
    default:
      return assertNever(action);
  }
}

export interface PttGate {
  readonly output: MediaStreamAudioDestinationNode;
  readonly stream: MediaStream;
  setTransmitting(on: boolean): void;
  dispose(): void;
}

/** Build source -> GainNode -> MediaStreamAudioDestinationNode. */
export function createPttGate(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
): PttGate {
  const gain = ctx.createGain();
  gain.gain.value = 0;
  const output = ctx.createMediaStreamDestination();
  source.connect(gain);
  gain.connect(output);

  const setTransmitting = (on: boolean): void => {
    const now = ctx.currentTime;
    const param = gain.gain;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(on ? 1 : 0, now + GATE_RAMP_MS / 1000);
  };

  const dispose = (): void => {
    source.disconnect(gain);
    gain.disconnect();
    output.disconnect();
  };

  return { output, stream: output.stream, setTransmitting, dispose };
}
