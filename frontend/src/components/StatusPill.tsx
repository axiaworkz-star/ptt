import { cn } from '../lib/utils';
import type { ConnectionState } from '../models/radio';

interface StatusPillProps {
  connection: ConnectionState;
  transmitting: boolean;
  latencyMs: number | null;
}

const connectionLabel: Record<ConnectionState, string> = {
  idle: 'Idle',
  connecting: 'Connecting…',
  connected: 'Connected',
  error: 'Error',
};

export function StatusPill({ connection, transmitting, latencyMs }: StatusPillProps) {
  return (
    <div
      className="flex flex-wrap items-center gap-2"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <span
        className={cn(
          'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 transition-colors duration-200',
          connection === 'connected' && 'border-emerald-400/25 bg-emerald-400/[0.07]',
          connection === 'connecting' && 'border-amber-400/25 bg-amber-400/[0.07]',
          connection === 'error' && 'border-red-400/25 bg-red-400/[0.07]',
          connection === 'idle' && 'border-white/10 bg-white/[0.03]',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'size-2 shrink-0 rounded-full',
            connection === 'connected' &&
              'bg-emerald-400 shadow-[0_0_10px_2px_rgba(52,211,153,0.7)]',
            connection === 'connecting' &&
              'bg-amber-400 shadow-[0_0_10px_2px_rgba(251,191,36,0.6)] motion-safe:animate-pulse',
            connection === 'error' && 'bg-red-400 shadow-[0_0_10px_2px_rgba(248,113,113,0.6)]',
            connection === 'idle' && 'bg-zinc-500',
          )}
        />
        <span
          className={cn(
            'text-sm font-medium',
            connection === 'connected' && 'text-emerald-200',
            connection === 'connecting' && 'text-amber-200',
            connection === 'error' && 'text-red-200',
            connection === 'idle' && 'text-zinc-400',
          )}
        >
          {connectionLabel[connection]}
        </span>
      </span>

      {transmitting ? (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-red-500/40 bg-red-500/15 px-2.5 py-1.5 text-xs font-semibold uppercase tracking-[0.2em] text-red-300">
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-red-400 motion-safe:animate-pulse"
          />
          TX
        </span>
      ) : null}

      {connection === 'connected' && latencyMs !== null ? (
        <span className="text-sm tabular-nums text-zinc-500">~{latencyMs} ms</span>
      ) : null}
    </div>
  );
}
