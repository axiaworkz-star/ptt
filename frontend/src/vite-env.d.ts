/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** `"1"` forces TURN relay gathering; the dev-only `?ice=relay` is equivalent. */
  readonly VITE_PTT_FORCE_RELAY?: string;
}
