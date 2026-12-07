import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';

const mockXinfo = vi.fn();
const mockXlen = vi.fn();
const mockCheckRateLimit = vi.fn();
const mockProduceBatch = vi.fn();

vi.mock('../lib/redis.js', () => ({
  redis: {
    xinfo: (...args: unknown[]) => mockXinfo(...args),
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

  it('falls back to XLEN + pending when Redis returns lag: null and treats missing stream as 0', async () => {
    mockXinfo.mockResolvedValueOnce([['name', config.consumerGroup, 'pending', 25, 'lag', null]]);
    mockXlen.mockResolvedValueOnce(150);
    expect(await getStreamBacklog(1000)).toBe(175);

    resetBacklogCache();
    mockXinfo.mockRejectedValueOnce(new Error('ERR no such key'));
    expect(await getStreamBacklog(1000)).toBe(0);
  });

  it('rejects requests over the limit with 503 + Retry-After and does not touch rate limiter', async () => {
    mockXinfo.mockResolvedValue([
      ['name', config.consumerGroup, 'pending', 50_000, 'lag', config.streamMaxBacklog]
    ]);

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(res.body).toEqual({
      error: 'Service Unavailable: stream backlog exceeded',
      backlog: config.streamMaxBacklog + 50_000,
      limit: config.streamMaxBacklog
    });
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockProduceBatch).not.toHaveBeenCalled();
  });

  it('caches backlog for ~1 second to avoid hitting Redis on every request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockXinfo.mockResolvedValue([['name', config.consumerGroup, 'pending', 10, 'lag', 20]]);

    expect(await getStreamBacklog()).toBe(30);
    vi.advanceTimersByTime(500);
    expect(await getStreamBacklog()).toBe(30);
    expect(mockXinfo).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(600);
    expect(await getStreamBacklog()).toBe(30);
    expect(mockXinfo).toHaveBeenCalledTimes(2);
  });

  it('responds 503 when XINFO fails (Redis down) without touching rate limiter', async () => {
    mockXinfo.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379'));

    const res = await postIngest();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(config.backpressureRetryAfterSeconds));
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockProduceBatch).not.toHaveBeenCalled();
  });
});
