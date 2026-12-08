import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FailureKind } from '../lib/errors.js';
import type { FailureRecord } from '../services/failure-tracker.service.js';
import type { LogSink } from '../services/sink.service.js';

const mockAutoClaim = vi.fn();
const mockGetPending = vi.fn();
const mockAck = vi.fn();
const mockDeadLetter = vi.fn();
const failureStore = new Map<string, FailureRecord>();

vi.mock('../lib/redis.js', () => ({
  redis: { xack: vi.fn(), xadd: vi.fn(), xpending: vi.fn(), xautoclaim: vi.fn() },
  ensureConsumerGroup: vi.fn()
}));

vi.mock('../lib/pending.js', () => ({
  autoClaimIdleEntries: (...args: unknown[]) => mockAutoClaim(...args),
  getPendingDeliveryCounts: (...args: unknown[]) => mockGetPending(...args)
}));

vi.mock('../lib/stream.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/stream.js')>('../lib/stream.js');
  return { ...actual, ackMessages: (...args: unknown[]) => mockAck(...args) };
});

vi.mock('../services/dead-letter.service.js', () => ({
  sendToDeadLetter: (...args: unknown[]) => mockDeadLetter(...args)
}));

vi.mock('../services/failure-tracker.service.js', () => ({
  recordFailure: async (ids: string[], kind: FailureKind) => {
    for (const id of ids) {
      const prev = failureStore.get(id) ?? { lastKind: kind, dataFailures: 0 };
      failureStore.set(id, {
        lastKind: kind,
        dataFailures: kind === 'data' ? prev.dataFailures + 1 : prev.dataFailures
      });
    }
  },
  getFailureRecord: async (id: string) => failureStore.get(id) ?? null,
  clearFailureRecords: async (ids: string[]) => {
    for (const id of ids) failureStore.delete(id);
  }
}));

import { JanitorService } from '../services/janitor.service.js';
import { processBatch } from '../services/processor.service.js';
import { decodeStreamEntry } from '../lib/stream.js';

function makeDataError(message: string) {
  return Object.assign(new Error(message), { code: '22021' });
}

function makeTransientError(message: string) {
  return Object.assign(new Error(message), { code: 'ECONNREFUSED' });
}

describe('JanitorService crash recovery & transient-safe 3-strike dead-letter', () => {
  const sampleFields = [
    'id', '11111111-1111-4111-8111-111111111111',
    'service_name', 'auth-api',
    'raw', JSON.stringify({ level: 'INFO', message: 'hello world' })
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    failureStore.clear();
  });

  it('quarantines poison pills with deliveryCount > 3 (non-transient) without calling sink', async () => {
    const sink: LogSink = { writeBatch: vi.fn() };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-0', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-0', 4]]));

    const result = await new JanitorService(sink).runOnce();

    expect(result).toEqual({ reclaimed: 0, quarantined: 1 });
    expect(sink.writeBatch).not.toHaveBeenCalled();
    expect(mockDeadLetter).toHaveBeenCalledWith(expect.objectContaining({ reason: 'max_retries_exceeded', deliveryAttempts: 4 }));
    expect(mockAck).toHaveBeenCalledWith(['1732583921000-0']);
  });

  it('reclaims and stores valid idle entries when deliveryCount <= 3', async () => {
    const sink: LogSink = { writeBatch: vi.fn().mockResolvedValue(undefined) };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-1', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-1', 2]]));

    const result = await new JanitorService(sink).runOnce();

    expect(result).toEqual({ reclaimed: 1, quarantined: 0 });
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(['1732583921000-1']);
    expect(mockDeadLetter).not.toHaveBeenCalled();
  });

  it('attempts an always-failing data error exactly 3 times before quarantining it', async () => {
    const streamId = '1732583921000-4';
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(makeDataError('DB UTF8 0x00 error')) };
    const msg = decodeStreamEntry(streamId, sampleFields);
    const janitor = new JanitorService(sink);

    // Attempt 1: initial worker delivery fails with data error
    const first = await processBatch([msg], sink, 1);
    expect(first.failed).toBe(1);
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();

    // Attempt 2: 1st janitor reclaim fails with data error
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 2]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();

    // Attempt 3: 2nd janitor reclaim fails with data error -> quarantined & acked
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 3]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 1 });

    expect(sink.writeBatch).toHaveBeenCalledTimes(3);
    expect(mockDeadLetter).toHaveBeenCalledTimes(1);
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'max_retries_exceeded', errorMessage: 'DB UTF8 0x00 error', deliveryAttempts: 3 })
    );
    expect(mockAck).toHaveBeenCalledWith([streamId]);
  });

  it('never dead-letters a message delivered 3+ times with only transient failures', async () => {
    const streamId = '1732583921000-5';
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(makeTransientError('connect ECONNREFUSED')) };
    const msg = decodeStreamEntry(streamId, sampleFields);
    const janitor = new JanitorService(sink);

    // Delivery 1: initial worker hits transient outage
    const first = await processBatch([msg], sink, 1);
    expect(first.transientError).not.toBeNull();

    // Deliveries 2, 3, and 4 via janitor during extended outage
    for (const deliveryCount of [2, 3, 4]) {
      mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
      mockGetPending.mockResolvedValueOnce(new Map([[streamId, deliveryCount]]));
      expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    }

    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();

    // Once Postgres recovers on attempt 5, the message is cleanly reclaimed & acked
    (sink.writeBatch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 5]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 1, quarantined: 0 });
    expect(mockAck).toHaveBeenCalledWith([streamId]);
    expect(mockDeadLetter).not.toHaveBeenCalled();
  });

  it('does not quarantine after 3 transient failures followed by 1 data failure (quarantines only on 3rd data failure)', async () => {
    const streamId = '1732583921000-6';
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(makeTransientError('connect ECONNREFUSED')) };
    const msg = decodeStreamEntry(streamId, sampleFields);
    const janitor = new JanitorService(sink);

    // 3 transient failures (deliveryCount reaches 3)
    await processBatch([msg], sink, 1);
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 2]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 3]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });

    // Delivery 4: 1st permanent data failure must NOT trigger quarantine despite attempts=4 > 3
    (sink.writeBatch as ReturnType<typeof vi.fn>).mockRejectedValue(makeDataError('invalid byte sequence'));
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 4]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    expect(mockDeadLetter).not.toHaveBeenCalled();

    // Delivery 5: 2nd data failure must STILL NOT trigger quarantine (lastKind='data', dataFailures=2, attempts=5)
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 5]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    expect(mockDeadLetter).not.toHaveBeenCalled();

    // Delivery 6: 3rd permanent data failure quarantines it cleanly
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 6]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 1 });
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'max_retries_exceeded', deliveryAttempts: 3 })
    );
    expect(mockAck).toHaveBeenCalledWith([streamId]);
  });
});
