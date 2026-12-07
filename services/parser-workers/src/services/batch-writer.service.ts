import type { InsertLog } from '@logpulse/database';
import { ackMessages } from '../lib/stream.js';
import type { LogSink } from './sink.service.js';

export interface BatchItem {
  streamId: string;
  log: InsertLog;
}

export interface BatchWriteResult {
  stored: number;
  errors: Error[];
}

/**
 * Writes a batch to LogSink and XACKs stored entries.
 * On failure, recursively bisects the batch to isolate failing rows
 * while storing, acking, and preserving all valid entries.
 */
export async function writeWithIsolation(
  items: BatchItem[],
  sink: LogSink
): Promise<BatchWriteResult> {
  if (items.length === 0) return { stored: 0, errors: [] };

  try {
    await sink.writeBatch(items.map((item) => item.log));
    await ackMessages(items.map((item) => item.streamId));
    return { stored: items.length, errors: [] };
  } catch (err) {
    if (items.length === 1) {
      return { stored: 0, errors: [err instanceof Error ? err : new Error(String(err))] };
    }

    const mid = Math.floor(items.length / 2);
    const left = await writeWithIsolation(items.slice(0, mid), sink);
    const right = await writeWithIsolation(items.slice(mid), sink);

    return {
      stored: left.stored + right.stored,
      errors: [...left.errors, ...right.errors]
    };
  }
}
