import type { InsertLog } from '@logpulse/database';
import { workerConfig } from '../config/env.js';
import { classifySinkError, toError } from '../lib/errors.js';
import { ackMessages } from '../lib/stream.js';
import { clearFailureRecords } from './failure-tracker.service.js';
import type { LogSink } from './sink.service.js';

export interface BatchItem {
  streamId: string;
  log: InsertLog;
}

export interface DataFailure {
  streamId: string;
  error: Error;
}

export interface BatchWriteResult {
  stored: number;
  ackedIds: string[];
  transientError: Error | null;
  dataFailures: DataFailure[];
  insertMs: number;
  ackMs: number;
}

export async function writeWithIsolation(items: BatchItem[], sink: LogSink): Promise<BatchWriteResult> {
  if (items.length === 0) return { stored: 0, ackedIds: [], transientError: null, dataFailures: [], insertMs: 0, ackMs: 0 };

  const insertStart = performance.now();
  try {
    const written = await sink.writeBatch(items.map((item) => item.log));
    const insertedCount = typeof written === 'number' ? written : items.length;
    const conflictSkipped = Math.max(0, items.length - insertedCount);
    if (conflictSkipped > 0) {
      console.log(`[Sink] ON CONFLICT DO NOTHING skipped=${conflictSkipped} inserted=${insertedCount}`);
    }
    const insertMs = performance.now() - insertStart;

    // TEST-ONLY FAULT HOOK: abort process strictly after DB commit and before Redis XACK.
    if (workerConfig.testFaultAfterInsertBeforeAck) {
      console.error(`[TEST FAULT] Exiting immediately after sink insert (inserted=${insertedCount}) and before XACK`);
      process.exit(1);
    }

    const ackStart = performance.now();
    const ids = items.map((item) => item.streamId);
    await ackMessages(ids);
    await clearFailureRecords(ids);
    const ackMs = performance.now() - ackStart;

    return { stored: items.length, ackedIds: ids, transientError: null, dataFailures: [], insertMs, ackMs };
  } catch (rawErr) {
    const insertMs = performance.now() - insertStart;
    const error = toError(rawErr);
    if (classifySinkError(error) === 'transient') {
      return { stored: 0, ackedIds: [], transientError: error, dataFailures: [], insertMs, ackMs: 0 };
    }
    if (items.length === 1) {
      return { stored: 0, ackedIds: [], transientError: null, dataFailures: [{ streamId: items[0].streamId, error }], insertMs, ackMs: 0 };
    }

    const mid = Math.floor(items.length / 2);
    const left = await writeWithIsolation(items.slice(0, mid), sink);
    if (left.transientError) return { ...left, insertMs: insertMs + left.insertMs };

    const right = await writeWithIsolation(items.slice(mid), sink);
    return {
      stored: left.stored + right.stored,
      ackedIds: [...left.ackedIds, ...right.ackedIds],
      transientError: right.transientError,
      dataFailures: [...left.dataFailures, ...right.dataFailures],
      insertMs: insertMs + left.insertMs + right.insertMs,
      ackMs: left.ackMs + right.ackMs
    };
  }
}
