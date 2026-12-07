import os from 'node:os';
import * as dotenv from 'dotenv';
import { REDIS_KEYS } from '@logpulse/schema';

dotenv.config({ path: '../../.env' });

const chunkMaxBytes = Number(process.env.ARCHIVER_CHUNK_MAX_BYTES) || 1_048_576;
const flushIntervalMs = Number(process.env.ARCHIVER_FLUSH_INTERVAL_MS) || 300_000;
const configuredBlockMs = Number(process.env.ARCHIVER_BLOCK_MS) || 2_000;

// Safety invariant: default janitorMinIdleMs exceeds flushIntervalMs + upload/retry headroom
// so open partial chunks waiting up to 5 minutes are never prematurely reclaimed.
const janitorMinIdleMs = Number(process.env.ARCHIVER_JANITOR_MIN_IDLE_MS) || flushIntervalMs + 120_000;

export const archiverConfig = {
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  streamRaw: process.env.REDIS_STREAM_RAW || REDIS_KEYS.STREAM_RAW_LOGS,
  consumerGroup: process.env.REDIS_ARCHIVER_CONSUMER_GROUP || REDIS_KEYS.CONSUMER_GROUP_ARCHIVER,
  consumerName: `${os.hostname()}-${process.pid}`,
  s3Endpoint: process.env.S3_ENDPOINT || process.env.MINIO_ENDPOINT || 'http://localhost:9000',
  s3Region: process.env.S3_REGION || 'us-east-1',
  s3Bucket: process.env.MINIO_BUCKET_NAME || process.env.S3_BUCKET || 'logpulse-cold-archive',
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || process.env.MINIO_ROOT_USER || 'minioadmin',
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || process.env.MINIO_ROOT_PASSWORD || 'minioadmin',
  chunkMaxBytes,
  flushIntervalMs,
  readBatchSize: Number(process.env.ARCHIVER_BATCH_SIZE) || 500,
  blockMs: Math.min(configuredBlockMs, flushIntervalMs),
  janitorIntervalMs: Number(process.env.ARCHIVER_JANITOR_INTERVAL_MS) || 60_000,
  janitorMinIdleMs,
  safeTrimMinLen: Number(process.env.ARCHIVER_SAFE_TRIM_MIN_LEN) || 10_000,
  // TEST-ONLY FAULT HOOK (off by default): exits right after S3 PutObject succeeds and before XACK.
  testFaultAfterUploadBeforeAck: process.env.ARCHIVER_TEST_FAULT_AFTER_UPLOAD_BEFORE_XACK === 'true'
} as const;
