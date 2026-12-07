import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StreamMessage } from '../lib/stream.js';
import type { LogSink } from '../services/sink.service.js';

const mockAck = vi.fn();
const mockDeadLetter = vi.fn();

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

describe('processBatch schema validation & bisection isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes a batch where all 10 rows are good in a single sink call', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(i));
    const sink: LogSink = { writeBatch: vi.fn().mockResolvedValue(undefined) };

    const result = await processBatch(messages, sink);

    expect(result).toEqual({ stored: 10, deadLettered: 0, failed: 0, errors: [] });
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(messages.map((m) => m.streamId));
  });

  it('isolates 1 failing row in a batch of 10 so 9 are stored & acked and 1 remains unacked', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(i));
    const badStreamId = messages[6].streamId;

    const sink: LogSink = {
      writeBatch: vi.fn().mockImplementation(async (logs) => {
        if (logs.some((log: { eventId: string }) => log.eventId === badStreamId)) {
          throw new Error('Postgres rejected bad row');
        }
      })
    };

    const result = await processBatch(messages, sink);

    expect(result.stored).toBe(9);
    expect(result.deadLettered).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors[0].message).toBe('Postgres rejected bad row');

    const ackedIds = mockAck.mock.calls.flatMap((call) => call[0] as string[]);
    expect(ackedIds).toHaveLength(9);
    expect(ackedIds).not.toContain(badStreamId);
    expect(mockDeadLetter).not.toHaveBeenCalled();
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
      expect.objectContaining({
        message: invalidMsg,
        reason: 'invalid_normalized_log'
      })
    );
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith([invalidMsg.streamId]);
    expect(mockAck).toHaveBeenCalledWith([validMsg.streamId]);
  });
});
