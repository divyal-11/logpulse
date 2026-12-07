import { randomUUID } from 'node:crypto';
import { REDIS_KEYS } from '@logpulse/schema';
import { redis } from './redis.js';
import { archiverConfig } from '../config/env.js';
import { computeSafeTrimMinId, type GroupWatermarkInput } from './stream-trim.js';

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

/**
 * Trims entries strictly older than the slowest required consumer group's acked watermark.
 * Prevents MAXLEN from ever evicting entries still needed by group:parsers or group:archiver.
 */
export async function safeTrimConsumedStreamEntries(
  requiredGroups: string[] = [REDIS_KEYS.CONSUMER_GROUP_PARSERS, archiverConfig.consumerGroup]
): Promise<{ trimmed: number; minId: string | null }> {
  const len = await redis.xlen(archiverConfig.streamRaw);
  if (len <= archiverConfig.safeTrimMinLen) return { trimmed: 0, minId: null };

  const rawGroups = (await redis.xinfo('GROUPS', archiverConfig.streamRaw)) as unknown[];
  const inputs: GroupWatermarkInput[] = [];

  for (const raw of rawGroups) {
    if (!Array.isArray(raw)) continue;
    const map: Record<string, unknown> = {};
    for (let i = 0; i < raw.length; i += 2) map[String(raw[i])] = raw[i + 1];
    const name = String(map.name ?? '');
    if (!requiredGroups.includes(name)) continue;

    let oldestPendingId: string | null = null;
    if (Number(map.pending ?? 0) > 0) {
      const pendingRows = (await redis.xpending(archiverConfig.streamRaw, name, '-', '+', 1)) as unknown[][];
      if (Array.isArray(pendingRows) && pendingRows.length > 0 && pendingRows[0]?.[0]) {
        oldestPendingId = String(pendingRows[0][0]);
      }
    }
    inputs.push({
      name,
      lastDeliveredId: String(map['last-delivered-id'] ?? '0-0'),
      oldestPendingId
    });
  }

  const safeMinId = computeSafeTrimMinId(inputs, requiredGroups);
  if (!safeMinId) return { trimmed: 0, minId: null };

  const trimmed = await redis.xtrim(archiverConfig.streamRaw, 'MINID', '~', safeMinId);
  return { trimmed: Number(trimmed ?? 0), minId: safeMinId };
}
