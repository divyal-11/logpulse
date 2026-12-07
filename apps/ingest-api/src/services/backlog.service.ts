import { fetchGroupBacklog } from '../lib/stream-info.js';

const CACHE_TTL_MS = 1000;

let cachedBacklog: { value: number; expiresAt: number } | null = null;
let inFlightFetch: Promise<number> | null = null;

export function resetBacklogCache(): void {
  cachedBacklog = null;
  inFlightFetch = null;
}

/**
 * Returns stream backlog (lag + pending), cached for ~1s.
 * Concurrent callers during a cache refresh share one in-flight Redis query.
 */
export async function getStreamBacklog(nowMs = Date.now()): Promise<number> {
  if (cachedBacklog && nowMs < cachedBacklog.expiresAt) {
    return cachedBacklog.value;
  }

  if (!inFlightFetch) {
    inFlightFetch = fetchGroupBacklog()
      .then((value) => {
        cachedBacklog = { value, expiresAt: nowMs + CACHE_TTL_MS };
        return value;
      })
      .finally(() => {
        inFlightFetch = null;
      });
  }

  return inFlightFetch;
}
