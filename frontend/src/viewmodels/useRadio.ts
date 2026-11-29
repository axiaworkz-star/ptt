/**
 * Radio ViewModel (per AGENTS.md MVVM: ViewModel layer).
 *
 * Owns: connection state, PTT (transmitting) flag, active channel,
 * channel membership. Talks to the Tauri IPC layer (desktop) or the
 * browser API (mobile/Capacitor) via `lib/`.
 *
 * Phase 0 stub — real state management (Zustand) in Phase 1–2.
 */
import { useCallback, useState } from 'react';

export interface RadioState {
  connected: boolean;
  transmitting: boolean;
  activeChannelId: string | null;
}

export function useRadio() {
  const [state, setState] = useState<RadioState>({
    connected: false,
    transmitting: false,
    activeChannelId: null,
  });

  const setTransmitting = useCallback(
    (transmitting: boolean) =>
      setState((s) => ({ ...s, transmitting })),
    [],
  );

  const setConnected = useCallback(
    (connected: boolean) =>
      setState((s) => ({ ...s, connected })),
    [],
  );

  const setActiveChannel = useCallback(
    (activeChannelId: string | null) =>
      setState((s) => ({ ...s, activeChannelId })),
    [],
  );

  return { state, setTransmitting, setConnected, setActiveChannel };
}
