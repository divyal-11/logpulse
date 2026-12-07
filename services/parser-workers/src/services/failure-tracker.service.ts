import { redis } from '../lib/redis.js';
import type { FailureKind } from '../lib/errors.js';

export interface FailureRecord {
  lastKind: FailureKind;
  dataFailures: number;
}

const KEY_PREFIX = 'logpulse:fail:';
const RECORD_TTL_SECONDS = 86_400; // 24h safety TTL

export async function recordFailure(streamIds: string[], kind: FailureKind): Promise<void> {
  if (streamIds.length === 0) return;
  const pipeline = redis.pipeline();

  for (const id of streamIds) {
    const key = `${KEY_PREFIX}${id}`;
    pipeline.hset(key, 'lastKind', kind);
    if (kind === 'data') {
      pipeline.hincrby(key, 'dataFailures', 1);
    }
    pipeline.expire(key, RECORD_TTL_SECONDS);
  }

  await pipeline.exec();
}

export async function getFailureRecord(streamId: string): Promise<FailureRecord | null> {
  const data = await redis.hgetall(`${KEY_PREFIX}${streamId}`);
  if (!data || !data.lastKind) return null;

  return {
    lastKind: data.lastKind === 'data' ? 'data' : 'transient',
    dataFailures: Number(data.dataFailures) || 0
  };
}

export async function clearFailureRecords(streamIds: string[]): Promise<void> {
  if (streamIds.length === 0) return;
  await redis.del(...streamIds.map((id) => `${KEY_PREFIX}${id}`));
}
