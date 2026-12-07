import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LogSink } from '../services/sink.service.js';

const mockAutoClaim = vi.fn();
const mockGetPending = vi.fn();
const mockAck = vi.fn();
const mockDeadLetter = vi.fn();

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

import { JanitorService } from '../services/janitor.service.js';
import { processBatch } from '../services/processor.service.js';
import { decodeStreamEntry } from '../lib/stream.js';

describe('JanitorService crash recovery & 3-strike dead-letter', () => {
  const sampleFields = [
    'id', '11111111-1111-4111-8111-111111111111',
    'service_name', 'auth-api',
    'raw', JSON.stringify({ level: 'INFO', message: 'hello world' })
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('quarantines poison pills with deliveryCount > 3 without writing to sink and acks them', async () => {
    const sink: LogSink = { writeBatch: vi.fn() };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-0', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-0', 4]]));

    const janitor = new JanitorService(sink);
    const result = await janitor.runOnce();

    expect(result).toEqual({ reclaimed: 0, quarantined: 1 });
    expect(sink.writeBatch).not.toHaveBeenCalled();
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'max_retries_exceeded', deliveryAttempts: 4 })
    );
    expect(mockAck).toHaveBeenCalledWith(['1732583921000-0']);
  });

  it('reclaims and stores valid idle entries when deliveryCount <= 3', async () => {
    const sink: LogSink = { writeBatch: vi.fn().mockResolvedValue(undefined) };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-1', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-1', 2]]));

    const janitor = new JanitorService(sink);
    const result = await janitor.runOnce();

    expect(result).toEqual({ reclaimed: 1, quarantined: 0 });
    expect(sink.writeBatch).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith(['1732583921000-1']);
    expect(mockDeadLetter).not.toHaveBeenCalled();
  });

  it('dead-letters with error & stack trace and acks when 3rd delivery fails in sink', async () => {
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(new Error('DB UTF8 0x00 error')) };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-2', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-2', 3]]));

    const janitor = new JanitorService(sink);
    const result = await janitor.runOnce();

    expect(result).toEqual({ reclaimed: 0, quarantined: 1 });
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: 'DB UTF8 0x00 error',
        deliveryAttempts: 3,
        stackTrace: expect.any(String)
      })
    );
    expect(mockAck).toHaveBeenCalledWith(['1732583921000-2']);
  });

  it('leaves message unacked in PEL when 2nd delivery fails so it gets a 3rd chance', async () => {
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(new Error('Transient DB blip')) };
    mockAutoClaim.mockResolvedValue(['0-0', [['1732583921000-3', sampleFields]]]);
    mockGetPending.mockResolvedValue(new Map([['1732583921000-3', 2]]));

    const janitor = new JanitorService(sink);
    const result = await janitor.runOnce();

    expect(result).toEqual({ reclaimed: 0, quarantined: 0 });
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
  });

  it('attempts an always-failing message exactly 3 times before quarantining it', async () => {
    const streamId = '1732583921000-4';
    const sink: LogSink = { writeBatch: vi.fn().mockRejectedValue(new Error('Persistent DB failure')) };
    const msg = decodeStreamEntry(streamId, sampleFields);
    const janitor = new JanitorService(sink);

    // Attempt 1: initial worker delivery fails (stays unacked in PEL)
    const first = await processBatch([msg], sink, 1);
    expect(first.failed).toBe(1);
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();

    // Attempt 2: 1st janitor reclaim fails (XPENDING deliveryCount = 2)
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 2]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 0 });
    expect(mockDeadLetter).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();

    // Attempt 3: 2nd janitor reclaim fails (XPENDING deliveryCount = 3) -> quarantined & acked
    mockAutoClaim.mockResolvedValueOnce(['0-0', [[streamId, sampleFields]]]);
    mockGetPending.mockResolvedValueOnce(new Map([[streamId, 3]]));
    expect(await janitor.runOnce()).toEqual({ reclaimed: 0, quarantined: 1 });

    expect(sink.writeBatch).toHaveBeenCalledTimes(3);
    expect(mockDeadLetter).toHaveBeenCalledTimes(1);
    expect(mockDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'max_retries_exceeded',
        errorMessage: 'Persistent DB failure',
        deliveryAttempts: 3
      })
    );
    expect(mockAck).toHaveBeenCalledTimes(1);
    expect(mockAck).toHaveBeenCalledWith([streamId]);
  });
});
