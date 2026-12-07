import { randomUUID } from 'node:crypto';
import { redis } from './redis.js';
import { archiverConfig } from '../config/env.js';

export interface StreamArchiveEntry {
  streamId: string;
  id: string;
  service_name: string;
  environment: string;
  hostname: string;
  raw: string;
  received_at: string;
}

export function decodeStreamEntry(streamId: string, fields: string[]): StreamArchiveEntry {
  const map: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    map[fields[i]] = fields[i + 1] ?? '';
  }

  return {
    streamId,
    id: map.id || randomUUID(),
    service_name: map.service_name || 'unknown-service',
    environment: map.environment || 'production',
    hostname: map.hostname || 'unknown-host',
    raw: map.raw ?? '',
    received_at: map.received_at || new Date().toISOString()
  };
}

export function compareStreamIds(a: string, b: string): number {
  const [msA = '0', seqA = '0'] = a.split('-');
  const [msB = '0', seqB = '0'] = b.split('-');
  const diffMs = Number(msA) - Number(msB);
  if (diffMs !== 0) return diffMs;
  return Number(seqA) - Number(seqB);
}

export async function ackArchiverMessages(streamIds: string[]): Promise<void> {
  if (streamIds.length === 0) return;
  await redis.xack(archiverConfig.streamRaw, archiverConfig.consumerGroup, ...streamIds);
}

export async function autoClaimIdleArchiverEntries(
  startId = '0-0',
  count = Math.max(archiverConfig.readBatchSize, 500)
): Promise<[string, [string, string[] | null][]]> {
  return (await redis.xautoclaim(
    archiverConfig.streamRaw,
    archiverConfig.consumerGroup,
    archiverConfig.consumerName,
    archiverConfig.janitorMinIdleMs,
    startId,
    'COUNT',
    count
  )) as [string, [string, string[] | null][]];
}
