/**
 * API client for the PTT server (signaling).
 *
 * Phase 0 stub: the server does not exist yet (scaffolded in Phase 0,
 * Phase 2 implements the WS protocol). The client is typed against the
 * expected JSON wire format so the viewmodels can be built incrementally.
 */

export const API_BASE_URL =
  process.env.VITE_PTT_API_URL ?? 'http://localhost:8443';

export interface ServerError {
  code: string;
  message: string;
}

export type ApiResponse<T> = T | ServerError;

/**
 * Minimal HTTP fetch wrapper with JSON handling and error normalization.
 * Replaced/augmented by the WS client in Phase 2.
 */
export async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}
