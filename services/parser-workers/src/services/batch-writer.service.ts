import type { InsertLog } from '@logpulse/database';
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
}

export async function writeWithIsolation(items: BatchItem[], sink: LogSink): Promise<BatchWriteResult> {
  if (items.length === 0) return { stored: 0, ackedIds: [], transientError: null, dataFailures: [] };

  try {
    await sink.writeBatch(items.map((item) => item.log));
    const ids = items.map((item) => item.streamId);
    await ackMessages(ids);
    await clearFailureRecords(ids);
    return { stored: items.length, ackedIds: ids, transientError: null, dataFailures: [] };
  } catch (rawErr) {
    const error = toError(rawErr);
    if (classifySinkError(error) === 'transient') {
      return { stored: 0, ackedIds: [], transientError: error, dataFailures: [] };
    }
    if (items.length === 1) {
      return { stored: 0, ackedIds: [], transientError: null, dataFailures: [{ streamId: items[0].streamId, error }] };
    }

    const mid = Math.floor(items.length / 2);
    const left = await writeWithIsolation(items.slice(0, mid), sink);
    if (left.transientError) return left;

    const right = await writeWithIsolation(items.slice(mid), sink);
    return {
      stored: left.stored + right.stored,
      ackedIds: [...left.ackedIds, ...right.ackedIds],
      transientError: right.transientError,
      dataFailures: [...left.dataFailures, ...right.dataFailures]
    };
  }
}
