import { useState, type FormEvent } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { cn } from '../lib/utils';
import type { ChannelKind } from '../models/channel';
import { effectiveGain, useChannels } from '../viewmodels/useChannels';

interface ChannelListProps {
  connected: boolean;
  onConnectChannel: (channelId: string, inviteToken?: string) => void;
}

export function ChannelList({ connected, onConnectChannel }: ChannelListProps) {
  const {
    channels,
    currentChannelId,
    error,
    lastInviteToken,
    volumes,
    mutedChannels,
    muteAllButMe,
    create,
    join,
    leave,
    delete: deleteChannel,
    setChannelVolume,
    toggleMuteChannel,
    toggleMuteAllButMe,
    clearInviteToken,
    clearError,
  } = useChannels();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ChannelKind>('public');
  const [joinToken, setJoinToken] = useState('');

  const handleCreate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      return;
    }
    create(trimmed, kind);
    setName('');
  };

  const handleCopy = () => {
    if (lastInviteToken === null) {
      return;
    }
    const clipboard = navigator.clipboard;
    if (clipboard !== undefined) {
      void clipboard.writeText(lastInviteToken).catch(() => undefined);
    }
  };

  const fieldClass =
    'h-9 rounded-lg border-white/10 bg-black/30 text-zinc-100 placeholder:text-zinc-600 focus-visible:border-amber-400/60 focus-visible:ring-3 focus-visible:ring-amber-400/20';

  return (
    <section className="ptt-panel flex flex-col gap-5 p-5 sm:p-6">
      <header className="flex items-start justify-between gap-3">
        <div className="space-y-1.5">
          <p className="ptt-eyebrow">Channel dialer</p>
          <h2 className="text-lg font-semibold tracking-tight text-zinc-100 sm:text-xl">
            Channels
          </h2>
          <p className="max-w-xs text-sm leading-relaxed text-zinc-500">
            Create and join channels. Volume and mute settings stay on this device.
          </p>
        </div>
        <span className="mt-1 inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[11px] text-zinc-500">
          <span className="font-mono text-zinc-300 tabular-nums">{channels.length}</span>
          <span className="uppercase tracking-[0.18em]">nets</span>
        </span>
      </header>

      <form onSubmit={handleCreate} className="flex flex-col gap-3">
        <div className="space-y-2">
          <Label
            htmlFor="new-channel-name"
            className="text-[11px] font-medium uppercase tracking-[0.2em] text-zinc-500"
          >
            New channel
          </Label>
          <Input
            id="new-channel-name"
            name="channelName"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            placeholder="dispatch"
            className={fieldClass}
          />
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
          <div className="space-y-2">
            <Label
              htmlFor="new-channel-kind"
              className="text-[11px] font-medium uppercase tracking-[0.2em] text-zinc-500"
            >
              Kind
            </Label>
            <select
              id="new-channel-kind"
              aria-label="Channel kind"
              value={kind}
              onChange={(event) => setKind(event.target.value as ChannelKind)}
              className="h-9 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-sm text-zinc-100 outline-none focus-visible:border-amber-400/60 focus-visible:ring-3 focus-visible:ring-amber-400/20 disabled:opacity-50"
            >
              <option value="public">Public</option>
              <option value="private">Private</option>
            </select>
          </div>
          <Button
            type="submit"
            aria-label="Create channel"
            disabled={name.trim().length === 0}
            className="h-9 border-amber-300/40 bg-amber-400 px-3 text-zinc-950 shadow-[0_0_22px_rgba(251,191,36,0.25)] hover:bg-amber-300"
          >
            Create
          </Button>
        </div>
      </form>

      <div className="space-y-2">
        <Label
          htmlFor="join-token"
          className="text-[11px] font-medium uppercase tracking-[0.2em] text-zinc-500"
        >
          Invite token (private channels)
        </Label>
        <div className="flex flex-col gap-2">
          <Input
            id="join-token"
            name="inviteToken"
            value={joinToken}
            onChange={(event) => setJoinToken(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste an invite token"
            className={fieldClass}
          />
          <Button
            type="button"
            variant="outline"
            aria-label="Mute all but me"
            aria-pressed={muteAllButMe}
            onClick={toggleMuteAllButMe}
            className={cn(
              'h-9 justify-center border-white/10 bg-black/20 text-xs text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100',
              muteAllButMe && 'border-amber-400/40 bg-amber-400/10 text-amber-200',
            )}
          >
            {muteAllButMe ? 'Unmute others' : 'Mute all but me'}
          </Button>
        </div>
      </div>

      {lastInviteToken !== null ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-xl border border-emerald-400/30 bg-emerald-400/[0.07] px-3.5 py-3"
        >
          <p className="text-sm text-emerald-200">
            Save this invite token — it will not be shown again.
          </p>
          <code className="block select-all break-all font-mono text-sm text-emerald-100">
            {lastInviteToken}
          </code>
          <div className="flex gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              aria-label="Copy invite token"
              onClick={handleCopy}
              className="border-emerald-400/40 bg-black/30 text-emerald-200"
            >
              Copy
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Dismiss invite token"
              onClick={clearInviteToken}
              className="text-zinc-400 hover:text-zinc-100"
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}

      {error !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-3 text-sm text-red-200"
        >
          <span>{error}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Dismiss error"
            onClick={clearError}
            className="text-red-200 hover:text-red-100"
          >
            Dismiss
          </Button>
        </div>
      ) : null}

      <div
        aria-hidden="true"
        className="h-px w-full bg-gradient-to-r from-transparent via-amber-400/25 to-transparent"
      />

      <ul role="list" aria-label="Channels" className="flex flex-col gap-2.5">
        {channels.length === 0 ? (
          <li
            role="listitem"
            className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-zinc-500"
          >
            No channels yet. Create one above.
          </li>
        ) : null}
        {channels.map((channel) => {
          const isCurrent = channel.id === currentChannelId;
          const isMuted = mutedChannels[channel.id] === true;
          const gain = effectiveGain({
            channelId: channel.id,
            currentChannelId,
            volumes,
            mutedChannels,
            muteAllButMe,
          });
          return (
            <li
              key={channel.id}
              role="listitem"
              className={cn(
                'relative overflow-hidden rounded-xl border px-3.5 py-3 transition-colors duration-150',
                isCurrent
                  ? 'border-amber-400/30 bg-white/[0.06]'
                  : 'border-white/[0.07] bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]',
              )}
            >
              {isCurrent ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-2.5 left-0 w-[3px] rounded-r-full bg-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.8)]"
                />
              ) : null}

              <div className="flex items-start justify-between gap-2 pl-1">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] text-amber-400/80">{channel.id}</span>
                    {channel.kind === 'private' ? (
                      <span className="rounded-full border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[10px] uppercase tracking-[0.15em] text-zinc-400">
                        private
                      </span>
                    ) : null}
                    {isCurrent ? (
                      <span className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-1.5 py-0.5 text-[10px] uppercase tracking-[0.15em] text-emerald-300">
                        current
                      </span>
                    ) : null}
                  </div>
                  <p className="truncate text-sm font-medium text-zinc-100">{channel.name}</p>
                </div>
                <span className="shrink-0 rounded-full border border-white/10 bg-white/[0.03] px-2 py-0.5 text-[11px] tabular-nums text-zinc-400">
                  {channel.member_count} {channel.member_count === 1 ? 'member' : 'members'}
                </span>
              </div>

              <div className="mt-3 flex items-center gap-1.5 pl-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={
                    isCurrent ? `Leave channel ${channel.name}` : `Join channel ${channel.name}`
                  }
                  onClick={() => {
                    const token = joinToken.trim();
                    const inviteToken = token.length > 0 ? token : undefined;
                    if (isCurrent && connected) {
                      leave(channel.id);
                      return;
                    }
                    if (!connected) {
                      onConnectChannel(channel.id, inviteToken);
                      return;
                    }
                    join(channel.id, inviteToken);
                  }}
                  className="border-white/10 bg-black/30 text-zinc-200 hover:bg-white/[0.06] hover:text-zinc-50"
                >
                  {isCurrent ? 'Leave' : 'Join'}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  aria-label={`Delete channel ${channel.name}`}
                  onClick={() => deleteChannel(channel.id)}
                >
                  Delete
                </Button>
              </div>

              <div className="mt-3 flex items-center gap-2.5 pl-1">
                <Label
                  htmlFor={`volume-${channel.id}`}
                  className="shrink-0 text-[10px] uppercase tracking-[0.18em] text-zinc-500"
                >
                  Volume
                </Label>
                <input
                  id={`volume-${channel.id}`}
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={gain}
                  aria-label={`Volume for ${channel.name}`}
                  onChange={(event) => setChannelVolume(channel.id, Number(event.target.value))}
                  className="ptt-range h-3.5 flex-1 cursor-pointer"
                />
                <span className="w-7 text-right text-[11px] tabular-nums text-zinc-500">
                  {Math.round(gain * 100)}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={`${isMuted ? 'Unmute' : 'Mute'} channel ${channel.name}`}
                  aria-pressed={isMuted}
                  onClick={() => toggleMuteChannel(channel.id)}
                  className={cn(
                    'text-zinc-400 hover:text-zinc-100',
                    isMuted && 'text-red-400 hover:text-red-300',
                  )}
                >
                  {isMuted ? 'Unmute' : 'Mute'}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
