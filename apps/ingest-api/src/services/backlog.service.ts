import { redis } from '../lib/redis.js';
import { config } from '../config/env.js';

const CACHE_TTL_MS = 1000;

let cachedBacklog: { value: number; expiresAt: number } | null = null;

function parseGroupEntry(entry: unknown): Record<string, unknown> {
  if (!Array.isArray(entry)) return (entry ?? {}) as Record<string, unknown>;
  const map: Record<string, unknown> = {};
  for (let i = 0; i < entry.length; i += 2) {
    map[String(entry[i])] = entry[i + 1];
  }
  return map;
}

export function resetBacklogCache(): void {
  cachedBacklog = null;
}

/**
 * Computes consumer group backlog (lag + pending), cached for ~1s.
 * Treats missing stream/group as 0 backlog; throws on actual Redis failures.
 */
export async function getStreamBacklog(nowMs = Date.now()): Promise<number> {
  if (cachedBacklog && nowMs < cachedBacklog.expiresAt) {
    return cachedBacklog.value;
  }

  let rawGroups: unknown[];
  try {
    rawGroups = (await redis.xinfo('GROUPS', config.streamKey)) as unknown[];
  } catch (err) {
    const msg = (err as Error).message || '';
    if (msg.includes('no such key') || msg.includes('NOGROUP')) {
      cachedBacklog = { value: 0, expiresAt: nowMs + CACHE_TTL_MS };
      return 0;
    }
    throw err;
  }

  const group = rawGroups.map(parseGroupEntry).find((g) => g.name === config.consumerGroup);
  if (!group) {
    cachedBacklog = { value: 0, expiresAt: nowMs + CACHE_TTL_MS };
    return 0;
  }

  const pending = Number(group.pending ?? 0);
  // Redis can return lag: null after MAXLEN trimming or before a group reads;
  // fall back to XLEN + pending as a conservative upper bound.
  const backlog =
    group.lag === null || group.lag === undefined
      ? (await redis.xlen(config.streamKey)) + pending
      : Number(group.lag) + pending;

  cachedBacklog = { value: backlog, expiresAt: nowMs + CACHE_TTL_MS };
  return backlog;
}
