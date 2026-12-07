import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';
import { runSimulation } from './replay-logs.js';

interface WorkerTimingSnapshot {
  consumer: string;
  batches: number;
  logs: number;
  parseMs: number;
  insertMs: number;
  ackMs: number;
}

function extractLastTiming(logs: string[]): WorkerTimingSnapshot | null {
  const lines = logs.join('').split('\n').filter((l) => l.includes('[Worker Timings]'));
  if (lines.length === 0) return null;
  const last = lines[lines.length - 1];
  const jsonStart = last.indexOf('{');
  return jsonStart >= 0 ? (JSON.parse(last.slice(jsonStart)) as WorkerTimingSnapshot) : null;
}

async function runDrainForWorkers(workerCount: number, totalLogs = 200_000, workerBatchSize = 50) {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const api = startService('apps/ingest-api', {
    INGEST_API_PORT: '4017',
    STREAM_MAX_BACKLOG: '250000',
    INGEST_RATE_LIMIT_PER_MINUTE: '10000000'
  });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4017/health').then((r) => r.ok).catch(() => false)));
    const batchSize = 1000;
    const iterations = totalLogs / batchSize;
    await runSimulation(batchSize, iterations, 5, 'http://127.0.0.1:4017/api/v1/ingest');
  } finally {
    killHard(api.proc);
  }

  const workers = Array.from({ length: workerCount }, () =>
    startService('services/parser-workers', {
      WORKER_BATCH_SIZE: String(workerBatchSize),
      WORKER_LOG_TIMINGS: 'true',
      JANITOR_INTERVAL_MS: '60000',
      JANITOR_MIN_IDLE_MS: '120000'
    })
  );

  try {
    await waitUntil(async () => workers.every((w) => w.logs.join('').includes('listening')), 15_000, 20);
    const drainStart = performance.now();

    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogs && pending === 0;
    }, 300_000, 100);

    const drainSec = Number(((performance.now() - drainStart) / 1000).toFixed(3));
    const snaps = workers.map((w) => extractLastTiming(w.logs)).filter((s): s is WorkerTimingSnapshot => s !== null);
    const parseMs = Number(snaps.reduce((s, x) => s + x.parseMs, 0).toFixed(1));
    const insertMs = Number(snaps.reduce((s, x) => s + x.insertMs, 0).toFixed(1));
    const ackMs = Number(snaps.reduce((s, x) => s + x.ackMs, 0).toFixed(1));
    const stageTotal = Math.max(parseMs + insertMs + ackMs, 0.001);

    return {
      workers: workerCount,
      workerBatchSize,
      totalLogs,
      drainSec,
      logsPerSec: Math.round(totalLogs / drainSec),
      stageTotalsMs: { parseMs, insertMs, ackMs },
      stageSplitPct: {
        parsePct: Number(((parseMs / stageTotal) * 100).toFixed(1)),
        insertPct: Number(((insertMs / stageTotal) * 100).toFixed(1)),
        ackPct: Number(((ackMs / stageTotal) * 100).toFixed(1))
      }
    };
  } finally {
    for (const w of workers) killHard(w.proc);
    await redis.quit();
    await pool.end();
  }
}

async function main() {
  const results = [];
  for (const n of [1, 2, 4]) {
    results.push(await runDrainForWorkers(n));
  }
  console.log(JSON.stringify({ phase3Step0Baseline: results }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
