import { Redis } from 'ioredis';
import { archiverConfig } from '../config/env.js';

export const redis = new Redis(archiverConfig.redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: false
});

redis.on('error', (err) => {
  console.error('[Archiver Redis Error]', err.message);
});

export async function ensureArchiverGroup(): Promise<void> {
  try {
    await redis.xgroup('CREATE', archiverConfig.streamRaw, archiverConfig.consumerGroup, '0', 'MKSTREAM');
    console.log(`[Archiver] Created consumer group "${archiverConfig.consumerGroup}" on "${archiverConfig.streamRaw}"`);
  } catch (err) {
    const msg = (err as Error).message || '';
    if (!msg.includes('BUSYGROUP')) throw err;
  }
}
