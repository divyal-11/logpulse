import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StreamMessage } from '../lib/stream.js';

const mockAdminQuery = vi.fn();
const mockAck = vi.fn();
const mockDeadLetter = vi.fn();
const mockRecordFailure = vi.fn();
const mockClearFailure = vi.fn();

vi.mock('@logpulse/database', async () => {
  const actual = await vi.importActual<typeof import('@logpulse/database')>('@logpulse/database');
  return {
    ...actual,
    adminPool: { query: (...args: unknown[]) => mockAdminQuery(...args), end: vi.fn() }
  };
});

vi.mock('../lib/redis.js', () => ({
  redis: { xack: vi.fn(), xadd: vi.fn(), xreadgroup: vi.fn() },
  ensureConsumerGroup: vi.fn()
}));

vi.mock('../lib/stream.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/stream.js')>('../lib/stream.js');
  return { ...actual, ackMessages: (...args: unknown[]) => mockAck(...args) };
});

vi.mock('../services/dead-letter.service.js', () => ({
  sendToDeadLetter: (...args: unknown[]) => mockDeadLetter(...args)
}));

vi.mock('../services/failure-tracker.service.js', () => ({
  recordFailure: (...args: unknown[]) => mockRecordFailure(...args),
  clearFailureRecords: (...args: unknown[]) => mockClearFailure(...args)
}));

import { BatchAccumulator } from '../services/accumulator.service.js';
import { processBatch } from '../services/processor.service.js';
import { PostgresUnnestSink } from '../services/sink.service.js';

function makeMsg(index: number): StreamMessage {
  return {
    streamId: `1732583921${String(index).padStart(3, '0')}-0`,
    id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    service_name: 'auth-api',
    environment: 'production',
    hostname: 'worker-01',
    raw: JSON.stringify({ level: 'INFO', message: `msg-${index}` }),
    received_at: '2026-12-07T00:00:00.000Z'
  };
}

describe('BatchAccumulator & PostgresUnnestSink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes immediately when accumulated size reaches 500 logs', async () => {
    const flushed: number[] = [];
    const acc = new BatchAccumulator<StreamMessage>(500, 100, async (batch) => {
      flushed.push(batch.length);
    });

    await acc.enqueue(Array.from({ length: 300 }, (_, i) => makeMsg(i)));
    expect(flushed).toEqual([]);

    await acc.enqueue(Array.from({ length: 200 }, (_, i) => makeMsg(300 + i)));
    expect(flushed).toEqual([500]);

    await acc.flushAndClose();
  });

  it('flushes a partial batch automatically on the 100ms timer', async () => {
    vi.useFakeTimers();
    const flushed: number[] = [];
    const acc = new BatchAccumulator<StreamMessage>(500, 100, async (batch) => {
      flushed.push(batch.length);
    });

    await acc.enqueue(Array.from({ length: 12 }, (_, i) => makeMsg(i)));
    expect(flushed).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    expect(flushed).toEqual([12]);

    await acc.flushAndClose();
  });

  it('flushes and acks remaining partial logs on graceful shutdown', async () => {
    const sink = new PostgresUnnestSink();
    mockAdminQuery.mockResolvedValue({ rowCount: 7 });

    const acc = new BatchAccumulator<StreamMessage>(500, 100, async (batch) => {
      await processBatch(batch, sink);
    });

    const partial = Array.from({ length: 7 }, (_, i) => makeMsg(i));
    await acc.enqueue(partial);
    expect(mockAdminQuery).not.toHaveBeenCalled();

    await acc.flushAndClose();
    expect(mockAdminQuery).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(partial.map((m) => m.streamId));
  });

  it('isolates 1 bad row inside a 500-log UNNEST batch (499 stored & acked, 1 unacked)', async () => {
    const sink = new PostgresUnnestSink();
    const messages = Array.from({ length: 500 }, (_, i) => makeMsg(i));
    const badStreamId = messages[317].streamId;

    mockAdminQuery.mockImplementation(async (_sql: string, params: unknown[][]) => {
      const eventIds = params[1] as string[];
      if (eventIds.includes(badStreamId)) {
        throw Object.assign(new Error('invalid byte sequence for encoding "UTF8"'), { code: '22021' });
      }
      return { rowCount: eventIds.length };
    });

    let storedTotal = 0;
    const acc = new BatchAccumulator<StreamMessage>(500, 100, async (batch) => {
      const res = await processBatch(batch, sink);
      storedTotal += res.stored;
    });

    await acc.enqueue(messages);
    await acc.flushAndClose();

    expect(storedTotal).toBe(499);
    const ackedIds = mockAck.mock.calls.flatMap((c) => c[0] as string[]);
    expect(ackedIds).toHaveLength(499);
    expect(ackedIds).not.toContain(badStreamId);
    expect(mockRecordFailure).toHaveBeenCalledWith([badStreamId], 'data');
    expect(mockDeadLetter).not.toHaveBeenCalled();
  });

  it('does not split on transient flush errors, pauses new reads, and retries same batch until success', async () => {
    const sink = new PostgresUnnestSink();
    const messages = Array.from({ length: 10 }, (_, i) => makeMsg(i));
    let attempts = 0;

    mockAdminQuery.mockImplementation(async () => {
      attempts++;
      if (attempts < 3) {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      return { rowCount: 10 };
    });

    const acc = new BatchAccumulator<StreamMessage>(500, 100, async (batch) => {
      while (true) {
        const res = await processBatch(batch, sink);
        if (!res.transientError) return;
        await new Promise((r) => setTimeout(r, 40));
      }
    });

    await acc.enqueue(messages);
    const flushPromise = acc.flush();

    // Reader calling waitIfFlushing() must wait until all 3 retry attempts finish
    let readerResumed = false;
    const waitPromise = acc.waitIfFlushing().then(() => {
      readerResumed = true;
    });

    await new Promise((r) => setTimeout(r, 5));
    expect(readerResumed).toBe(false);

    await Promise.all([flushPromise, waitPromise]);
    expect(readerResumed).toBe(true);
    expect(mockAdminQuery).toHaveBeenCalledTimes(3); // 1 call per attempt, never split
    expect(mockAck).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(messages.map((m) => m.streamId));
    expect(mockDeadLetter).not.toHaveBeenCalled();
  });
});
