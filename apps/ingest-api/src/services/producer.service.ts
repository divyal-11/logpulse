import { randomUUID } from 'node:crypto';
import { redis } from '../lib/redis.js';
import { config } from '../config/env.js';
import type { IngestPayload } from '@logpulse/schema';

export async function produceBatch(payload: IngestPayload) {
  const start = performance.now();
  const tx = redis.multi();
  const receivedAt = new Date().toISOString();

  for (const rawLog of payload.raw_logs) {
    // Use MULTI/EXEC so batch ingestion is all-or-nothing on Redis queue/OOM failures;
    // stream retention is handled separately by watermark-safe XTRIM MINID ~ in archiver.
    tx.xadd(
      config.streamKey,
      '*',
      'id', randomUUID(),
      'service_name', payload.service_name,
      'environment', payload.environment,
      'hostname', payload.hostname || 'unknown-host',
      'raw', rawLog,
      'received_at', receivedAt
    );
  }

  const results = await tx.exec();
  if (!results) {
    throw new Error('EXECABORT: Redis MULTI transaction returned null');
  }
  for (const [err] of results) {
    if (err) {
      throw err;
    }
  }

  return {
    streamKey: config.streamKey,
    count: payload.raw_logs.length,
    durationMs: Math.round(performance.now() - start)
  };
}

