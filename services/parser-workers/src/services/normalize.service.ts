import { NormalizedLogSchema } from '@logpulse/schema';
import type { InsertLog } from '@logpulse/database';
import type { ParseSuccess } from '../parsers/index.js';
import type { StreamMessage } from '../lib/stream.js';

export type NormalizeValidationResult =
  | { ok: true; log: InsertLog }
  | { ok: false; error: string };

/**
 * Validates parsed fields against NormalizedLogSchema before batch insertion.
 */
export function validateNormalizedLog(
  msg: StreamMessage,
  parsed: ParseSuccess
): NormalizeValidationResult {
  const hostAttr = typeof parsed.data.attributes.hostname === 'string'
    ? parsed.data.attributes.hostname
    : msg.hostname;

  const check = NormalizedLogSchema.safeParse({
    id: msg.id,
    event_id: msg.streamId,
    timestamp: parsed.data.timestamp,
    service_name: msg.service_name,
    hostname: hostAttr,
    level: parsed.data.level,
    format: parsed.data.format,
    event_template: parsed.data.event_template ?? null,
    message: parsed.data.message,
    attributes: { environment: msg.environment, ...parsed.data.attributes },
    raw: msg.raw
  });

  if (!check.success) {
    return {
      ok: false,
      error: check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    };
  }

  const d = check.data;
  return {
    ok: true,
    log: {
      id: d.id, eventId: d.event_id, timestamp: d.timestamp, ingestedAt: d.ingested_at,
      serviceName: d.service_name, hostname: d.hostname, level: d.level, format: d.format,
      eventTemplate: d.event_template ?? null, message: d.message, attributes: d.attributes, raw: d.raw
    }
  };
}
