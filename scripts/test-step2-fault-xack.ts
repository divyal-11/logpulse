import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

function getContainerState(name: string): { status: string; exitCode: number } {
  const raw = execSync(`docker inspect -f "{{.State.Status}} {{.State.ExitCode}}" ${name}`, { encoding: 'utf8' }).trim();
  const [status, code] = raw.split(' ');
  return { status, exitCode: Number(code) };
}

function sumConflictSkipped(logs: string): number {
  let skipped = 0;
  for (const line of logs.split('\n')) {
    const m = line.match(/\[Sink\] ON CONFLICT DO NOTHING skipped=(\d+)/);
    if (m) skipped += Number(m[1]);
  }
  return skipped;
}

async function runSingleFaultRound(
  runNumber: number,
  redis: ReturnType<typeof createTestClients>['redis'],
  pool: ReturnType<typeof createTestClients>['pool']
) {
  runCompose('rm -f -s parser-worker', {}, true);
  try { execSync('docker rm -f logpulse-fault-worker', { stdio: 'ignore' }); } catch {}

  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const totalLogs = 1500;
  const start = performance.now();

  const replayOut = runCompose(
    '--profile tools run --rm --no-deps replay',
    { REPLAY_BATCH_SIZE: '500', REPLAY_ITERATIONS: '3', REPLAY_CONCURRENCY: '1' },
    true
  );
  if (!replayOut.includes(`totalLogsSent: ${totalLogs}`)) {
    throw new Error(`Replay did not send ${totalLogs} logs:\n${replayOut}`);
  }

  // Worker A: test-only fault hook exits immediately after batch 1 insert and before XACK.
  const workerAEnv = {
    WORKER_USE_ACCUMULATOR: 'true',
    WORKER_SINK_MODE: 'unnest',
    WORKER_FLUSH_SIZE: '500',
    WORKER_FLUSH_INTERVAL_MS: '100',
    WORKER_BATCH_SIZE: '500',
    WORKER_BLOCK_MS: '100',
    JANITOR_INTERVAL_MS: '60000',
    JANITOR_MIN_IDLE_MS: '60000',
    WORKER_TEST_FAULT_AFTER_INSERT_BEFORE_XACK: 'true'
  };

  runCompose(
    'run -d --no-deps --name logpulse-fault-worker parser-worker',
    workerAEnv,
    true
  );

  await waitUntil(async () => {
    const st = getContainerState('logpulse-fault-worker');
    return st.status === 'exited';
  }, 15_000, 50);

  const faultState = getContainerState('logpulse-fault-worker');
  const faultLogs = execSync('docker logs logpulse-fault-worker 2>&1', { encoding: 'utf8' });
  try { execSync('docker rm -f logpulse-fault-worker', { stdio: 'ignore' }); } catch {}

  if (faultState.exitCode !== 1 || !faultLogs.includes('[TEST FAULT] Exiting immediately after sink insert')) {
    throw new Error(`Fault hook did not trigger as expected (exitCode=${faultState.exitCode}):\n${faultLogs}`);
  }

  const dbAfterFault = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
  const pendingAfterFault = await getPendingTotal(redis);

  // Worker B: normal recovery worker reclaims Worker A's unacked entries; ON CONFLICT DO NOTHING skips duplicates.
  const workerBEnv = {
    WORKER_USE_ACCUMULATOR: 'true',
    WORKER_SINK_MODE: 'unnest',
    WORKER_FLUSH_SIZE: '500',
    WORKER_FLUSH_INTERVAL_MS: '100',
    WORKER_BATCH_SIZE: '500',
    WORKER_BLOCK_MS: '100',
    JANITOR_INTERVAL_MS: '500',
    JANITOR_MIN_IDLE_MS: '2000',
    WORKER_TEST_FAULT_AFTER_INSERT_BEFORE_XACK: 'false'
  };
  runCompose('up -d --scale parser-worker=1 parser-worker', workerBEnv, true);

  try {
    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogs && pending === 0;
    }, 30_000, 100);

    const workerBLogs = runCompose('logs --no-color parser-worker', {}, true);
    const rowsSkippedByOnConflict = sumConflictSkipped(workerBLogs);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT event_id)::int AS distinct_events FROM logs_normalized');
    const finalPending = await getPendingTotal(redis);
    const dlqLen = await redis.xlen('stream:logs:dead-letter');

    return {
      run: runNumber,
      totalLogs,
      faultExitCode: faultState.exitCode,
      dbAfterFault,
      pendingAfterFault,
      rowsSkippedByOnConflict,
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
  runCompose('rm -f -s parser-worker', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  try {
    const runs = [];
    for (let i = 1; i <= 5; i++) {
      const res = await runSingleFaultRound(i, redis, pool);
      runs.push(res);
      if (
        res.finalDbTotal !== res.totalLogs ||
        res.distinctEvents !== res.totalLogs ||
        res.finalPending !== 0 ||
        res.dlqLen !== 0 ||
        res.rowsSkippedByOnConflict !== res.dbAfterFault
      ) {
        throw new Error(`Fault recovery run ${i} failed assertions: ${JSON.stringify(res)}`);
      }
    }
    console.log(JSON.stringify({ step2FaultAfterInsertBeforeAck5x: runs }, null, 2));
  } finally {
    try { execSync('docker rm -f logpulse-fault-worker', { stdio: 'ignore' }); } catch {}
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
