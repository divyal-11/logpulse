import { randomUUID } from 'node:crypto';
import { redis } from './redis.js';
import { workerConfig } from '../config/env.js';

export interface StreamMessage {
  streamId: string;
  id: string;
  service_name: string;
  environment: string;
  hostname: string;
  raw: string;
  received_at: string;
}

export function decodeStreamEntry(streamId: string, fields: string[]): StreamMessage {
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

export async function ackMessages(streamIds: string[]): Promise<void> {
  if (streamIds.length === 0) return;
  await redis.xack(workerConfig.streamRaw, workerConfig.consumerGroup, ...streamIds);
}
