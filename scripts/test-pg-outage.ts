import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);

  const api = startService('apps/ingest-api', { INGEST_API_PORT: '4013', INGEST_RATE_LIMIT_PER_MINUTE: '10000' });
  const worker = startService('services/parser-workers', { WORKER_BATCH_SIZE: '25', JANITOR_INTERVAL_MS: '2000', JANITOR_MIN_IDLE_MS: '3000' });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4013/health').then((r) => r.ok).catch(() => false)));
    await waitUntil(async () => worker.logs.join('').includes('listening on stream:logs:raw'), 10_000, 100);

    const totalBatches = 10;
    const perBatch = 50;
    let pgStopped = false;

    for (let i = 0; i < totalBatches; i++) {
      const raw_logs = Array.from({ length: perBatch }, (_, j) => JSON.stringify({ level: 'INFO', message: `pg-outage-${i}-${j}` }));
      const res = await fetch('http://127.0.0.1:4013/api/v1/ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_name: 'pg-outage-test', raw_logs })
      });
      if (res.status !== 202) throw new Error(`Ingest returned ${res.status}`);

      if (i === 2) {
        execSync('docker stop logpulse-postgres', { stdio: 'inherit' });
        pgStopped = true;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (pgStopped) {
      await new Promise((r) => setTimeout(r, 3000));
      execSync('docker start logpulse-postgres', { stdio: 'inherit' });
      await waitUntil(async () => {
        try {
          execSync('docker exec logpulse-postgres pg_isready -U logpulse_admin -d logpulse', { stdio: 'ignore' });
          return true;
        } catch {
          return false;
        }
      }, 20_000, 500);
    }

    await waitUntil(async () => {
      const count = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return count === totalBatches * perBatch && pending === 0;
    }, 45_000, 250);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT event_id)::int AS distinct_events FROM logs_normalized');
    const dlqLen = await redis.xlen('stream:logs:dead-letter');
    const pending = await getPendingTotal(redis);
    const workerTransientLogs = worker.logs.join('').split('\n').filter((l) => l.includes('Transient sink error')).length;

    console.log(JSON.stringify({ test: '3_pg_outage', expected: totalBatches * perBatch, total: rows[0].total, distinctEvents: rows[0].distinct_events, dlqLen, pending, workerTransientLogs }, null, 2));
  } finally {
    killHard(worker.proc);
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
