function randomPeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `peer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let tabPeerId: string | null = null;

/**
 * One peer identity per browser tab, shared by the channel-control socket and
 * the media socket so channels created before connecting stay owned by the
 * same peer. A module-level value keeps tabs isolated (no storage).
 */
export function getTabPeerId(): string {
  tabPeerId ??= randomPeerId();
  return tabPeerId;
}
