import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

async function runLatencyConfig(
  label: string,
  workerEnv: Record<string, string>,
  redis: ReturnType<typeof createTestClients>['redis'],
  pool: ReturnType<typeof createTestClients>['pool']
) {
  runCompose('rm -f -s parser-worker', {}, true);
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  runCompose('up -d --scale parser-worker=1 parser-worker', {
    ...workerEnv,
    JANITOR_INTERVAL_MS: '60000',
    JANITOR_MIN_IDLE_MS: '60000',
    WORKER_LOG_TIMINGS: 'true'
  }, true);

  try {
    await waitUntil(async () => {
      const logs = runCompose('logs --no-color parser-worker', {}, true);
      return logs.includes('listening on stream:logs:raw');
    }, 15_000, 200);
    await new Promise((r) => setTimeout(r, 500));

    const out = runCompose(
      '--profile tools run --rm --no-deps replay pnpm exec tsx scripts/measure-light-latency.ts',
      {},
      true
    );
    const jsonLine = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
    if (!jsonLine) throw new Error(`Missing JSON output from measure-light-latency:\n${out}`);
    const metrics = JSON.parse(jsonLine);

    const dbTotal = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    const pending = await getPendingTotal(redis);
    return { label, dbTotal, pending, ...metrics };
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
    const configB = await runLatencyConfig(
      '(b) Control (values, batch 500, no accumulator)',
      { WORKER_USE_ACCUMULATOR: 'false', WORKER_SINK_MODE: 'values', WORKER_BATCH_SIZE: '500', WORKER_BLOCK_MS: '2000' },
      redis,
      pool
    );

    const configC = await runLatencyConfig(
      '(c) Accumulator + UNNEST (500/100ms)',
      { WORKER_USE_ACCUMULATOR: 'true', WORKER_SINK_MODE: 'unnest', WORKER_FLUSH_SIZE: '500', WORKER_FLUSH_INTERVAL_MS: '100', WORKER_BATCH_SIZE: '500', WORKER_BLOCK_MS: '100' },
      redis,
      pool
    );

    console.log(JSON.stringify({ lightTrafficLatency10LogsPerSec60s: [configB, configC] }, null, 2));
  } finally {
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
