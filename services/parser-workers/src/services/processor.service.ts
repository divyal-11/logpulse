import type { InsertLog } from '@logpulse/database';
import { parseStreamEntry } from '../parsers/index.js';
import { ackMessages, type StreamMessage } from '../lib/stream.js';
import { sendToDeadLetter } from './dead-letter.service.js';
import type { LogSink } from './sink.service.js';

function toInsertLog(msg: StreamMessage, parsed: Extract<ReturnType<typeof parseStreamEntry>, { success: true }>): InsertLog {
  const { data } = parsed;
  const hostAttr = typeof data.attributes.hostname === 'string' ? data.attributes.hostname : msg.hostname;

  return {
    id: msg.id,
    eventId: msg.streamId,
    timestamp: data.timestamp,
    serviceName: msg.service_name.slice(0, 64),
    hostname: hostAttr.slice(0, 128),
    level: data.level,
    format: data.format,
    eventTemplate: data.event_template ?? null,
    message: data.message,
    attributes: { environment: msg.environment, ...data.attributes },
    raw: msg.raw
  };
}

/**
 * Parses a batch of stream messages, routes unparseable formats to DLQ,
 * persists valid logs via LogSink, and XACKs only after storage succeeds.
 */
export async function processBatch(
  messages: StreamMessage[],
  sink: LogSink,
  deliveryAttempts = 1
): Promise<{ stored: number; deadLettered: number }> {
  const validLogs: InsertLog[] = [];
  const validAckIds: string[] = [];
  const deadLetterAckIds: string[] = [];

  for (const msg of messages) {
    const result = parseStreamEntry(msg.streamId, msg.raw);
    if (!result.success) {
      await sendToDeadLetter({
        message: msg,
        reason: result.reason,
        errorMessage: result.error ?? 'Unparseable log format',
        deliveryAttempts
      });
      deadLetterAckIds.push(msg.streamId);
      continue;
    }

    validLogs.push(toInsertLog(msg, result));
    validAckIds.push(msg.streamId);
  }

  // Ack unparseable logs only after dead-letter write succeeds
  await ackMessages(deadLetterAckIds);

  // Persist valid logs first; XACK only after sink succeeds
  if (validLogs.length > 0) {
    await sink.writeBatch(validLogs);
    await ackMessages(validAckIds);
  }

  return { stored: validLogs.length, deadLettered: deadLetterAckIds.length };
}
