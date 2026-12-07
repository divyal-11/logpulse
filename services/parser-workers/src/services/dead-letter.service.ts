import { redis } from '../lib/redis.js';
import { workerConfig } from '../config/env.js';
import type { StreamMessage } from '../lib/stream.js';

export interface DeadLetterInput {
  message: StreamMessage;
  reason: string;
  errorMessage: string;
  deliveryAttempts: number;
  stackTrace?: string;
}

/**
 * Writes unparseable or poison-pill logs to the dead-letter stream.
 */
export async function sendToDeadLetter(input: DeadLetterInput): Promise<void> {
  const { message, reason, errorMessage, deliveryAttempts, stackTrace } = input;

  await redis.xadd(
    workerConfig.streamDeadLetter,
    '*',
    'stream_id', message.streamId,
    'id', message.id,
    'service_name', message.service_name,
    'payload', JSON.stringify(message),
    'raw', message.raw,
    'reason', reason,
    'error_message', errorMessage,
    'stack_trace', stackTrace ?? '',
    'delivery_attempts', String(deliveryAttempts),
    'quarantined_at', new Date().toISOString()
  );
}
