/**
 * Radio ViewModel (per AGENTS.md MVVM: ViewModel layer).
 *
 * Owns connection / PTT / latency state and wires the audio + transport
 * infrastructure together. No JSX here; the View consumes `useRadio()`.
 * The Zustand store is module-scoped and no browser API is touched at import
 * time, so this file is safe to load in Node tests and during SSR.
 */
import { create } from 'zustand';
import type { ConnectionState } from '../models/radio';
import { createCapture, stopCapture } from '../lib/audio/capture';
import { getAudioContext, resumeAudioContext } from '../lib/audio/context';
import { createPttGate } from '../lib/audio/ptt-gate';
import type { PttGate } from '../lib/audio/ptt-gate';
import { createPlayback } from '../lib/audio/playback';
import type { Playback } from '../lib/audio/playback';
import {
  playChirp,
  playDisconnect,
  playPressClick,
  playReleaseClick,
  setSoundEnabled,
} from '../lib/audio/sounds';
import { clampInputGain } from '../lib/settings';
import { createSignaling, createTransport } from '../lib/transport';
import { getTabPeerId } from '../lib/transport/peer-id';
import type { SignalingChannel, Transport } from '../lib/transport/types';
import { effectiveGain, useChannelsStore } from './useChannels';
import { useSettingsStore } from './useSettings';

export interface RadioViewModel {
  readonly connection: ConnectionState;
  readonly transmitting: boolean;
  readonly latencyMs: number | null;
  readonly channelId: string | null;
  readonly error: string | null;
  readonly isSupported: boolean;
  connect(channelId: string, inviteToken?: string): Promise<void>;
  disconnect(): void;
  press(): void;
  release(): void;
  getSignaling(): SignalingChannel | null;
}

interface Session {
  captureStream: MediaStream | null;
  inputGain: GainNode | null;
  gate: PttGate | null;
  playback: Playback | null;
  engine: Transport | null;
  signaling: SignalingChannel | null;
  unsubscribeRemote: (() => void) | null;
  unsubscribeState: (() => void) | null;
  unsubscribeMix: (() => void) | null;
  unsubscribeSettings: (() => void) | null;
  latencyTimer: ReturnType<typeof setInterval> | null;
  chirped: boolean;
  audioReady: boolean;
}

const session: Session = {
  captureStream: null,
  inputGain: null,
  gate: null,
  playback: null,
  engine: null,
  signaling: null,
  unsubscribeRemote: null,
  unsubscribeState: null,
  unsubscribeMix: null,
  unsubscribeSettings: null,
  latencyTimer: null,
  chirped: false,
  audioReady: false,
};

function detectSupport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection === 'function' &&
    typeof window.AudioContext === 'function' &&
    typeof window.BroadcastChannel === 'function' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

function applyRemoteGain(): void {
  const { currentChannelId, volumes, mutedChannels, muteAllButMe } =
    useChannelsStore.getState();
  const { transmitting } = useRadioStore.getState();
  let gain = 1;
  if (currentChannelId !== null) {
    gain = effectiveGain({
      channelId: currentChannelId,
      currentChannelId,
      volumes,
      mutedChannels,
      muteAllButMe,
    });
  }
  if (muteAllButMe && transmitting) {
    gain = 0;
  }
  session.playback?.setVolume(gain);
}

function teardown(): void {
  if (session.latencyTimer !== null) {
    clearInterval(session.latencyTimer);
    session.latencyTimer = null;
  }
  session.unsubscribeRemote?.();
  session.unsubscribeState?.();
  session.unsubscribeMix?.();
  session.unsubscribeSettings?.();
  session.unsubscribeRemote = null;
  session.unsubscribeState = null;
  session.unsubscribeMix = null;
  session.unsubscribeSettings = null;
  session.engine?.disconnect();
  session.engine = null;
  session.signaling?.close();
  session.signaling = null;
  session.playback?.dispose();
  session.playback = null;
  if (session.captureStream !== null) {
    stopCapture(session.captureStream);
    session.captureStream = null;
  }
  session.gate?.dispose();
  session.gate = null;
  session.inputGain?.disconnect();
  session.inputGain = null;
  session.chirped = false;
}

const connect = async (
  channelId: string,
  inviteToken?: string,
): Promise<void> => {
  if (!detectSupport()) {
    useRadioStore.setState({
      connection: 'error',
      error: 'This browser does not support the PTT audio stack.',
    });
    return;
  }
  teardown();
  useRadioStore.setState({
    connection: 'connecting',
    transmitting: false,
    latencyMs: null,
    channelId,
    error: null,
  });

  try {
    await resumeAudioContext();
    session.audioReady = true;
    const ctx = getAudioContext();
    const settings = useSettingsStore.getState().settings;
    const capture = await createCapture({
      deviceId: settings.inputDeviceId ?? undefined,
    });
    const inputGain = ctx.createGain();
    inputGain.gain.value = clampInputGain(settings.inputGain);
    capture.source.connect(inputGain);
    session.captureStream = capture.stream;
    session.inputGain = inputGain;
    const gate = createPttGate(ctx, inputGain);
    const peerId = getTabPeerId();
    const signaling = createSignaling({ channelId, peerId, inviteToken });
    const engine = createTransport(peerId, signaling);

    session.gate = gate;
    session.signaling = signaling;
    session.engine = engine;
    session.playback = createPlayback(ctx);
    setSoundEnabled(settings.soundEnabled);
    session.unsubscribeSettings = useSettingsStore.subscribe((state, previous) => {
      if (state.settings === previous.settings) {
        return;
      }
      if (session.inputGain !== null) {
        session.inputGain.gain.value = clampInputGain(state.settings.inputGain);
      }
      setSoundEnabled(state.settings.soundEnabled);
    });

    session.unsubscribeRemote = engine.onRemoteStream((stream) => {
      if (stream === null) {
        session.playback?.detach();
        return;
      }
      session.playback?.attach(stream);
      if (!session.chirped) {
        session.chirped = true;
        playChirp(ctx);
      }
    });
    session.unsubscribeState = engine.onStateChange((next) => {
      useRadioStore.setState({ connection: next });
    });
    session.unsubscribeMix = useChannelsStore.subscribe(applyRemoteGain);
    applyRemoteGain();

    await engine.connect(channelId, gate.stream);
    useChannelsStore.setState({ currentChannelId: channelId });
    session.latencyTimer = setInterval(() => {
      useRadioStore.setState({
        latencyMs: session.engine?.getLatencyMs() ?? null,
      });
    }, 1000);
  } catch (cause) {
    const message =
      cause instanceof Error ? cause.message : 'Unable to connect to the channel.';
    teardown();
    useChannelsStore.setState({ currentChannelId: null });
    useRadioStore.setState({
      connection: 'error',
      error: message,
      channelId: null,
      transmitting: false,
      latencyMs: null,
    });
  }
};

const disconnect = (): void => {
  const hadSession = session.engine !== null;
  teardown();
  useChannelsStore.setState({ currentChannelId: null });
  if (hadSession && session.audioReady) {
    playDisconnect(getAudioContext());
  }
  useRadioStore.setState({
    connection: 'idle',
    transmitting: false,
    latencyMs: null,
    channelId: null,
    error: null,
  });
};

const press = (): void => {
  const { connection, transmitting } = useRadioStore.getState();
  if (connection !== 'connected' || transmitting) {
    return;
  }
  useRadioStore.setState({ transmitting: true });
  applyRemoteGain();
  session.signaling?.sendKey?.(true);
  void resumeAudioContext()
    .then(() => {
      if (!useRadioStore.getState().transmitting) {
        return;
      }
      session.gate?.setTransmitting(true);
      playPressClick(getAudioContext());
    })
    .catch((cause: unknown) => {
      const message =
        cause instanceof Error ? cause.message : 'Audio resume failed.';
      useRadioStore.setState({
        connection: 'error',
        error: message,
        transmitting: false,
      });
    });
};

const release = (): void => {
  const { transmitting } = useRadioStore.getState();
  if (!transmitting) {
    return;
  }
  useRadioStore.setState({ transmitting: false });
  applyRemoteGain();
  session.signaling?.sendKey?.(false);
  session.gate?.setTransmitting(false);
  if (session.audioReady) {
    playReleaseClick(getAudioContext());
  }
};

export const useRadioStore = create<RadioViewModel>()(() => ({
  connection: 'idle',
  transmitting: false,
  latencyMs: null,
  channelId: null,
  error: null,
  isSupported: detectSupport(),
  connect,
  disconnect,
  press,
  release,
  getSignaling: () => session.signaling,
}));

export const selectConnection = (state: RadioViewModel): ConnectionState =>
  state.connection;
export const selectTransmitting = (state: RadioViewModel): boolean =>
  state.transmitting;
export const selectLatencyMs = (state: RadioViewModel): number | null =>
  state.latencyMs;

/** Public hook consumed by the View layer. */
export function useRadio(): RadioViewModel {
  return useRadioStore();
}
