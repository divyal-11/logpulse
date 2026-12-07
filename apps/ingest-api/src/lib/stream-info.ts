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

async function computeSingleGroupBacklog(group: Record<string, unknown>): Promise<number> {
  const pending = Number(group.pending ?? 0);
  if (group.lag !== null && group.lag !== undefined) {
    return Number(group.lag) + pending;
  }

  // When Redis reports lag: null (e.g. after MAXLEN trimming), count truly unread entries
  // via XRANGE instead of XLEN, because XLEN never shrinks when entries are acked.
  const lastDeliveredId = String(group['last-delivered-id'] || '0-0');
  const startId = lastDeliveredId === '0-0' ? '-' : `(${lastDeliveredId}`;
  const maxCheck = config.streamMaxBacklog + 1;
  const unread = (await redis.xrange(config.streamKey, startId, '+', 'COUNT', maxCheck)) as unknown[];

  return unread.length > config.streamMaxBacklog
    ? config.streamMaxBacklog + 1 + pending
    : unread.length + pending;
}

/**
 * Queries XINFO GROUPS for consumer backlog (lag + pending) across both group:parsers
 * and group:archiver, returning the highest backlog of the two.
 *
 * Why max across both groups: group:parsers and group:archiver read independently from
 * stream:logs:raw. If parsers are caught up while the archiver lags behind (for example
 * during a MinIO outage), Redis MAXLEN trimming or memory eviction would drop raw entries
 * before they reach cold storage unless backpressure protects the slowest consumer group.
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

  const parsedGroups = rawGroups.map(parseGroupEntry);
  const monitoredNames = new Set([config.consumerGroup, config.archiverConsumerGroup]);
  const activeGroups = parsedGroups.filter((g) => monitoredNames.has(String(g.name ?? '')));
  if (activeGroups.length === 0) return 0;

  const backlogs = await Promise.all(activeGroups.map((g) => computeSingleGroupBacklog(g)));
  return Math.max(...backlogs);
}
