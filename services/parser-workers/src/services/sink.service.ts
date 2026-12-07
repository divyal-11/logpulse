import { adminPool, db, logsNormalized, type InsertLog } from '@logpulse/database';

export interface LogSink {
  writeBatch(logs: InsertLog[]): Promise<number | void>;
  close?(): Promise<void>;
}

const UNNEST_SQL = `
  INSERT INTO logs_normalized (
    id, event_id, timestamp, ingested_at, service_name, hostname,
    level, format, event_template, message, attributes, raw
  )
  SELECT * FROM UNNEST(
    $1::uuid[], $2::varchar[], $3::timestamptz[], $4::timestamptz[],
    $5::varchar[], $6::varchar[], $7::varchar[], $8::varchar[],
    $9::text[], $10::text[], $11::jsonb[], $12::text[]
  )
  ON CONFLICT (event_id, timestamp) DO NOTHING
`;

/**
 * Legacy Drizzle multi-row VALUES sink (kept as baseline/control).
 */
export class PostgresLogSink implements LogSink {
  async writeBatch(logs: InsertLog[]): Promise<number> {
    if (logs.length === 0) return 0;
    const res = await db
      .insert(logsNormalized)
      .values(logs)
      .onConflictDoNothing({ target: [logsNormalized.eventId, logsNormalized.timestamp] });
    return (res as { rowCount?: number | null }).rowCount ?? logs.length;
  }
}

/**
 * Step 2 PostgreSQL UNNEST sink (fixed 12 array parameters via adminPool).
 */
export class PostgresUnnestSink implements LogSink {
  async writeBatch(logs: InsertLog[]): Promise<number> {
    if (logs.length === 0) return 0;
    const now = new Date();
    const res = await adminPool.query(UNNEST_SQL, [
      logs.map((l) => l.id),
      logs.map((l) => l.eventId),
      logs.map((l) => l.timestamp),
      logs.map((l) => l.ingestedAt ?? now),
      logs.map((l) => l.serviceName),
      logs.map((l) => l.hostname ?? 'unknown-host'),
      logs.map((l) => l.level),
      logs.map((l) => l.format),
      logs.map((l) => l.eventTemplate ?? null),
      logs.map((l) => l.message),
      logs.map((l) => JSON.stringify(l.attributes ?? {})),
      logs.map((l) => l.raw)
    ]);
    return res.rowCount ?? logs.length;
  }
}

export function createPostgresSink(mode: 'unnest' | 'values'): LogSink {
  return mode === 'values' ? new PostgresLogSink() : new PostgresUnnestSink();
}
