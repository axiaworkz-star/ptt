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
        'relative flex size-52 sm:size-64 select-none flex-col items-center justify-center rounded-full border-4 text-center font-semibold transition-all duration-150',
        'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-400/60 focus-visible:ring-offset-4 focus-visible:ring-offset-neutral-950',
        'disabled:cursor-not-allowed disabled:opacity-45 disabled:border-neutral-700 disabled:bg-neutral-800 disabled:text-neutral-500 disabled:shadow-none',
        connected && !transmitting &&
          'border-emerald-400/70 bg-emerald-500 text-neutral-950 shadow-[0_0_0_8px_rgba(16,185,129,0.12),0_20px_50px_rgba(16,185,129,0.25)] hover:bg-emerald-400 active:scale-95',
        connected && transmitting &&
          'border-red-400/80 bg-red-500 text-white shadow-[0_0_0_10px_rgba(239,68,68,0.18),0_20px_50px_rgba(239,68,68,0.35)] scale-95',
      )}
      style={{ touchAction: 'none' }}
    >
      <span className="text-4xl sm:text-5xl tracking-widest">
        {connected ? 'TALK' : 'OFFLINE'}
      </span>
      <span className="mt-2 text-xs sm:text-sm font-medium tracking-wide opacity-80">
        {connected ? (transmitting ? 'Release to stop' : 'Hold to talk') : 'Connect to transmit'}
      </span>
    </button>
  );
}
