import { parseStreamEntry } from '../parsers/index.js';
import { ackMessages, type StreamMessage } from '../lib/stream.js';
import { writeWithIsolation, type BatchItem } from './batch-writer.service.js';
import { sendToDeadLetter } from './dead-letter.service.js';
import { validateNormalizedLog } from './normalize.service.js';
import type { LogSink } from './sink.service.js';

export async function processBatch(messages: StreamMessage[], sink: LogSink, deliveryAttempts = 1) {
  const batchItems: BatchItem[] = [];
  const dlqAckIds: string[] = [];

  for (const msg of messages) {
    const parsed = parseStreamEntry(msg.streamId, msg.raw);
    if (!parsed.success) {
      await sendToDeadLetter({
        message: msg,
        reason: parsed.reason,
        errorMessage: parsed.error ?? 'Unparseable log format',
        deliveryAttempts
      });
      dlqAckIds.push(msg.streamId);
      continue;
    }

    const validated = validateNormalizedLog(msg, parsed);
    if (!validated.ok) {
      await sendToDeadLetter({
        message: msg,
        reason: 'invalid_normalized_log',
        errorMessage: validated.error,
        deliveryAttempts
      });
      dlqAckIds.push(msg.streamId);
      continue;
    }

    batchItems.push({ streamId: msg.streamId, log: validated.log });
  }

  if (dlqAckIds.length > 0) await ackMessages(dlqAckIds);

  const { stored, errors } = await writeWithIsolation(batchItems, sink);
  return { stored, deadLettered: dlqAckIds.length, failed: errors.length, errors };
}
