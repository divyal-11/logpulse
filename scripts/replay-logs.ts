import * as dotenv from 'dotenv';
import { pathToFileURL } from 'node:url';

dotenv.config({ path: './.env' });

const DEFAULT_URL = process.env.INGEST_API_URL || 'http://localhost:4000/api/v1/ingest';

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

export interface ReplayStats {
  totalLogsSent: number;
  batchSize: number;
  iterations: number;
  concurrency: number;
  rejected503: number;
  rejected429: number;
  durationSec: number;
  throughputLogsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export async function runSimulation(
  batchSize = Number(process.env.REPLAY_BATCH_SIZE) || 25,
  iterations = Number(process.env.REPLAY_ITERATIONS) || 4,
  concurrency = Number(process.env.REPLAY_CONCURRENCY) || 1,
  ingestUrl = DEFAULT_URL
): Promise<ReplayStats> {
  const latencies: number[] = [];
  let totalLogsSent = 0;
  let rejected503 = 0;
  let rejected429 = 0;
  let nextIdx = 0;

  const start = performance.now();

  async function workerTask() {
    while (true) {
      const i = nextIdx++;
      if (i >= iterations) return;
      const raw_logs = Array.from({ length: batchSize }, (_, j) => SAMPLE_LOGS[(i + j) % SAMPLE_LOGS.length]);
      const reqStart = performance.now();
      const res = await fetch(ingestUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}` },
        body: JSON.stringify({ service_name: `benchmark-service-${(i % 3) + 1}`, environment: 'staging', hostname: `sim-node-${i % 8}`, raw_logs })
      });
      latencies.push(performance.now() - reqStart);
      if (res.status === 202) totalLogsSent += batchSize;
      else if (res.status === 503) rejected503++;
      else if (res.status === 429) rejected429++;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, iterations) }, () => workerTask()));

  const durationSec = Math.max((performance.now() - start) / 1000, 0.001);
  latencies.sort((a, b) => a - b);

  const stats: ReplayStats = {
    totalLogsSent, batchSize, iterations, concurrency, rejected503, rejected429,
    durationSec: Number(durationSec.toFixed(3)),
    throughputLogsPerSec: Math.round(totalLogsSent / durationSec),
    p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95), p99Ms: percentile(latencies, 99)
  };
  console.log('[Replay Summary]', stats);
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSimulation().catch((err) => { console.error(err); process.exit(1); });
}
