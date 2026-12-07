import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

const SAMPLE_LOGS = [
  '081109 203518 143 INFO dfs.DataNode$DataXceiver: Receiving block blk_-160899983557502474 src: /10.250.19.102:54106 dest: /10.250.19.102:50010',
  '081109 203519 145 INFO dfs.DataNode$PacketResponder: PacketResponder 1 for block blk_-160899983557502474 terminating',
  '<34>1 2026-11-12T01:20:00.003Z worker-node-01 sshd 2412 - - Failed password for invalid user admin from 192.168.1.105 port 42112 ssh2',
  '192.168.1.50 - - [12/Nov/2026:01:20:05 +0000] "GET /api/v1/health HTTP/1.1" 200 64 "-" "Go-http-client/1.1"',
  JSON.stringify({ timestamp: new Date().toISOString(), level: 'ERROR', service: 'payment-gateway', trace_id: 'tr-9948271', message: 'DB timeout', latency_ms: 5002 })
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);

  // Rate limit raised so single-host sustained benchmark measures ingestion/worker throughput (429 tested separately)
  const api = startService('apps/ingest-api', {
    INGEST_API_PORT: '4015',
    INGEST_RATE_LIMIT_PER_MINUTE: '10000000',
    STREAM_MAX_BACKLOG: '200000'
  });

  const workerCount = 4;
  const workerBatchSize = 100;
  const workers = Array.from({ length: workerCount }, () =>
    startService('services/parser-workers', { WORKER_BATCH_SIZE: String(workerBatchSize), JANITOR_INTERVAL_MS: '30000', JANITOR_MIN_IDLE_MS: '60000' })
  );

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4015/health').then((r) => r.ok).catch(() => false)));
    await waitUntil(async () => workers.every((w) => w.logs.join('').includes('listening')), 15_000, 100);

    const ingestBatchSize = 50;
    const minDurationMs = 62_000;
    const minLogs = 210_000;
    const concurrency = 4;
    const pacingMs = 45; // ~88 req/s across 4 callers -> ~4,400 logs/s -> ~270k logs over ~62s

    const latencies: number[] = [];
    let totalRequests = 0;
    let totalLogsAccepted = 0;
    let rejected503 = 0;
    let rejected429 = 0;

    const testStart = performance.now();
    const runStartMs = Date.now();

    async function caller(id: number) {
      let i = 0;
      while (Date.now() - runStartMs < minDurationMs || totalLogsAccepted < minLogs) {
        const raw_logs = Array.from({ length: ingestBatchSize }, (_, j) => SAMPLE_LOGS[(i + j) % SAMPLE_LOGS.length]);
        const reqStart = performance.now();
        const res = await fetch('http://127.0.0.1:4015/api/v1/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.10.${id}.${(i % 200) + 1}` },
          body: JSON.stringify({ service_name: `bench-svc-${id}`, environment: 'staging', hostname: `bench-node-${id}`, raw_logs })
        });
        latencies.push(performance.now() - reqStart);
        totalRequests++;
        if (res.status === 202) totalLogsAccepted += ingestBatchSize;
        else if (res.status === 503) rejected503++;
        else if (res.status === 429) rejected429++;
        i++;
        await new Promise((r) => setTimeout(r, pacingMs));
      }
    }

    await Promise.all(Array.from({ length: concurrency }, (_, id) => caller(id)));
    const ingestDurationSec = Number(((performance.now() - testStart) / 1000).toFixed(3));
    const drainWaitStart = performance.now();

    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      return dbCount === totalLogsAccepted && pending === 0;
    }, 120_000, 100);

    const tailDrainSec = Number(((performance.now() - drainWaitStart) / 1000).toFixed(3));
    const totalEndToEndSec = Number(((performance.now() - testStart) / 1000).toFixed(3));
    const { rows } = await pool.query('SELECT COUNT(*)::int AS total, COUNT(DISTINCT event_id)::int AS distinct_events FROM logs_normalized');
    const dlqCount = await redis.xlen('stream:logs:dead-letter');
    latencies.sort((a, b) => a - b);

    console.log(JSON.stringify({
      test: '5_sustained_benchmark',
      workload: { totalRequests, ingestBatchSize, concurrency, totalLogsAccepted, rejected503, rejected429 },
      workers: { workerCount, workerBatchSize },
      ingestDurationSec,
      tailDrainSec,
      totalEndToEndSec,
      sustainedEndToEndThroughputLogsPerSec: Math.round(rows[0].total / totalEndToEndSec),
      ingestThroughputLogsPerSec: Math.round(totalLogsAccepted / ingestDurationSec),
      latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99) },
      finalDbTotal: rows[0].total,
      distinctEvents: rows[0].distinct_events,
      dlqCount
    }, null, 2));
  } finally {
    for (const w of workers) killHard(w.proc);
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
