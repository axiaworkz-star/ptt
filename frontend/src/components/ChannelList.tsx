import { useState, type FormEvent } from 'react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Separator } from './ui/separator';
import { cn } from '../lib/utils';
import type { ChannelKind } from '../models/channel';
import { effectiveGain, useChannels } from '../viewmodels/useChannels';

interface ChannelListProps {
  connected: boolean;
}

export function ChannelList({ connected }: ChannelListProps) {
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
    if (!connected || trimmed.length === 0) {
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

  return (
    <Card className="bg-neutral-900/70 border-neutral-800 ring-neutral-800 shadow-2xl shadow-black/30">
      <CardHeader>
        <CardTitle className="text-lg sm:text-xl">Channels</CardTitle>
        <CardDescription className="text-neutral-400">
          Create and join channels. Volume and mute settings stay on this device.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <form onSubmit={handleCreate} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <Label htmlFor="new-channel-name" className="text-neutral-200">New channel</Label>
            <Input
              id="new-channel-name"
              name="channelName"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              disabled={!connected}
              placeholder="dispatch"
              className="bg-neutral-950 border-neutral-700 text-neutral-100 placeholder:text-neutral-500"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-channel-kind" className="text-neutral-200">Kind</Label>
            <select
              id="new-channel-kind"
              aria-label="Channel kind"
              value={kind}
              onChange={(event) => setKind(event.target.value as ChannelKind)}
              disabled={!connected}
              className="h-8 rounded-lg border border-neutral-700 bg-neutral-950 px-2.5 text-sm text-neutral-100 outline-none focus-visible:border-emerald-400 focus-visible:ring-3 focus-visible:ring-emerald-400/40 disabled:opacity-50"
            >
              <option value="public">Public</option>
              <option value="private">Private</option>
            </select>
          </div>
          <Button
            type="submit"
            aria-label="Create channel"
            disabled={!connected || name.trim().length === 0}
            className="bg-emerald-500 text-neutral-950 hover:bg-emerald-400"
          >
            Create
          </Button>
        </form>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <Label htmlFor="join-token" className="text-neutral-200">Invite token (private channels)</Label>
            <Input
              id="join-token"
              name="inviteToken"
              value={joinToken}
              onChange={(event) => setJoinToken(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={!connected}
              placeholder="Paste an invite token"
              className="bg-neutral-950 border-neutral-700 text-neutral-100 placeholder:text-neutral-500"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            aria-label="Mute all but me"
            aria-pressed={muteAllButMe}
            onClick={toggleMuteAllButMe}
            className={cn(
              'border-neutral-700 bg-neutral-950 text-neutral-200',
              muteAllButMe && 'border-amber-500/60 bg-amber-500/10 text-amber-200',
            )}
          >
            {muteAllButMe ? 'Unmute others' : 'Mute all but me'}
          </Button>
        </div>

        {lastInviteToken !== null ? (
          <div
            role="status"
            className="flex flex-col gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 sm:flex-row sm:items-center"
          >
            <div className="flex-1 space-y-1">
              <p className="text-sm text-emerald-200">Save this invite token — it will not be shown again.</p>
              <code className="block select-all break-all font-mono text-sm text-emerald-100">{lastInviteToken}</code>
            </div>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" aria-label="Copy invite token" onClick={handleCopy} className="border-emerald-500/40 bg-neutral-950 text-emerald-200">
                Copy
              </Button>
              <Button type="button" size="sm" variant="ghost" aria-label="Dismiss invite token" onClick={clearInviteToken} className="text-neutral-300">
                Dismiss
              </Button>
            </div>
          </div>
        ) : null}

        {error !== null ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
          >
            <span>{error}</span>
            <Button type="button" size="xs" variant="ghost" aria-label="Dismiss error" onClick={clearError} className="text-red-200">
              Dismiss
            </Button>
          </div>
        ) : null}

        <Separator className="bg-neutral-800" />

        <ul role="list" aria-label="Channels" className="flex flex-col gap-3">
          {channels.length === 0 ? (
            <li role="listitem" className="rounded-lg border border-dashed border-neutral-800 px-4 py-6 text-center text-sm text-neutral-500">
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
                  'rounded-lg border border-neutral-800 bg-neutral-950/60 px-4 py-3',
                  isCurrent && 'border-emerald-500/60 bg-emerald-500/5',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-neutral-100">{channel.name}</span>
                    <Badge
                      variant={channel.kind === 'private' ? 'secondary' : 'outline'}
                      className="border-neutral-700 text-neutral-300"
                    >
                      {channel.kind}
                    </Badge>
                    <span className="text-xs text-neutral-400 tabular-nums">
                      {channel.member_count} {channel.member_count === 1 ? 'member' : 'members'}
                    </span>
                    {isCurrent ? (
                      <Badge className="border border-emerald-500/40 bg-emerald-500/20 text-emerald-300">Current</Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={isCurrent ? `Leave channel ${channel.name}` : `Join channel ${channel.name}`}
                      disabled={!connected}
                      onClick={() => {
                        if (isCurrent) {
                          leave(channel.id);
                        } else {
                          const token = joinToken.trim();
                          join(channel.id, token.length > 0 ? token : undefined);
                        }
                      }}
                      className="border-neutral-700 bg-neutral-950 text-neutral-200"
                    >
                      {isCurrent ? 'Leave' : 'Join'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      aria-label={`Delete channel ${channel.name}`}
                      disabled={!connected}
                      onClick={() => deleteChannel(channel.id)}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
                <div className="mt-3 flex items-center gap-3">
                  <Label htmlFor={`volume-${channel.id}`} className="shrink-0 text-xs text-neutral-400">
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
                    className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-neutral-700 accent-emerald-400"
                  />
                  <span className="w-8 text-right text-xs text-neutral-400 tabular-nums">{Math.round(gain * 100)}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-label={`${isMuted ? 'Unmute' : 'Mute'} channel ${channel.name}`}
                    aria-pressed={isMuted}
                    onClick={() => toggleMuteChannel(channel.id)}
                    className={cn('text-neutral-300', isMuted && 'text-red-300')}
                  >
                    {isMuted ? 'Unmute' : 'Mute'}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
