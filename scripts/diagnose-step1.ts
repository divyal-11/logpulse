import { randomUUID } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const COLS =
  'id, event_id, timestamp, ingested_at, service_name, hostname, level, format, event_template, message, attributes, raw';

function buildBatch(count: number, seed: string) {
  const baseTs = Date.now();
  return Array.from({ length: count }, (_, i) => {
    const ts = new Date(baseTs - (i % 1000));
    const attrs = {
      environment: 'production',
      ip: `10.250.${(i >> 8) & 255}.${i & 255}`,
      status: i % 10 === 0 ? 500 : 200,
      method: i % 2 === 0 ? 'POST' : 'GET',
      path: '/api/v1/ingest',
      pid: 100 + (i % 64)
    };
    return {
      id: randomUUID(),
      eventId: `${seed}-${i}-0`,
      timestamp: ts,
      ingestedAt: ts,
      serviceName: `bench-svc-${i % 4}`,
      hostname: `node-${i % 8}`,
      level: i % 10 === 0 ? 'ERROR' : 'INFO',
      format: i % 2 === 0 ? 'JSON' : 'NGINX',
      eventTemplate: null,
      message: `Processed request #${i} from ${attrs.ip}`,
      attributesJson: JSON.stringify(attrs),
      raw: `{"i":${i},"ip":"${attrs.ip}","status":${attrs.status}}`
    };
  });
}

function stats(vals: number[]) {
  const s = [...vals].sort((a, b) => a - b);
  return {
    min: Number(s[0].toFixed(3)),
    median: Number(s[Math.floor(s.length / 2)].toFixed(3)),
    p95: Number(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3))
  };
}

function payloadBytes(sql: string, params: unknown[]): number {
  let bytes = Buffer.byteLength(sql, 'utf8');
  for (const p of params) {
    if (Array.isArray(p)) {
      for (const item of p) bytes += Buffer.byteLength(item instanceof Date ? item.toISOString() : String(item ?? ''), 'utf8');
    } else {
      bytes += Buffer.byteLength(p instanceof Date ? p.toISOString() : String(p ?? ''), 'utf8');
    }
  }
  return bytes;
}

async function main() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      'postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse'
  });

  try {
    await pool.query('SELECT 1');
    await pool.query('TRUNCATE TABLE logs_normalized;');

    const sizes = [1, 5, 10, 20, 50, 100, 200, 500];
    const sweep = [];

    for (const strategy of ['unnest', 'multi_row_values'] as const) {
      for (const size of sizes) {
        const latencies: number[] = [];
        let bytes = 0;

        for (let rep = 0; rep < 30; rep++) {
          const rows = buildBatch(size, `sweep-${strategy}-${size}-${rep}`);
          let sql = '';
          let params: unknown[] = [];

          if (strategy === 'unnest') {
            sql = `INSERT INTO logs_normalized (${COLS}) SELECT * FROM UNNEST($1::uuid[],$2::varchar[],$3::timestamptz[],$4::timestamptz[],$5::varchar[],$6::varchar[],$7::varchar[],$8::varchar[],$9::text[],$10::text[],$11::jsonb[],$12::text[]) ON CONFLICT (event_id, timestamp) DO NOTHING`;
            params = [
              rows.map((r) => r.id), rows.map((r) => r.eventId), rows.map((r) => r.timestamp), rows.map((r) => r.ingestedAt),
              rows.map((r) => r.serviceName), rows.map((r) => r.hostname), rows.map((r) => r.level), rows.map((r) => r.format),
              rows.map((r) => r.eventTemplate), rows.map((r) => r.message), rows.map((r) => r.attributesJson), rows.map((r) => r.raw)
            ];
          } else {
            const tuples = rows.map((r, idx) => {
              const o = idx * 12;
              params.push(r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw);
              return `($${o+1},$${o+2},$${o+3},$${o+4},$${o+5},$${o+6},$${o+7},$${o+8},$${o+9},$${o+10},$${o+11}::jsonb,$${o+12})`;
            });
            sql = `INSERT INTO logs_normalized (${COLS}) VALUES ${tuples.join(',')} ON CONFLICT (event_id, timestamp) DO NOTHING`;
          }

          if (rep === 0) bytes = payloadBytes(sql, params);
          const t0 = performance.now();
          await pool.query(sql, params);
          latencies.push(performance.now() - t0);
        }

        sweep.push({ strategy, rows: size, payloadBytes: bytes, latencyMs: stats(latencies) });
      }
    }

    await pool.query('TRUNCATE TABLE logs_normalized;');
    console.log(JSON.stringify({ sweep }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
