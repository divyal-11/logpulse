import { workerConfig } from '../config/env.js';
import { ackMessages, decodeStreamEntry } from '../lib/stream.js';
import { sendToDeadLetter } from './dead-letter.service.js';
import { clearFailureRecords, getFailureRecord } from './failure-tracker.service.js';
import { processBatch } from './processor.service.js';
import type { LogSink } from './sink.service.js';

export type RecoveryOutcome = 'reclaimed' | 'quarantined' | 'skipped';

/**
 * Recovers an idle PEL entry. Never dead-letters entries whose last failure was transient;
 * only data errors (or unrecorded hard crashes) count toward the 3-attempt poison-pill rule.
 */
export async function recoverClaimedEntry(
  streamId: string,
  fields: string[] | null,
  attempts: number,
  sink: LogSink
): Promise<RecoveryOutcome> {
  if (!fields) {
    await ackMessages([streamId]);
    await clearFailureRecords([streamId]);
    return 'skipped';
  }

  const msg = decodeStreamEntry(streamId, fields);
  const prior = await getFailureRecord(streamId);

  // When a failure record exists, quarantine strictly by permanent dataFailures rather than
  // raw XPENDING delivery attempts; with no record (hard crash loop), fall back to attempts.
  if (prior ? prior.dataFailures >= workerConfig.maxDeliveryAttempts : attempts > workerConfig.maxDeliveryAttempts) {
    await sendToDeadLetter({
      message: msg,
      reason: 'max_retries_exceeded',
      errorMessage: `Poison pill exceeded ${workerConfig.maxDeliveryAttempts} deliveries`,
      deliveryAttempts: prior ? prior.dataFailures : attempts
    });
    await ackMessages([streamId]);
    await clearFailureRecords([streamId]);
    return 'quarantined';
  }

  const res = await processBatch([msg], sink, prior ? prior.dataFailures + 1 : attempts);
  if (res.deadLettered > 0) return 'quarantined';
  if (res.transientError) return 'skipped';
  if (res.failed === 0) return 'reclaimed';

  const dataAttempts = prior ? prior.dataFailures + 1 : attempts;
  if (dataAttempts >= workerConfig.maxDeliveryAttempts) {
    const error = res.errors[0];
    await sendToDeadLetter({
      message: msg,
      reason: 'max_retries_exceeded',
      errorMessage: error?.message || 'Processing failed on final delivery attempt',
      stackTrace: error?.stack,
      deliveryAttempts: dataAttempts
    });
    await ackMessages([streamId]);
    await clearFailureRecords([streamId]);
    return 'quarantined';
  }

  return 'skipped';
}
