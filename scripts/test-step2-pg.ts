import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

async function getMaxDeliveryCount(redis: ReturnType<typeof createTestClients>['redis']): Promise<number> {
  try {
    const rows = (await redis.xpending('stream:logs:raw', 'group:parsers', '-', '+', 500)) as [string, string, number, number][];
    return rows.reduce((max, row) => Math.max(max, Number(row[3] ?? 0)), 0);
  } catch {
    return 0;
  }
}

async function main() {
  const outageSeconds = Number(process.env.OUTAGE_SECONDS) || 150;
  const { redis, pool } = createTestClients();

  runCompose('rm -f -s parser-worker', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '250000',
    INGEST_RATE_LIMIT_PER_MINUTE: '10000000'
  });
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const workerEnv = {
    WORKER_USE_ACCUMULATOR: 'true',
    WORKER_SINK_MODE: 'unnest',
    WORKER_FLUSH_SIZE: '500',
    WORKER_FLUSH_INTERVAL_MS: '100',
    WORKER_BATCH_SIZE: '500',
    WORKER_BLOCK_MS: '100',
    JANITOR_INTERVAL_MS: '30000',
    JANITOR_MIN_IDLE_MS: '60000'
  };
  runCompose('up -d --scale parser-worker=1 parser-worker', workerEnv, true);

  try {
    await waitUntil(async () => runCompose('logs --no-color parser-worker', {}, true).includes('listening on stream:logs:raw'), 15_000, 200);

    let totalSent = 0;
    const sendBatch = () => {
      const out = runCompose(
        '--profile tools run --rm --no-deps replay',
        { REPLAY_BATCH_SIZE: '50', REPLAY_ITERATIONS: '1', REPLAY_CONCURRENCY: '1' },
        true
      );
      if (!out.includes('totalLogsSent: 50')) throw new Error(`Replay batch failed:\n${out}`);
      totalSent += 50;
    };

    // 3 initial batches before stopping Postgres
    for (let i = 0; i < 3; i++) {
      sendBatch();
      await new Promise((r) => setTimeout(r, 300));
    }

    const outageStart = Date.now();
    execSync('docker stop logpulse-postgres', { stdio: 'inherit' });

    let maxDeliveryObserved = 0;
    const outageEnd = outageStart + outageSeconds * 1000;
    while (Date.now() < outageEnd) {
      sendBatch();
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
    const workerLogs = runCompose('logs --no-color parser-worker', {}, true);
    const workerTransientLogs = workerLogs.split('\n').filter((l) => l.includes('Transient sink error')).length;

    console.log(JSON.stringify({
      test: 'step2_container_pg_outage_150s',
      actualOutageSec,
      totalSent,
      finalDbTotal: rows[0].total,
      distinctEvents: rows[0].distinct_events,
      dlqLen,
      pending,
      maxDeliveryCountObservedInXpending: maxDeliveryObserved,
      reclaimedCountFromMaxDelivery: Math.max(0, maxDeliveryObserved - 1),
      workerTransientLogs
    }, null, 2));
  } finally {
    runCompose('rm -f -s parser-worker', {}, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
