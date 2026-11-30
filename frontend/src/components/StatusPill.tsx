import { Badge } from './ui/badge';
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
  const dotClass = cn(
    'size-2.5 rounded-full shrink-0',
    connection === 'connected' && 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]',
    connection === 'connecting' && 'bg-amber-400 animate-pulse',
    connection === 'error' && 'bg-red-400',
    connection === 'idle' && 'bg-neutral-500',
  );

  return (
    <div
      className="flex flex-wrap items-center justify-center gap-3"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <Badge variant="outline" className="gap-2 px-3 py-1 text-sm text-neutral-100 border-neutral-700 bg-neutral-900/80">
        <span className={dotClass} aria-hidden="true" />
        <span>{connectionLabel[connection]}</span>
      </Badge>

      {transmitting ? (
        <Badge className="bg-red-500/20 text-red-300 border border-red-500/40 px-3 py-1 text-sm font-semibold">
          TX
        </Badge>
      ) : null}

      {connection === 'connected' && latencyMs !== null ? (
        <span className="text-sm text-neutral-400 tabular-nums">~{latencyMs} ms</span>
      ) : null}
    </div>
  );
}
