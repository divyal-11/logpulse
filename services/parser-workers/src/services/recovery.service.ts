import { workerConfig } from '../config/env.js';
import { ackMessages, decodeStreamEntry } from '../lib/stream.js';
import { sendToDeadLetter } from './dead-letter.service.js';
import { processBatch } from './processor.service.js';
import type { LogSink } from './sink.service.js';

export type RecoveryOutcome = 'reclaimed' | 'quarantined' | 'skipped';

/**
 * Recovers a single idle PEL entry or quarantines poison pills after 3 failed deliveries.
 */
export async function recoverClaimedEntry(
  streamId: string,
  fields: string[] | null,
  attempts: number,
  sink: LogSink
): Promise<RecoveryOutcome> {
  if (!fields) {
    await ackMessages([streamId]);
    return 'skipped';
  }

  const msg = decodeStreamEntry(streamId, fields);

  if (attempts > workerConfig.maxDeliveryAttempts) {
    await sendToDeadLetter({
      message: msg,
      reason: 'max_retries_exceeded',
      errorMessage: `Poison pill exceeded ${workerConfig.maxDeliveryAttempts} deliveries`,
      deliveryAttempts: attempts
    });
    await ackMessages([streamId]);
    return 'quarantined';
  }

  const result = await processBatch([msg], sink, attempts);
  if (result.deadLettered > 0) return 'quarantined';
  if (result.failed === 0) return 'reclaimed';

  const error = result.errors[0];
  if (attempts >= workerConfig.maxDeliveryAttempts) {
    await sendToDeadLetter({
      message: msg,
      reason: 'max_retries_exceeded',
      errorMessage: error?.message || 'Processing failed on final delivery attempt',
      stackTrace: error?.stack,
      deliveryAttempts: attempts
    });
    await ackMessages([streamId]);
    return 'quarantined';
  }

  return 'skipped';
}
