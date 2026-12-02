import os from 'node:os';
import * as dotenv from 'dotenv';
import { REDIS_KEYS } from '@logpulse/schema';

dotenv.config({ path: '../../.env' });

export const workerConfig = {
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  streamRaw: process.env.REDIS_STREAM_RAW || REDIS_KEYS.STREAM_RAW_LOGS,
  streamDeadLetter: process.env.REDIS_STREAM_DEAD_LETTER || REDIS_KEYS.STREAM_DEAD_LETTER,
  consumerGroup: process.env.REDIS_CONSUMER_GROUP || REDIS_KEYS.CONSUMER_GROUP_PARSERS,
  consumerName: `${os.hostname()}-${process.pid}`,
  readBatchSize: Number(process.env.WORKER_BATCH_SIZE) || 50,
  blockMs: Number(process.env.WORKER_BLOCK_MS) || 2000,
  janitorIntervalMs: Number(process.env.JANITOR_INTERVAL_MS) || 30_000,
  janitorMinIdleMs: Number(process.env.JANITOR_MIN_IDLE_MS) || 60_000,
  maxDeliveryAttempts: Number(process.env.WORKER_MAX_RETRIES) || 3
} as const;
