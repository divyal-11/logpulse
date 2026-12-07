import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StreamMessage } from '../lib/stream.js';
import type { LogSink } from '../services/sink.service.js';

const mockAck = vi.fn();
const mockDeadLetter = vi.fn();
const mockRecordFailure = vi.fn();
const mockClearFailure = vi.fn();

vi.mock('../lib/redis.js', () => ({
  redis: { xack: vi.fn(), xadd: vi.fn() },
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

import { processBatch } from '../services/processor.service.js';

function makeMessage(index: number, overrides: Partial<StreamMessage> = {}): StreamMessage {
  return {
    streamId: `173258392100${index}-0`,
    id: `11111111-1111-4111-8111-11111111110${index}`,
    service_name: 'auth-api',
    environment: 'production',
    hostname: 'worker-01',
    raw: JSON.stringify({ level: 'INFO', message: `event-${index}` }),
    received_at: '2026-12-07T00:00:00.000Z',
    ...overrides
  };
}

describe('processBatch schema validation, data-error isolation & transient handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes a batch where all 10 rows are good in a single sink call', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(i));
    const sink: LogSink = { writeBatch: vi.fn().mockResolvedValue(undefined) };

    const result = await processBatch(messages, sink);

    expect(result).toEqual({ stored: 10, deadLettered: 0, failed: 0, transientError: null, errors: [] });
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(messages.map((m) => m.streamId));
  });

  it('does not split, ack, or dead-letter on transient error for a batch of 10', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(i));
    const connErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(connErr) };

    const result = await processBatch(messages, sink);

    expect(result.stored).toBe(0);
    expect(result.deadLettered).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.transientError?.message).toContain('ECONNREFUSED');
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockRecordFailure).toHaveBeenCalledWith(messages.map((m) => m.streamId), 'transient');
  });

  it('isolates 1 data-error row in a batch of 10 so 9 are stored & acked and 1 remains unacked', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(i));
    const badStreamId = messages[6].streamId;
    const dataErr = Object.assign(new Error('invalid byte sequence for encoding "UTF8"'), { code: '22021' });

    const sink: LogSink = {
      writeBatch: vi.fn().mockImplementation(async (logs) => {
        if (logs.some((log: { eventId: string }) => log.eventId === badStreamId)) {
          throw dataErr;
        }
      })
    };

    const result = await processBatch(messages, sink);

    expect(result.stored).toBe(9);
    expect(result.deadLettered).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.transientError).toBeNull();
    expect(result.errors[0].message).toContain('UTF8');

    const ackedIds = mockAck.mock.calls.flatMap((call) => call[0] as string[]);
    expect(ackedIds).toHaveLength(9);
    expect(ackedIds).not.toContain(badStreamId);
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockRecordFailure).toHaveBeenCalledWith([badStreamId], 'data');
  });

  it('routes parsed logs that fail NormalizedLogSchema directly to dead-letter and acks them', async () => {
    const invalidMsg = makeMessage(0, { service_name: 'x'.repeat(80) });
    const validMsg = makeMessage(1);
    const sink: LogSink = { writeBatch: vi.fn().mockResolvedValue(undefined) };

    const result = await processBatch([invalidMsg, validMsg], sink);

    expect(result.stored).toBe(1);
    expect(result.deadLettered).toBe(1);
    expect(result.failed).toBe(0);
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ message: invalidMsg, reason: 'invalid_normalized_log' })
    );
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith([invalidMsg.streamId]);
    expect(mockAck).toHaveBeenCalledWith([validMsg.streamId]);
  });
});
