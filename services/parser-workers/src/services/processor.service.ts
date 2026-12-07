import { parseStreamEntry } from '../parsers/index.js';
import { ackMessages, type StreamMessage } from '../lib/stream.js';
import { writeWithIsolation, type BatchItem } from './batch-writer.service.js';
import { sendToDeadLetter } from './dead-letter.service.js';
import { clearFailureRecords, recordFailure } from './failure-tracker.service.js';
import { validateNormalizedLog } from './normalize.service.js';
import type { LogSink } from './sink.service.js';

export async function processBatch(messages: StreamMessage[], sink: LogSink, deliveryAttempts = 1) {
  const batchItems: BatchItem[] = [];
  const dlqAckIds: string[] = [];

  for (const msg of messages) {
    const parsed = parseStreamEntry(msg.streamId, msg.raw);
    if (!parsed.success) {
      await sendToDeadLetter({ message: msg, reason: parsed.reason, errorMessage: parsed.error ?? 'Unparseable log format', deliveryAttempts });
      dlqAckIds.push(msg.streamId);
      continue;
    }
    const validated = validateNormalizedLog(msg, parsed);
    if (!validated.ok) {
      await sendToDeadLetter({ message: msg, reason: 'invalid_normalized_log', errorMessage: validated.error, deliveryAttempts });
      dlqAckIds.push(msg.streamId);
      continue;
    }
    batchItems.push({ streamId: msg.streamId, log: validated.log });
  }

  if (dlqAckIds.length > 0) {
    await ackMessages(dlqAckIds);
    await clearFailureRecords(dlqAckIds);
  }

  const res = await writeWithIsolation(batchItems, sink);
  if (res.dataFailures.length > 0) {
    await recordFailure(res.dataFailures.map((f) => f.streamId), 'data');
  }
  if (res.transientError) {
    const handled = new Set([...res.ackedIds, ...res.dataFailures.map((f) => f.streamId)]);
    const transientIds = batchItems.filter((i) => !handled.has(i.streamId)).map((i) => i.streamId);
    await recordFailure(transientIds, 'transient');
  }

  return {
    stored: res.stored,
    deadLettered: dlqAckIds.length,
    failed: res.dataFailures.length,
    transientError: res.transientError,
    errors: res.dataFailures.map((f) => f.error)
  };
}
