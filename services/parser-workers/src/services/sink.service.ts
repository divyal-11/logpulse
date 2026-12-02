import { db, logsNormalized, type InsertLog } from '@logpulse/database';

/**
 * Clean storage abstraction for parsed logs.
 * Phase 3 replaces the immediate sink with a 500-logs/100ms micro-batcher + MinIO archiver.
 */
export interface LogSink {
  writeBatch(logs: InsertLog[]): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Batched PostgreSQL sink using the admin db pool and idempotent ON CONFLICT DO NOTHING.
 */
export class PostgresLogSink implements LogSink {
  async writeBatch(logs: InsertLog[]): Promise<void> {
    if (logs.length === 0) return;

    await db
      .insert(logsNormalized)
      .values(logs)
      .onConflictDoNothing({
        target: [logsNormalized.eventId, logsNormalized.timestamp]
      });
  }
}
