import { useEffect, useState, type FormEvent } from 'react';
import { useRadio } from '../viewmodels/useRadio';
import { useChannels } from '../viewmodels/useChannels';
import { ChannelList } from '../components/ChannelList';
import { PTTButton } from '../components/PTTButton';
import { StatusPill } from '../components/StatusPill';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Separator } from '../components/ui/separator';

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
  const [channelId, setChannelId] = useState('ch-1');

  const isConnecting = connection === 'connecting';
  const isConnected = connection === 'connected';
  const canSubmit = channelId.trim().length > 0 && !isConnecting && isSupported;

  useEffect(() => {
    if (!isConnected) {
      return;
    }
    const signaling = getSignaling();
    if (signaling === null || typeof signaling.listChannels !== 'function') {
      return;
    }
    const detach = attachTransport(signaling);
    list();
    return detach;
  }, [isConnected, getSignaling, attachTransport, list]);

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

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 px-4 py-8 sm:py-12">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
        <header className="text-center space-y-2">
          <p className="text-xs font-semibold tracking-[0.35em] text-emerald-400 uppercase">Direct Connect</p>
          <h1 className="text-4xl sm:text-5xl font-bold tracking-tight">PTT</h1>
          <p className="text-neutral-400 text-sm sm:text-base">Push-to-Talk</p>
        </header>

        <Card className="bg-neutral-900/70 border-neutral-800 ring-neutral-800 shadow-2xl shadow-black/30">
          <CardHeader className="text-center">
            <CardTitle className="text-lg sm:text-xl">Radio Channel</CardTitle>
            <CardDescription className="text-neutral-400">
              Join a channel, then hold the button to transmit.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <form onSubmit={handleSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-2">
                <Label htmlFor="channel-id" className="text-neutral-200">Channel ID</Label>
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
                  className="bg-neutral-950 border-neutral-700 text-neutral-100 placeholder:text-neutral-500"
                />
              </div>
              <Button
                type="submit"
                disabled={!canSubmit && !isConnected}
                variant={isConnected ? 'destructive' : 'default'}
                className={isConnected ? '' : 'bg-emerald-500 text-neutral-950 hover:bg-emerald-400'}
              >
                {isConnecting ? 'Connecting…' : isConnected ? 'Disconnect' : 'Connect'}
              </Button>
            </form>

            <StatusPill connection={connection} transmitting={transmitting} latencyMs={latencyMs} />

            <Separator className="bg-neutral-800" />

            <div className="flex flex-col items-center gap-5 py-2">
              <PTTButton
                connected={isConnected}
                transmitting={transmitting}
                onPress={press}
                onRelease={release}
              />
              <p className="text-center text-sm text-neutral-400 max-w-md">
                Open this page in a second tab and join the same channel, then hold PTT.
              </p>
            </div>

            {!isSupported ? (
              <div
                role="alert"
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
              >
                This browser does not support the PTT audio stack. Use a modern browser with WebRTC, AudioContext, BroadcastChannel, and microphone access.
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
              >
                {error}
              </div>
            ) : null}
          </CardContent>
        </Card>

        <ChannelList connected={isConnected} />
      </div>
    </div>
  );
}
