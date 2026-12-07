import os from 'node:os';
import * as dotenv from 'dotenv';
import { REDIS_KEYS } from '@logpulse/schema';

dotenv.config({ path: '../../.env' });

const flushSize = Number(process.env.WORKER_FLUSH_SIZE) || 500;
const flushIntervalMs = Number(process.env.WORKER_FLUSH_INTERVAL_MS) || 100;
const useAccumulator = process.env.WORKER_USE_ACCUMULATOR !== 'false';
const configuredBatch = Number(process.env.WORKER_BATCH_SIZE) || (useAccumulator ? flushSize : 50);
const configuredBlock = Number(process.env.WORKER_BLOCK_MS) || (useAccumulator ? flushIntervalMs : 2000);

// Safety invariant: janitorMinIdleMs (60,000ms) >> flushIntervalMs (100ms) + UNNEST flush (~25ms)
// so healthy in-flight micro-batches are never reclaimed early.
export const workerConfig = {
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  streamRaw: process.env.REDIS_STREAM_RAW || REDIS_KEYS.STREAM_RAW_LOGS,
  streamDeadLetter: process.env.REDIS_STREAM_DEAD_LETTER || REDIS_KEYS.STREAM_DEAD_LETTER,
  consumerGroup: process.env.REDIS_CONSUMER_GROUP || REDIS_KEYS.CONSUMER_GROUP_PARSERS,
  consumerName: `${os.hostname()}-${process.pid}`,
  useAccumulator,
  sinkMode: (process.env.WORKER_SINK_MODE === 'values' ? 'values' : 'unnest') as 'unnest' | 'values',
  flushSize,
  flushIntervalMs,
  readBatchSize: useAccumulator ? Math.max(configuredBatch, flushSize) : configuredBatch,
  blockMs: useAccumulator ? Math.min(configuredBlock, flushIntervalMs) : configuredBlock,
  janitorIntervalMs: Number(process.env.JANITOR_INTERVAL_MS) || 30_000,
  janitorMinIdleMs: Number(process.env.JANITOR_MIN_IDLE_MS) || 60_000,
  maxDeliveryAttempts: Number(process.env.WORKER_MAX_RETRIES) || 3,
  // TEST-ONLY FAULT HOOK (off by default): aborts worker immediately after DB insert succeeds and before XACK.
  testFaultAfterInsertBeforeAck: process.env.WORKER_TEST_FAULT_AFTER_INSERT_BEFORE_XACK === 'true'
} as const;
