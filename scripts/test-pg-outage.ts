import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function getMaxDeliveryCount(redis: ReturnType<typeof createTestClients>['redis']): Promise<number> {
  try {
    const rows = (await redis.xpending('stream:logs:raw', 'group:parsers', '-', '+', 100)) as [string, string, number, number][];
    return rows.reduce((max, row) => Math.max(max, Number(row[3] ?? 0)), 0);
  } catch {
    return 0;
  }
}

async function main() {
  const outageSeconds = Number(process.env.OUTAGE_SECONDS) || 150;
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);

  const api = startService('apps/ingest-api', { INGEST_API_PORT: '4013', INGEST_RATE_LIMIT_PER_MINUTE: '100000' });
  // Use default janitor cadence: 30s interval, 60s min-idle
  const worker = startService('services/parser-workers', {
    WORKER_BATCH_SIZE: '25',
    JANITOR_INTERVAL_MS: '30000',
    JANITOR_MIN_IDLE_MS: '60000'
  });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4013/health').then((r) => r.ok).catch(() => false)));
    await waitUntil(async () => worker.logs.join('').includes('listening on stream:logs:raw'), 10_000, 100);

    const perBatch = 50;
    let totalSent = 0;

    const sendOneBatch = async (tag: number) => {
      const raw_logs = Array.from({ length: perBatch }, (_, j) => JSON.stringify({ level: 'INFO', message: `pg-outage-${tag}-${j}` }));
      const res = await fetch('http://127.0.0.1:4013/api/v1/ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_name: 'pg-outage-test', raw_logs })
      });
      if (res.status !== 202) throw new Error(`Ingest returned ${res.status}`);
      totalSent += perBatch;
    };

    // Send 3 initial batches before outage
    for (let i = 0; i < 3; i++) {
      await sendOneBatch(i);
      await new Promise((r) => setTimeout(r, 300));
    }

    const outageStart = Date.now();
    execSync('docker stop logpulse-postgres', { stdio: 'inherit' });

    let maxDeliveryObserved = 0;
    let batchIdx = 3;
    const outageEnd = outageStart + outageSeconds * 1000;

    // Keep ingesting every 5 seconds throughout the 150s Postgres outage
    while (Date.now() < outageEnd) {
      await sendOneBatch(batchIdx++);
      const maxDel = await getMaxDeliveryCount(redis);
      if (maxDel > maxDeliveryObserved) maxDeliveryObserved = maxDel;
      await new Promise((r) => setTimeout(r, 5000));
    }

    const actualOutageSec = Number(((Date.now() - outageStart) / 1000).toFixed(1));
    const maxDelBeforeRestart = await getMaxDeliveryCount(redis);
    if (maxDelBeforeRestart > maxDeliveryObserved) maxDeliveryObserved = maxDelBeforeRestart;

    execSync('docker start logpulse-postgres', { stdio: 'inherit' });
    await waitUntil(async () => {
      try {
        execSync('docker exec logpulse-postgres pg_isready -U logpulse_admin -d logpulse', { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    }, 30_000, 500);

    await waitUntil(async () => {
      const count = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return count === totalSent && pending === 0;
    }, 90_000, 500);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT event_id)::int AS distinct_events FROM logs_normalized');
    const dlqLen = await redis.xlen('stream:logs:dead-letter');
    const pending = await getPendingTotal(redis);
    const workerLogText = worker.logs.join('');
    const workerTransientLogs = workerLogText.split('\n').filter((l) => l.includes('Transient sink error')).length;
    const janitorSweepMatches = workerLogText.split('\n').filter((l) => l.includes('[Janitor] Sweep complete')).length;

    console.log(JSON.stringify({
      test: '3_pg_outage_150s',
      actualOutageSec,
      totalSent,
      finalDbTotal: rows[0].total,
      distinctEvents: rows[0].distinct_events,
      dlqLen,
      pending,
      maxDeliveryCountObservedInXpending: maxDeliveryObserved,
      reclaimedCountFromMaxDelivery: Math.max(0, maxDeliveryObserved - 1),
      workerTransientLogs,
      janitorSweepLogsAfterRecovery: janitorSweepMatches
    }, null, 2));
  } finally {
    killHard(worker.proc);
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
