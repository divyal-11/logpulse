import { redis } from './redis.js';
import { config } from '../config/env.js';

function parseGroupEntry(entry: unknown): Record<string, unknown> {
  if (!Array.isArray(entry)) return (entry ?? {}) as Record<string, unknown>;
  const map: Record<string, unknown> = {};
  for (let i = 0; i < entry.length; i += 2) {
    map[String(entry[i])] = entry[i + 1];
  }
  return map;
}

/**
 * Queries XINFO GROUPS for consumer backlog (lag + pending).
 * When Redis reports lag: null (e.g. after MAXLEN trimming), counts truly unread entries via XRANGE
 * instead of XLEN, because XLEN never shrinks when entries are acked.
 */
export async function fetchGroupBacklog(): Promise<number> {
  let rawGroups: unknown[];
  try {
    rawGroups = (await redis.xinfo('GROUPS', config.streamKey)) as unknown[];
  } catch (err) {
    const msg = (err as Error).message || '';
    if (msg.includes('no such key') || msg.includes('NOGROUP')) return 0;
    throw err;
  }

  const group = rawGroups.map(parseGroupEntry).find((g) => g.name === config.consumerGroup);
  if (!group) return 0;

  const pending = Number(group.pending ?? 0);
  if (group.lag !== null && group.lag !== undefined) {
    return Number(group.lag) + pending;
  }

  const lastDeliveredId = String(group['last-delivered-id'] || '0-0');
  const startId = lastDeliveredId === '0-0' ? '-' : `(${lastDeliveredId}`;
  const maxCheck = config.streamMaxBacklog + 1;
  const unread = (await redis.xrange(config.streamKey, startId, '+', 'COUNT', maxCheck)) as unknown[];

  return unread.length > config.streamMaxBacklog
    ? config.streamMaxBacklog + 1 + pending
    : unread.length + pending;
}
