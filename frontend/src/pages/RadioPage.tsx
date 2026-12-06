import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { Settings } from 'lucide-react';
import { useRadio } from '../viewmodels/useRadio';
import { useChannels } from '../viewmodels/useChannels';
import { useSettingsStore } from '../viewmodels/useSettings';
import { createControlSignaling } from '../lib/transport';
import { getTabPeerId } from '../lib/transport/peer-id';
import { registerPttHotkey } from '../lib/desktop/hotkey';
import { ChannelList } from '../components/ChannelList';
import { PTTButton } from '../components/PTTButton';
import { StatusPill } from '../components/StatusPill';

const SettingsDialog = lazy(() =>
  import('../components/SettingsDialog').then((module) => ({ default: module.SettingsDialog })),
);
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { cn } from '../lib/utils';

export function RadioPage() {
  const {
    connection,
    transmitting,
    latencyMs,
    error,
    isSupported,
    connect,
    disconnect,
    press,
    release,
    getSignaling,
  } = useRadio();
  const { attachTransport, list } = useChannels();
  const [channelId, setChannelId] = useState(
    () => useSettingsStore.getState().settings.defaultChannel || 'ch-1',
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pttHotkey = useSettingsStore((state) => state.settings.pttHotkey);
  const [hotkeyError, setHotkeyError] = useState<string | null>(null);

  const isConnecting = connection === 'connecting';
  const isConnected = connection === 'connected';
  const canSubmit = channelId.trim().length > 0 && !isConnecting && isSupported;

  useEffect(() => {
    const signaling = isConnected
      ? getSignaling()
      : createControlSignaling(getTabPeerId());
    if (signaling === null || typeof signaling.listChannels !== 'function') {
      return;
    }
    const detach = attachTransport(signaling);
    list();
    return () => {
      detach();
      if (!isConnected) {
        signaling.close?.();
      }
    };
  }, [isConnected, getSignaling, attachTransport, list]);

  useEffect(() => {
    let active = true;
    let dispose: (() => Promise<void>) | null = null;

    registerPttHotkey(pttHotkey, (event) => {
      if (event === 'pressed') {
        press();
        return;
      }
      release();
    })
      .then((cleanup) => {
        if (!active) {
          void cleanup().catch(() => undefined);
          return;
        }
        dispose = cleanup;
        setHotkeyError(null);
      })
      .catch((cause: unknown) => {
        if (!active) {
          return;
        }
        const message =
          cause instanceof Error
            ? cause.message
            : typeof cause === 'string' && cause.trim().length > 0
              ? cause
              : 'Failed to register the push-to-talk hotkey.';
        setHotkeyError(message);
      });

    return () => {
      active = false;
      if (dispose !== null) {
        void dispose().catch(() => undefined);
      }
    };
  }, [pttHotkey, press, release]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isConnected) {
      disconnect();
      return;
    }
    const trimmed = channelId.trim();
    if (!trimmed) return;
    await connect(trimmed);
  };

  const handleConnectChannel = (id: string, inviteToken?: string) => {
    setChannelId(id);
    void connect(id, inviteToken);
  };

  return (
    <div className="relative min-h-screen overflow-hidden bg-ptt-bg text-zinc-100 antialiased selection:bg-amber-400/30 selection:text-zinc-950">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0">
        <div className="absolute inset-x-0 top-0 h-[620px] bg-[radial-gradient(70%_55%_at_50%_0%,rgba(251,191,36,0.16),transparent_72%)]" />
        <div className="absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_0%,transparent_45%,rgba(0,0,0,0.7))]" />
        <div className="ptt-noise absolute inset-0" />
      </div>

      <div className="relative z-10 mx-auto flex w-full max-w-[1100px] flex-col gap-10 px-4 py-10 sm:px-6 sm:py-14 lg:gap-12 lg:py-16">
        <header className="flex flex-col items-center gap-4 text-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-amber-400/20 bg-amber-400/[0.05] px-3 py-1">
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-amber-400 shadow-[0_0_10px_2px_rgba(251,191,36,0.65)]"
            />
            <span className="text-[11px] font-medium uppercase tracking-[0.3em] text-amber-300">
              Direct Connect
            </span>
          </span>
          <div className="space-y-2">
            <h1 className="text-5xl font-black tracking-[-0.04em] text-zinc-50 sm:text-6xl">
              PTT
            </h1>
            <p className="text-sm text-zinc-500 sm:text-base">Push-to-talk radio console</p>
          </div>
        </header>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[360px_minmax(0,1fr)] lg:items-start lg:gap-7">
          <ChannelList connected={isConnected} onConnectChannel={handleConnectChannel} />

          <section className="ptt-panel flex flex-col gap-6 p-5 sm:p-7">
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1.5">
                <p className="ptt-eyebrow">Radio console</p>
                <h2 className="text-lg font-semibold tracking-tight text-zinc-100 sm:text-xl">
                  Live channel
                </h2>
              </div>
              <div className="flex items-center gap-2">
                <StatusPill connection={connection} transmitting={transmitting} latencyMs={latencyMs} />
                <Button
                  type="button"
                  variant="ghost"
                  aria-label="Open settings"
                  onClick={() => setSettingsOpen(true)}
                  className="size-9 rounded-lg text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                >
                  <Settings className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </header>

            <form onSubmit={handleSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-2">
                <Label
                  htmlFor="channel-id"
                  className="text-[11px] font-medium uppercase tracking-[0.2em] text-zinc-500"
                >
                  Channel ID
                </Label>
                <Input
                  id="channel-id"
                  name="channelId"
                  value={channelId}
                  onChange={(event) => setChannelId(event.target.value)}
                  maxLength={32}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={isConnecting || !isSupported}
                  placeholder="ch-1"
                  className="h-9 rounded-lg border-white/10 bg-black/30 font-mono text-zinc-100 placeholder:text-zinc-600 focus-visible:border-amber-400/60 focus-visible:ring-3 focus-visible:ring-amber-400/20"
                />
              </div>
              <Button
                type="submit"
                disabled={!canSubmit && !isConnected}
                className={cn(
                  'h-9 px-4 font-semibold',
                  isConnected
                    ? 'border-red-500/40 bg-red-500 text-white shadow-[0_0_24px_rgba(239,68,68,0.3)] hover:bg-red-400'
                    : 'border-amber-300/40 bg-amber-400 text-zinc-950 shadow-[0_0_24px_rgba(251,191,36,0.28)] hover:bg-amber-300',
                )}
              >
                {isConnecting ? 'Connecting…' : isConnected ? 'Disconnect' : 'Connect'}
              </Button>
            </form>

            <div
              aria-hidden="true"
              className="h-px w-full bg-gradient-to-r from-transparent via-amber-400/20 to-transparent"
            />

            <div className="flex flex-col items-center gap-6 py-2">
              <PTTButton
                connected={isConnected}
                transmitting={transmitting}
                onPress={press}
                onRelease={release}
              />
              <p className="max-w-md text-center text-sm leading-relaxed text-zinc-500">
                Open this page in a second tab and join the same channel, then hold PTT.
              </p>
            </div>

            {!isSupported ? (
              <div
                role="alert"
                className="rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-4 py-3 text-sm text-amber-200"
              >
                This browser does not support the PTT audio stack. Use a modern browser with
                WebRTC, AudioContext, BroadcastChannel, and microphone access.
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
              >
                {error}
              </div>
            ) : null}
          </section>
        </div>

        <footer className="flex items-center justify-center gap-3 pb-2 pt-1 text-[11px] uppercase tracking-[0.3em] text-zinc-600">
          <span aria-hidden="true" className="h-px w-6 bg-white/10" />
          Direct Connect console
          <span aria-hidden="true" className="h-px w-6 bg-white/10" />
        </footer>
      </div>

      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsDialog open onOpenChange={setSettingsOpen} hotkeyError={hotkeyError} />
        </Suspense>
      ) : null}
    </div>
  );
}
