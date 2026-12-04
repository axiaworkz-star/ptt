import type { KeyboardEvent, PointerEvent } from 'react';
import { cn } from '../lib/utils';

interface PTTButtonProps {
  connected: boolean;
  transmitting: boolean;
  onPress(): void;
  onRelease(): void;
}

export function PTTButton({ connected, transmitting, onPress, onRelease }: PTTButtonProps) {
  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!connected) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    onPress();
  };

  const handlePointerUp = () => {
    onRelease();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (event.repeat) return;
    event.preventDefault();
    onPress();
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    onRelease();
  };

  const ready = connected && !transmitting;

  return (
    <button
      type="button"
      disabled={!connected}
      aria-pressed={transmitting}
      aria-label="Push to talk — hold"
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={onRelease}
      className={cn(
        'group relative flex size-56 select-none items-center justify-center rounded-full outline-none transition-transform duration-200 ease-out sm:size-72',
        'focus-visible:ring-4 focus-visible:ring-amber-400/60 focus-visible:ring-offset-4 focus-visible:ring-offset-[#08090b]',
        connected && 'active:scale-95',
        transmitting && 'scale-95',
        !connected && 'cursor-not-allowed',
      )}
      style={{ touchAction: 'none' }}
    >
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-0 rounded-full border transition-all duration-200 ease-out',
          ready &&
            'border-emerald-400/25 shadow-[0_0_44px_rgba(16,185,129,0.38),inset_0_0_34px_rgba(16,185,129,0.14)]',
          connected &&
            transmitting &&
            'border-red-400/40 shadow-[0_0_58px_rgba(239,68,68,0.48),inset_0_0_34px_rgba(239,68,68,0.2)]',
          !connected && 'border-white/[0.06] shadow-none',
        )}
      />

      {transmitting ? (
        <>
          <span
            aria-hidden="true"
            className="ptt-pulse absolute inset-0 rounded-full border border-red-400/50"
          />
          <span
            aria-hidden="true"
            className="ptt-pulse ptt-pulse-delay absolute inset-0 rounded-full border border-red-400/30"
          />
        </>
      ) : null}

      <span
        aria-hidden="true"
        className={cn(
          'ptt-disc absolute inset-[10px] rounded-full border',
          ready && 'ptt-disc-ready border-white/15',
          connected && transmitting && 'ptt-disc-tx border-white/20',
          !connected && 'ptt-disc-offline border-white/[0.05]',
        )}
      />
      <span
        aria-hidden="true"
        className="absolute inset-[10px] rounded-full ring-1 ring-white/10 ring-inset"
      />

      <span className="relative flex flex-col items-center px-6 text-center">
        <span
          className={cn(
            'text-[10px] font-semibold uppercase tracking-[0.35em] transition-colors duration-200',
            ready && 'text-emerald-950/70',
            connected && transmitting && 'text-white/70',
            !connected && 'text-zinc-600',
          )}
        >
          {connected ? (transmitting ? 'On air' : 'Ready') : 'Standby'}
        </span>
        <span
          className={cn(
            'mt-1 text-4xl font-black tracking-[0.12em] transition-colors duration-200 sm:text-5xl',
            ready && 'text-emerald-950',
            connected && transmitting && 'text-white drop-shadow-[0_2px_8px_rgba(0,0,0,0.35)]',
            !connected && 'text-zinc-600',
          )}
        >
          {connected ? 'TALK' : 'OFFLINE'}
        </span>
        <span
          className={cn(
            'mt-2 max-w-[10rem] text-xs font-medium tracking-wide transition-colors duration-200 sm:text-sm',
            ready && 'text-emerald-950/70',
            connected && transmitting && 'text-white/80',
            !connected && 'text-zinc-600',
          )}
        >
          {connected ? (transmitting ? 'Release to stop' : 'Hold to talk') : 'Connect to transmit'}
        </span>
      </span>
    </button>
  );
}
