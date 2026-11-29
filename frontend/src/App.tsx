import { useState } from 'react';

/**
 * Phase 0 placeholder — the actual radio UI is built in Phase 4.
 * This proves the build pipeline works end to end.
 */
export default function App() {
  const [transmitting, setTransmitting] = useState(false);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-neutral-950 p-8 text-neutral-100">
      <div className="text-center">
        <h1 className="text-4xl font-semibold tracking-wide">PTT</h1>
        <p className="mt-2 text-neutral-400">
          Push-to-talk walkie-talkie · Phase 0 scaffold
        </p>
      </div>

      <button
        type="button"
        onClick={() => setTransmitting((t) => !t)}
        className="rounded-full bg-emerald-500 px-12 py-6 text-lg font-semibold text-white shadow-lg shadow-emerald-500/30 transition active:scale-95"
        style={{ background: transmitting ? 'rgb(239 68 68)' : 'rgb(10 180 112)' }}
        aria-pressed={transmitting}
      >
        {transmitting ? 'Releasing…' : 'Push to Talk'}
      </button>

      <p className="text-sm text-neutral-500">
        {transmitting ? 'Transmitting (placeholder)' : 'Idle (placeholder)'}
      </p>
    </div>
  );
}
