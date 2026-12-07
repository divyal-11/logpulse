import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function runSingleKillRound(
  runNumber: number,
  redis: ReturnType<typeof createTestClients>['redis'],
  pool: ReturnType<typeof createTestClients>['pool']
) {
  await resetClusterState(redis, pool);
  const start = performance.now();
  const totalLogs = 5000;
  const sample = JSON.stringify({ level: 'INFO', message: `kill-recovery-run-${runNumber}` });

  for (let b = 0; b < 25; b++) {
    const res = await fetch('http://127.0.0.1:4011/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_name: 'kill-test', raw_logs: Array(200).fill(sample) })
    });
    if (res.status !== 202) throw new Error(`Expected 202, got ${res.status}`);
  }

  const workerA = startService('services/parser-workers', { WORKER_BATCH_SIZE: '25', JANITOR_INTERVAL_MS: '60000', JANITOR_MIN_IDLE_MS: '60000' });
  await waitUntil(async () => (await getPendingTotal(redis)) > 0, 15_000, 5);
  killHard(workerA.proc);

  const pendingAfterKill = await getPendingTotal(redis);
  const dbAfterKill = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);

  const workerB = startService('services/parser-workers', { WORKER_BATCH_SIZE: '50', JANITOR_INTERVAL_MS: '1000', JANITOR_MIN_IDLE_MS: '2000' });
  try {
    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogs && pending === 0;
    }, 30_000, 200);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT event_id)::int AS distinct_events FROM logs_normalized');
    const finalPending = await getPendingTotal(redis);
    const dlqLen = await redis.xlen('stream:logs:dead-letter');
    return {
      run: runNumber,
      totalLogs,
      dbAfterKill,
      pendingAfterKill,
      finalDbTotal: rows[0].total,
      distinctEvents: rows[0].distinct_events,
      finalPending,
      dlqLen,
      durationSec: Number(((performance.now() - start) / 1000).toFixed(2))
    };
  } finally {
    killHard(workerB.proc);
  }
}

async function main() {
  const runsCount = Number(process.env.KILL_RUNS) || 5;
  const { redis, pool } = createTestClients();
  const api = startService('apps/ingest-api', { INGEST_API_PORT: '4011', INGEST_RATE_LIMIT_PER_MINUTE: '1000000' });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4011/health').then((r) => r.ok).catch(() => false)));
    const runs = [];
    for (let i = 1; i <= runsCount; i++) {
      runs.push(await runSingleKillRound(i, redis, pool));
    }
    console.log(JSON.stringify({ test: '1_kill_recovery_5x', runs }, null, 2));
  } finally {
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
