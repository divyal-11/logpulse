import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

async function runSingleKillRound(
  runNumber: number,
  redis: ReturnType<typeof createTestClients>['redis'],
  pool: ReturnType<typeof createTestClients>['pool']
) {
  runCompose('rm -f -s parser-worker', {}, true);
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const start = performance.now();
  const totalLogs = 15_000;
  runCompose(
    '--profile tools run --rm --no-deps replay',
    { REPLAY_BATCH_SIZE: '1000', REPLAY_ITERATIONS: '15', REPLAY_CONCURRENCY: '5' },
    true
  );

  // Worker A uses new accumulator + UNNEST sink with slow janitor so we catch in-flight PEL
  const workerAEnv = {
    WORKER_USE_ACCUMULATOR: 'true',
    WORKER_SINK_MODE: 'unnest',
    WORKER_FLUSH_SIZE: '500',
    WORKER_FLUSH_INTERVAL_MS: '100',
    WORKER_BATCH_SIZE: '500',
    WORKER_BLOCK_MS: '100',
    JANITOR_INTERVAL_MS: '60000',
    JANITOR_MIN_IDLE_MS: '60000'
  };
  runCompose('up -d --scale parser-worker=1 parser-worker', workerAEnv, true);

  await waitUntil(async () => (await getPendingTotal(redis)) > 0, 15_000, 5);
  runCompose('kill -s KILL parser-worker', {}, true);

  const pendingAfterKill = await getPendingTotal(redis);
  const dbAfterKill = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);

  // Worker B uses new accumulator + UNNEST sink + fast janitor to reclaim Worker A's pending logs
  const workerBEnv = {
    WORKER_USE_ACCUMULATOR: 'true',
    WORKER_SINK_MODE: 'unnest',
    WORKER_FLUSH_SIZE: '500',
    WORKER_FLUSH_INTERVAL_MS: '100',
    WORKER_BATCH_SIZE: '500',
    WORKER_BLOCK_MS: '100',
    JANITOR_INTERVAL_MS: '1000',
    JANITOR_MIN_IDLE_MS: '2000'
  };
  runCompose('rm -f -s parser-worker', {}, true);
  runCompose('up -d --scale parser-worker=1 parser-worker', workerBEnv, true);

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
    runCompose('rm -f -s parser-worker', {}, true);
  }
}

async function main() {
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '250000',
    INGEST_RATE_LIMIT_PER_MINUTE: '10000000'
  });

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  try {
    const runs = [];
    for (let i = 1; i <= 5; i++) {
      runs.push(await runSingleKillRound(i, redis, pool));
    }
    console.log(JSON.stringify({ step2ContainerKillRecovery5x: runs }, null, 2));
  } finally {
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
