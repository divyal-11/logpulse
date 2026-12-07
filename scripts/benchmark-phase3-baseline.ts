import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

interface WorkerTimingSnapshot {
  consumer: string;
  batches: number;
  logs: number;
  parseMs: number;
  insertMs: number;
  ackMs: number;
}

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  const res = execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });
  return res ?? '';
}

function parseLatestTimingsByConsumer(logs: string): WorkerTimingSnapshot[] {
  const byConsumer = new Map<string, WorkerTimingSnapshot>();
  for (const line of logs.split('\n')) {
    const idx = line.indexOf('[Worker Timings]');
    if (idx === -1) continue;
    const jsonStart = line.indexOf('{', idx);
    if (jsonStart === -1) continue;
    const snap = JSON.parse(line.slice(jsonStart)) as WorkerTimingSnapshot;
    byConsumer.set(snap.consumer, snap);
  }
  return [...byConsumer.values()];
}

function summarize(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  return { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1], runs: values };
}

async function runSingleDrain(workerCount: number, workerBatchSize: number, totalLogs = 200_000) {
  const { redis, pool } = createTestClients();
  try {
    runCompose('rm -f -s parser-worker', {}, true);
    await resetClusterState(redis, pool);
    await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

    // Fill 200,000 logs via replay container inside logpulse_logpulse-net
    const replayOut = runCompose(
      '--profile tools run --rm --no-deps replay',
      { REPLAY_BATCH_SIZE: '1000', REPLAY_ITERATIONS: String(totalLogs / 1000), REPLAY_CONCURRENCY: '5' },
      true
    );
    if (!replayOut.includes(`totalLogsSent: ${totalLogs}`)) {
      throw new Error(`Replay did not send all ${totalLogs} logs:\n${replayOut}`);
    }

    const workerEnv = {
      WORKER_BATCH_SIZE: String(workerBatchSize),
      WORKER_LOG_TIMINGS: 'true',
      JANITOR_INTERVAL_MS: '60000',
      JANITOR_MIN_IDLE_MS: '120000'
    };

    runCompose(`up -d --no-start --scale parser-worker=${workerCount} parser-worker`, workerEnv, true);
    const drainStart = performance.now();
    runCompose('start parser-worker', workerEnv, true);

    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogs && pending === 0;
    }, 180_000, 100);

    const drainSec = Number(((performance.now() - drainStart) / 1000).toFixed(3));
    const logs = runCompose('logs --no-color parser-worker', {}, true);
    const snaps = parseLatestTimingsByConsumer(logs);

    const parseMs = Number(snaps.reduce((s, x) => s + x.parseMs, 0).toFixed(1));
    const insertMs = Number(snaps.reduce((s, x) => s + x.insertMs, 0).toFixed(1));
    const ackMs = Number(snaps.reduce((s, x) => s + x.ackMs, 0).toFixed(1));
    const stageTotal = Math.max(parseMs + insertMs + ackMs, 0.001);

    return {
      drainSec,
      logsPerSec: Math.round(totalLogs / drainSec),
      parseMs,
      insertMs,
      ackMs,
      parsePct: Number(((parseMs / stageTotal) * 100).toFixed(1)),
      insertPct: Number(((insertMs / stageTotal) * 100).toFixed(1)),
      ackPct: Number(((ackMs / stageTotal) * 100).toFixed(1)),
      consumersReported: snaps.length
    };
  } finally {
    runCompose('rm -f -s parser-worker', {}, true);
    await redis.quit();
    await pool.end();
  }
}

async function main() {
  runCompose('rm -f -s parser-worker', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '250000',
    INGEST_RATE_LIMIT_PER_MINUTE: '10000000'
  });

  // Wait for ingest-api container health
  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await redis.quit();
  await pool.end();

  const configs = [
    { batchSize: 50, workers: 1 },
    { batchSize: 50, workers: 2 },
    { batchSize: 50, workers: 4 },
    { batchSize: 500, workers: 1 },
    { batchSize: 500, workers: 2 },
    { batchSize: 500, workers: 4 }
  ];

  const store = new Map<string, Awaited<ReturnType<typeof runSingleDrain>>[]>();
  for (const c of configs) store.set(`${c.batchSize}:${c.workers}`, []);

  // Interleave across 3 rounds
  for (let round = 1; round <= 3; round++) {
    for (const c of configs) {
      const res = await runSingleDrain(c.workers, c.batchSize);
      store.get(`${c.batchSize}:${c.workers}`)!.push(res);
      console.error(`[Baseline] round=${round}/3 batch=${c.batchSize} workers=${c.workers} -> ${res.logsPerSec} logs/s (${res.drainSec}s) [parse=${res.parsePct}% insert=${res.insertPct}% ack=${res.ackPct}%]`);
    }
  }

  const summary = configs.map((c) => {
    const runs = store.get(`${c.batchSize}:${c.workers}`)!;
    return {
      workerBatchSize: c.batchSize,
      workers: c.workers,
      totalLogs: 200_000,
      drainSec: summarize(runs.map((r) => r.drainSec)),
      logsPerSec: summarize(runs.map((r) => r.logsPerSec)),
      medianStageTotalsMs: {
        parseMs: summarize(runs.map((r) => r.parseMs)).median,
        insertMs: summarize(runs.map((r) => r.insertMs)).median,
        ackMs: summarize(runs.map((r) => r.ackMs)).median
      },
      medianStageSplitPct: {
        parsePct: summarize(runs.map((r) => r.parsePct)).median,
        insertPct: summarize(runs.map((r) => r.insertPct)).median,
        ackPct: summarize(runs.map((r) => r.ackPct)).median
      }
    };
  });

  console.log(JSON.stringify({ containerBaseline: summary }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
