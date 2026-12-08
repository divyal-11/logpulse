import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

const INGEST_URL = 'http://127.0.0.1:4000/api/v1/ingest';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

async function main() {
  const { redis, pool } = createTestClients();

  runCompose('rm -f -s parser-worker archiver anomaly-detector triage-agent', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const origMaxMemory = ((await redis.config('GET', 'maxmemory')) as [string, string])[1];
  const info = await redis.info('memory');
  const usedBytesMatch = info.match(/used_memory:(\d+)/);
  const usedBytes = usedBytesMatch ? Number(usedBytesMatch[1]) : 1_000_000;

  // Leave small headroom above used_memory (~32 KiB) so rate-limit INCR succeeds and a 400-log
  // (~220 KiB) batch overflows maxmemory mid-MULTI, testing true EXECABORT/OOM all-or-nothing atomicity.
  const tinyLimitBytes = usedBytes + 32 * 1024;
  await redis.config('SET', 'maxmemory', String(tinyLimitBytes));

  const batchSize = 400;
  const payload = {
    service_name: 'oom-atomic-check',
    environment: 'production',
    hostname: 'oom-node-01',
    raw_logs: Array.from({ length: batchSize }, (_, i) =>
      JSON.stringify({ seq: i, level: 'INFO', message: `oom atomic verification payload ${i} ${'x'.repeat(512)}` })
    )
  };

  try {
    const xlenBefore = await redis.xlen('stream:logs:raw');

    const failedRes = await fetch(INGEST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const failedBody = (await failedRes.json()) as Record<string, unknown>;
    const retryAfter = failedRes.headers.get('retry-after');
    const xlenAfterRejected = await redis.xlen('stream:logs:raw');

    if (failedRes.status !== 503) {
      throw new Error(`Expected 503 during OOM/EXECABORT, got ${failedRes.status}: ${JSON.stringify(failedBody)}`);
    }
    if (!retryAfter) {
      throw new Error('Expected Retry-After header on 503 OOM rejection');
    }
    if (xlenAfterRejected !== xlenBefore) {
      throw new Error(`MULTI/EXEC violation: XLEN changed from ${xlenBefore} to ${xlenAfterRejected} on failed batch`);
    }

    // Raise maxmemory back cleanly and retry exact batch
    await redis.config('SET', 'maxmemory', origMaxMemory || String(512 * 1024 * 1024));
    const retryRes = await fetch(INGEST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (retryRes.status !== 202) {
      throw new Error(`Expected 202 on retry after raising maxmemory, got ${retryRes.status}`);
    }

    const xlenAfterRetry = await redis.xlen('stream:logs:raw');
    if (xlenAfterRetry !== batchSize) {
      throw new Error(`Expected XLEN=${batchSize} after retry, got ${xlenAfterRetry}`);
    }

    // Drain via parser-worker and confirm zero duplicates in Postgres
    runCompose('up -d --scale parser-worker=1 parser-worker', {}, true);
    await waitUntil(async () => {
      const c = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      return c >= batchSize && (await getPendingTotal(redis)) === 0;
    }, 20_000, 100);

    const pgCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    if (pgCount !== batchSize) {
      throw new Error(`Expected exact ${batchSize} Postgres rows (zero duplicates), got ${pgCount}`);
    }

    console.log(JSON.stringify({
      redisOomAtomicBatch: {
        tinyMaxMemoryBytes: tinyLimitBytes,
        rejectedStatus: failedRes.status,
        retryAfterSeconds: retryAfter,
        rejectedError: failedBody.error,
        xlenBefore,
        xlenAfterRejected,
        retryStatus: retryRes.status,
        xlenAfterRetry,
        postgresRowsAfterRetry: pgCount
      }
    }, null, 2));
  } finally {
    await redis.config('SET', 'maxmemory', origMaxMemory || String(512 * 1024 * 1024)).catch(() => {});
    runCompose('rm -f -s parser-worker', {}, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
