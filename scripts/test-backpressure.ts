import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const api = startService('apps/ingest-api', {
    INGEST_API_PORT: '4014',
    STREAM_MAX_BACKLOG: '500',
    BACKPRESSURE_RETRY_AFTER_SECONDS: '5',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4014/health').then((r) => r.ok).catch(() => false)));

    let acceptedLogs = 0;
    let got503: { status: number; retryAfter: string | null; body: unknown } | null = null;
    const batch = Array.from({ length: 100 }, (_, i) => JSON.stringify({ level: 'INFO', message: `flood-${i}` }));

    for (let i = 0; i < 30; i++) {
      const res = await fetch('http://127.0.0.1:4014/api/v1/ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_name: 'flood-test', raw_logs: batch })
      });
      if (res.status === 202) {
        acceptedLogs += batch.length;
      } else if (res.status === 503) {
        got503 = { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() };
        break;
      }
      await new Promise((r) => setTimeout(r, 150)); // Let 1s backlog cache expire across iterations
    }

    if (!got503) throw new Error('Expected 503 backpressure response but never hit it');

    const worker = startService('services/parser-workers', { WORKER_BATCH_SIZE: '100', JANITOR_INTERVAL_MS: '5000', JANITOR_MIN_IDLE_MS: '10000' });
    let recovered202 = false;
    try {
      await waitUntil(async () => {
        const res = await fetch('http://127.0.0.1:4014/api/v1/ingest', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ service_name: 'flood-probe', raw_logs: [JSON.stringify({ level: 'INFO', message: 'probe-after-drain' })] })
        });
        if (res.status === 202) {
          acceptedLogs += 1;
          recovered202 = true;
          return true;
        }
        return false;
      }, 20_000, 1100);

      await waitUntil(async () => {
        const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
        const pending = await getPendingTotal(redis);
        return dbCount === acceptedLogs && pending === 0;
      }, 20_000, 200);

      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      console.log(JSON.stringify({ test: '4_backpressure_recovery', got503, recovered202, acceptedLogs, dbCount }, null, 2));
    } finally {
      killHard(worker.proc);
    }
  } finally {
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
