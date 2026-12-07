import * as dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

export const config = {
  port: Number(process.env.INGEST_API_PORT) || 4000,
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  rateLimitPerMinute: Number(process.env.INGEST_RATE_LIMIT_PER_MINUTE) || 5000,
  streamKey: process.env.REDIS_STREAM_RAW || 'stream:logs:raw',
  consumerGroup: process.env.REDIS_CONSUMER_GROUP || 'group:parsers',
  archiverConsumerGroup: process.env.REDIS_ARCHIVER_CONSUMER_GROUP || 'group:archiver',
  // Backpressure pauses ingestion before Redis hits its 512MB noeviction memory cap;
  // watermark-safe XTRIM MINID ~ in services/archiver handles stream reclamation once both groups consume entries.
  streamMaxBacklog: Number(process.env.STREAM_MAX_BACKLOG ?? 200_000),
  backpressureRetryAfterSeconds: Number(process.env.BACKPRESSURE_RETRY_AFTER_SECONDS ?? 5)
} as const;
