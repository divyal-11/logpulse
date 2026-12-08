import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';

const mockXinfo = vi.fn();
const mockXrange = vi.fn();
const mockXlen = vi.fn();
const mockCheckRateLimit = vi.fn();
const mockProduceBatch = vi.fn();

vi.mock('../lib/redis.js', () => ({
  redis: {
    xinfo: (...args: unknown[]) => mockXinfo(...args),
    xrange: (...args: unknown[]) => mockXrange(...args),
    xlen: (...args: unknown[]) => mockXlen(...args),
    ping: vi.fn().mockResolvedValue('PONG')
  }
}));

vi.mock('../services/limiter.service.js', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args)
}));

vi.mock('../services/producer.service.js', () => ({
  produceBatch: (...args: unknown[]) => mockProduceBatch(...args)
}));

import { app } from '../app.js';
import { config } from '../config/env.js';
import { getStreamBacklog, resetBacklogCache } from '../services/backlog.service.js';

async function postIngest(body = { service_name: 'auth-api', raw_logs: ['hello world'] }) {
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Ingest API Backpressure & Backlog Cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBacklogCache();
    mockCheckRateLimit.mockResolvedValue({ allowed: true, limit: 5000 });
    mockProduceBatch.mockResolvedValue({ streamKey: config.streamKey, count: 1, durationMs: 1 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes requests under the backlog limit and triggers rate limiter & producer', async () => {
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 100, 'lag', 500]]);

    const res = await postIngest();

    expect(res.status).toBe(202);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
    expect(mockProduceBatch).toHaveBeenCalledTimes(1);
  });

  it('returns 202 when lag is null and XLEN is 1M but XRANGE finds only 10 unread entries', async () => {
    mockXlen.mockResolvedValue(1_000_000);
    mockXinfo.mockResolvedValue([
      ['name', config.consumerGroup, 'pending', 0, 'lag', null, 'last-delivered-id', '1732583921000-0']
    ]);
    mockXrange.mockResolvedValue(Array.from({ length: 10 }, (_, i) => [`173258392100${i}-0`, []]));

    const res = await postIngest();

    expect(res.status).toBe(202);
    expect(mockXrange).toHaveBeenCalledWith(
      config.streamKey,
      '(1732583921000-0',
      '+',
      'COUNT',
      config.streamMaxBacklog + 1
    );
    expect(mockXlen).not.toHaveBeenCalled();
    expect(mockProduceBatch).toHaveBeenCalledTimes(1);
  });

  it('returns 503 with Retry-After when lag is null and XRANGE exceeds the limit', async () => {
    mockXinfo.mockResolvedValue([
      ['name', config.consumerGroup, 'pending', 0, 'lag', null, 'last-delivered-id', '0-0']
    ]);
    mockXrange.mockResolvedValue(
      Array.from({ length: config.streamMaxBacklog + 1 }, (_, i) => [`1732583921-${i}`, []])
    );

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(mockXrange).toHaveBeenCalledWith(config.streamKey, '-', '+', 'COUNT', config.streamMaxBacklog + 1);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('treats missing stream as 0 backlog and rejects over-limit requests without hitting rate limiter', async () => {
    mockXinfo.mockRejectedValueOnce(new Error('ERR no such key'));
    expect(await getStreamBacklog(1000)).toBe(0);

    resetBacklogCache();
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 50_000, 'lag', config.streamMaxBacklog]]);
    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(res.body).toEqual({
      error: 'Service Unavailable: stream backlog exceeded',
      backlog: config.streamMaxBacklog + 50_000,
      limit: config.streamMaxBacklog
    });
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('shares one in-flight Redis query for concurrent callers and caches for ~1s', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 10, 'lag', 20]]);

    const concurrent = await Promise.all([
      getStreamBacklog(10_000),
      getStreamBacklog(10_000),
      getStreamBacklog(10_000),
      getStreamBacklog(10_000)
    ]);
    expect(concurrent).toEqual([30, 30, 30, 30]);
    expect(mockXinfo).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1100);
    expect(await getStreamBacklog(11_100)).toBe(30);
    expect(mockXinfo).toHaveBeenCalledTimes(2);
  });

  it('uses the highest backlog across group:parsers and group:archiver to trigger 503', async () => {
    mockXinfo.mockResolvedValue([
      ['name', config.consumerGroup, 'pending', 5, 'lag', 10],
      ['name', config.archiverConsumerGroup, 'pending', 0, 'lag', config.streamMaxBacklog + 1]
    ]);

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(res.body).toEqual({
      error: 'Service Unavailable: stream backlog exceeded',
      backlog: config.streamMaxBacklog + 1,
      limit: config.streamMaxBacklog
    });
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockProduceBatch).not.toHaveBeenCalled();
  });

  it('responds 503 when XINFO fails (Redis down) without touching rate limiter', async () => {
    mockXinfo.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379'));

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockProduceBatch).not.toHaveBeenCalled();
  });

  it('responds 503 with Retry-After when Redis noeviction rejects XADD with OOM', async () => {
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 10, 'lag', 20]]);
    mockProduceBatch.mockRejectedValueOnce(
      new Error("OOM command not allowed when used memory > 'maxmemory'.")
    );

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect((res.body as { error: string }).error).toContain('stream buffer rejected write');
  });

  it('responds 503 with Retry-After on Redis EXECABORT without exposing 500', async () => {
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 10, 'lag', 20]]);
    mockProduceBatch.mockRejectedValueOnce(
      new Error('EXECABORT Transaction discarded because of previous errors.')
    );

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect((res.body as { error: string }).error).toContain('stream buffer rejected write');
  });
});
