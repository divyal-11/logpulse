import { redis } from './redis.js';
import { workerConfig } from '../config/env.js';

type PendingTuple = [string, string, number, number];
export type AutoClaimResult = [string, [string, string[] | null][], string[]?];

/**
 * Queries XPENDING for delivery counts across a set of stream IDs.
 */
export async function getPendingDeliveryCounts(streamIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (streamIds.length === 0) return counts;

  const minId = streamIds[0];
  const maxId = streamIds[streamIds.length - 1];
  const rows = (await redis.xpending(
    workerConfig.streamRaw,
    workerConfig.consumerGroup,
    minId,
    maxId,
    streamIds.length + 10
  )) as PendingTuple[];

  for (const [id, , , deliveryCount] of rows) {
    counts.set(id, Number(deliveryCount));
  }
  return counts;
}

/**
 * Reclaims idle pending entries for this consumer via XAUTOCLAIM.
 */
export async function autoClaimIdleEntries(startId = '0-0'): Promise<AutoClaimResult> {
  return (await redis.xautoclaim(
    workerConfig.streamRaw,
    workerConfig.consumerGroup,
    workerConfig.consumerName,
    workerConfig.janitorMinIdleMs,
    startId,
    'COUNT',
    workerConfig.readBatchSize
  )) as AutoClaimResult;
}
