import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

interface WorkerTimingSnapshot {
  consumer: string;
  parseMs: number;
  insertMs: number;
  ackMs: number;
}

type ConfigKey = 'a_phase2_default' | 'b_control_batch500' | 'c_accum_unnest';

const CONFIG_DEFS: Record<ConfigKey, { label: string; env: Record<string, string> }> = {
  a_phase2_default: {
    label: '(a) Phase 2 default (values, batch 50)',
    env: { WORKER_USE_ACCUMULATOR: 'false', WORKER_SINK_MODE: 'values', WORKER_BATCH_SIZE: '50', WORKER_BLOCK_MS: '2000' }
  },
  b_control_batch500: {
    label: '(b) Control (values, batch 500)',
    env: { WORKER_USE_ACCUMULATOR: 'false', WORKER_SINK_MODE: 'values', WORKER_BATCH_SIZE: '500', WORKER_BLOCK_MS: '2000' }
  },
  c_accum_unnest: {
    label: '(c) Accumulator + UNNEST (500/100ms)',
    env: { WORKER_USE_ACCUMULATOR: 'true', WORKER_SINK_MODE: 'unnest', WORKER_FLUSH_SIZE: '500', WORKER_FLUSH_INTERVAL_MS: '100', WORKER_BATCH_SIZE: '500', WORKER_BLOCK_MS: '100' }
  }
};

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

function parseLatestTimings(logs: string): WorkerTimingSnapshot[] {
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

function countPgCheckpointsSince(sinceIso: string): number {
  const pgLogs = execSync(`docker logs logpulse-postgres --since "${sinceIso}" 2>&1`, { encoding: 'utf8' });
  return pgLogs.split('\n').filter((l) => l.includes('checkpoint complete')).length;
}

function summarize(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  return { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1], runs: values };
}

async function runOne(configKey: ConfigKey, workerCount: number, totalLogs = 200_000) {
  const { redis, pool } = createTestClients();
  try {
    runCompose('rm -f -s parser-worker', {}, true);
    await resetClusterState(redis, pool);
    await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

    const replayOut = runCompose(
      '--profile tools run --rm --no-deps replay',
      { REPLAY_BATCH_SIZE: '1000', REPLAY_ITERATIONS: String(totalLogs / 1000), REPLAY_CONCURRENCY: '5' },
      true
    );
    if (!replayOut.includes(`totalLogsSent: ${totalLogs}`)) throw new Error(`Replay short:\n${replayOut}`);

    const workerEnv = {
      ...CONFIG_DEFS[configKey].env,
      WORKER_LOG_TIMINGS: 'true',
      JANITOR_INTERVAL_MS: '60000',
      JANITOR_MIN_IDLE_MS: '120000'
    };

    runCompose(`up -d --no-start --scale parser-worker=${workerCount} parser-worker`, workerEnv, true);
    const runStartIso = new Date().toISOString();
    const drainStart = performance.now();
    runCompose('start parser-worker', workerEnv, true);

    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogs && pending === 0;
    }, 180_000, 100);

    const drainSec = Number(((performance.now() - drainStart) / 1000).toFixed(3));
    const checkpoints = countPgCheckpointsSince(runStartIso);
    const snaps = parseLatestTimings(runCompose('logs --no-color parser-worker', {}, true));

    const parseMs = Number(snaps.reduce((s, x) => s + x.parseMs, 0).toFixed(1));
    const insertMs = Number(snaps.reduce((s, x) => s + x.insertMs, 0).toFixed(1));
    const ackMs = Number(snaps.reduce((s, x) => s + x.ackMs, 0).toFixed(1));
    const totalMs = Math.max(parseMs + insertMs + ackMs, 0.001);

    return {
      drainSec,
      logsPerSec: Math.round(totalLogs / drainSec),
      checkpoints,
      parseMs,
      insertMs,
      ackMs,
      parsePct: Number(((parseMs / totalMs) * 100).toFixed(1)),
      insertPct: Number(((insertMs / totalMs) * 100).toFixed(1)),
      ackPct: Number(((ackMs / totalMs) * 100).toFixed(1))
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

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await pool.query('ALTER SYSTEM SET log_checkpoints = on;');
  await pool.query('SELECT pg_reload_conf();');
  const chkShow = await pool.query('SHOW log_checkpoints;');
  console.error('[Step2 Bench] Postgres log_checkpoints =', chkShow.rows[0].log_checkpoints);

  const rotations: ConfigKey[][] = [
    ['a_phase2_default', 'b_control_batch500', 'c_accum_unnest'],
    ['b_control_batch500', 'c_accum_unnest', 'a_phase2_default'],
    ['c_accum_unnest', 'a_phase2_default', 'b_control_batch500'],
    ['a_phase2_default', 'c_accum_unnest', 'b_control_batch500'],
    ['b_control_batch500', 'a_phase2_default', 'c_accum_unnest']
  ];
  const workerCounts = [1, 2, 4];
  const store = new Map<string, Awaited<ReturnType<typeof runOne>>[]>();
  for (const cfg of rotations[0]) for (const w of workerCounts) store.set(`${cfg}:${w}`, []);

  try {
    for (let r = 0; r < rotations.length; r++) {
      for (const cfg of rotations[r]) {
        for (const w of workerCounts) {
          const res = await runOne(cfg, w);
          store.get(`${cfg}:${w}`)!.push(res);
          console.error(`[Step2] round=${r + 1}/5 ${cfg} workers=${w} -> ${res.logsPerSec} logs/s (${res.drainSec}s, checkpoints=${res.checkpoints}) [parse=${res.parsePct}% insert=${res.insertPct}% ack=${res.ackPct}%]`);
        }
      }
    }

    const summary = rotations[0].flatMap((cfg) =>
      workerCounts.map((w) => {
        const runs = store.get(`${cfg}:${w}`)!;
        return {
          config: cfg,
          label: CONFIG_DEFS[cfg].label,
          workers: w,
          drainSec: summarize(runs.map((x) => x.drainSec)),
          logsPerSec: summarize(runs.map((x) => x.logsPerSec)),
          checkpoints: runs.map((x) => x.checkpoints),
          totalCheckpoints: runs.reduce((s, x) => s + x.checkpoints, 0),
          medianStageMs: {
            parseMs: summarize(runs.map((x) => x.parseMs)).median,
            insertMs: summarize(runs.map((x) => x.insertMs)).median,
            ackMs: summarize(runs.map((x) => x.ackMs)).median
          },
          medianStagePct: {
            parsePct: summarize(runs.map((x) => x.parsePct)).median,
            insertPct: summarize(runs.map((x) => x.insertPct)).median,
            ackPct: summarize(runs.map((x) => x.ackPct)).median
          }
        };
      })
    );

    console.log(JSON.stringify({ step2Comparison: summary }, null, 2));
  } finally {
    await pool.query('ALTER SYSTEM RESET log_checkpoints;');
    await pool.query('SELECT pg_reload_conf();');
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
