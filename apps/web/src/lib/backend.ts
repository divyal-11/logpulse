import { Redis } from 'ioredis';

export const BACKEND_URLS = {
  ingestApi: process.env.INGEST_API_URL || 'http://127.0.0.1:4000',
  anomalyDetector: process.env.ANOMALY_DETECTOR_URL || 'http://127.0.0.1:8000',
  triageAgent: process.env.TRIAGE_AGENT_URL || 'http://127.0.0.1:8001',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  streamRaw: process.env.REDIS_STREAM_RAW || 'stream:logs:raw'
} as const;

let redisClient: Redis | null = null;

export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis(BACKEND_URLS.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 800,
      enableReadyCheck: false
    });
    redisClient.on('error', () => {});
  }
  return redisClient;
}

export async function fetchWithTimeout<T>(url: string, init?: RequestInit, timeoutMs = 1500): Promise<{ ok: boolean; status: number; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 503, data: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function getRedisGroupStats() {
  const result = {
    healthy: false,
    parsersLag: 0,
    parsersPending: 0,
    archiverLag: 0,
    archiverPending: 0
  };
  try {
    const redis = getRedisClient();
    const pong = await redis.ping();
    result.healthy = pong === 'PONG';
    const rawGroups = (await redis.xinfo('GROUPS', BACKEND_URLS.streamRaw)) as unknown[];
    for (const g of rawGroups) {
      if (!Array.isArray(g)) continue;
      const map: Record<string, unknown> = {};
      for (let i = 0; i < g.length; i += 2) map[String(g[i])] = g[i + 1];
      if (map.name === 'group:parsers') {
        result.parsersPending = Number(map.pending ?? 0);
        result.parsersLag = Number(map.lag ?? 0);
      } else if (map.name === 'group:archiver') {
        result.archiverPending = Number(map.pending ?? 0);
        result.archiverLag = Number(map.lag ?? 0);
      }
    }
  } catch {
    // Stream may not exist yet before first ingest
  }
  return result;
}
