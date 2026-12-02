import { Redis } from 'ioredis';
import { workerConfig } from '../config/env.js';

export const redis = new Redis(workerConfig.redisUrl, {
  maxRetriesPerRequest: 3,
  retryStrategy(times) {
    return Math.min(times * 50, 2000);
  }
});

redis.on('error', (err) => {
  console.error('[Worker Redis Error]', err.message);
});

/**
 * Ensures the consumer group and underlying stream exist.
 * Ignores BUSYGROUP when the group already exists.
 */
export async function ensureConsumerGroup(): Promise<void> {
  try {
    await redis.xgroup(
      'CREATE',
      workerConfig.streamRaw,
      workerConfig.consumerGroup,
      '0',
      'MKSTREAM'
    );
    console.log(`[Worker] Created consumer group ${workerConfig.consumerGroup}`);
  } catch (err) {
    const message = (err as Error).message || '';
    if (!message.includes('BUSYGROUP')) {
      throw err;
    }
  }
}
