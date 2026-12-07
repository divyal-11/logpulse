import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const INGEST_API_URL = process.env.INGEST_API_URL || 'http://ingest-api:4000/api/v1/ingest';
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://logpulse_admin:logpulse_secure_password@postgres:5432/logpulse';
const RATE_PER_SEC = Number(process.env.LIGHT_RATE_PER_SEC) || 10;
const DURATION_SEC = Number(process.env.LIGHT_DURATION_SEC) || 60;
const POLL_INTERVAL_MS = Number(process.env.LIGHT_POLL_MS) || 5;

function percentile(sorted: number[], q: number): number {
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function main() {
  const pool = new Pool({ connectionString: DATABASE_URL });
  const totalLogs = RATE_PER_SEC * DURATION_SEC;
  const intervalMs = 1000 / RATE_PER_SEC;

  const inFlight = new Map<string, number>();
  const latenciesMs: number[] = [];
  let sentCount = 0;
  let sendingDone = false;
  let polling = false;

  const startMs = performance.now();

  const pollTimer = setInterval(async () => {
    if (polling || inFlight.size === 0) return;
    polling = true;
    try {
      const pendingTags = [...inFlight.keys()];
      const res = await pool.query<{ message: string }>(
        'SELECT message FROM logs_normalized WHERE message = ANY($1::text[])',
        [pendingTags]
      );
      const visibleAt = performance.now();
      for (const row of res.rows) {
        const acceptMs = inFlight.get(row.message);
        if (acceptMs !== undefined) {
          latenciesMs.push(Math.max(0, visibleAt - acceptMs));
          inFlight.delete(row.message);
        }
      }
    } finally {
      polling = false;
    }
  }, POLL_INTERVAL_MS);

  try {
    for (let i = 0; i < totalLogs; i++) {
      const targetAt = startMs + i * intervalMs;
      const waitMs = targetAt - performance.now();
      if (waitMs > 1) await new Promise((r) => setTimeout(r, waitMs));

      const probeTag = `probe-${i}-${crypto.randomUUID()}`;
      const body = JSON.stringify({
        service_name: 'latency-probe',
        environment: 'production',
        hostname: 'probe-01',
        raw_logs: [
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'INFO',
            service: 'latency-probe',
            message: probeTag
          })
        ]
      });

      const resp = await fetch(INGEST_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      if (resp.status !== 202) {
        throw new Error(`Unexpected status ${resp.status}: ${await resp.text()}`);
      }
      await resp.arrayBuffer();

      const acceptedAt = performance.now();
      inFlight.set(probeTag, acceptedAt);
      sentCount++;
    }
    sendingDone = true;
    const sendDurationSec = (performance.now() - startMs) / 1000;

    const drainDeadline = performance.now() + 15_000;
    while (inFlight.size > 0 && performance.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    clearInterval(pollTimer);
    if (inFlight.size > 0) {
      throw new Error(`${inFlight.size} logs still not visible in Postgres after 15s drain`);
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    console.log(JSON.stringify({
      sentCount,
      measuredCount: sorted.length,
      sendingDone,
      durationSec: Number(sendDurationSec.toFixed(2)),
      achievedRatePerSec: Number((sentCount / sendDurationSec).toFixed(2)),
      latencyMs: {
        min: Number(sorted[0].toFixed(2)),
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        p99: percentile(sorted, 0.99),
        max: Number(sorted[sorted.length - 1].toFixed(2))
      }
    }));
  } finally {
    clearInterval(pollTimer);
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
