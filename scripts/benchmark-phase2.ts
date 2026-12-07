import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';
import { runSimulation } from './replay-logs.js';

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const api = startService('apps/ingest-api', {
    INGEST_API_PORT: '4015',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000',
    STREAM_MAX_BACKLOG: '200000'
  });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4015/health').then((r) => r.ok).catch(() => false)));

    const batchSize = 200;
    const iterations = 50;
    const concurrency = 5;
    const totalExpected = batchSize * iterations;

    // 1. Measure Ingest API throughput & p50/p95/p99 latency while queuing 10,000 logs
    const ingestStats = await runSimulation(batchSize, iterations, concurrency, 'http://127.0.0.1:4015/api/v1/ingest');

    // 2. Start 2 workers and measure exact backlog drain time from Redis -> Postgres
    const w1 = startService('services/parser-workers', { WORKER_BATCH_SIZE: '100', JANITOR_INTERVAL_MS: '30000', JANITOR_MIN_IDLE_MS: '60000' });
    const w2 = startService('services/parser-workers', { WORKER_BATCH_SIZE: '100', JANITOR_INTERVAL_MS: '30000', JANITOR_MIN_IDLE_MS: '60000' });

    try {
      await waitUntil(async () => w1.logs.join('').includes('listening') && w2.logs.join('').includes('listening'), 10_000, 20);
      const drainStart = performance.now();

      await waitUntil(async () => {
        const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
        const pending = await getPendingTotal(redis);
        return dbCount === totalExpected && pending === 0;
      }, 60_000, 50);

      const backlogDrainSec = Number(((performance.now() - drainStart) / 1000).toFixed(3));
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const dlqCount = await redis.xlen('stream:logs:dead-letter');

      console.log(JSON.stringify({
        test: '5_benchmark',
        workers: 2,
        workerBatchSize: 100,
        ingestStats,
        backlogDrainSec,
        workerDrainThroughputLogsPerSec: Math.round(dbCount / backlogDrainSec),
        dbCount,
        dlqCount
      }, null, 2));
    } finally {
      killHard(w1.proc);
      killHard(w2.proc);
    }
  } finally {
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
