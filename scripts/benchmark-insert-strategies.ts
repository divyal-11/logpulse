import { randomUUID } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

type Strategy = 'row_by_row' | 'multi_row_values' | 'unnest';

interface BenchRow {
  id: string;
  eventId: string;
  timestamp: Date;
  ingestedAt: Date;
  serviceName: string;
  hostname: string;
  level: string;
  format: string;
  eventTemplate: string | null;
  message: string;
  attributesJson: string;
  raw: string;
}

const COLS =
  'id, event_id, timestamp, ingested_at, service_name, hostname, level, format, event_template, message, attributes, raw';

function buildRows(count: number, runSeed: string): BenchRow[] {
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
      eventId: `${runSeed}-${i}-0`,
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

async function insertRowByRow(pool: pg.Pool, rows: BenchRow[], batchSize: number): Promise<number> {
  const sql = `INSERT INTO logs_normalized (${COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) ON CONFLICT (event_id, timestamp) DO NOTHING`;
  let statements = 0;

  if (batchSize === 1) {
    for (const r of rows) {
      await pool.query(sql, [r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw]);
      statements++;
    }
    return statements;
  }

  const client = await pool.connect();
  try {
    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      await client.query('BEGIN');
      for (const r of slice) {
        await client.query(sql, [r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw]);
        statements++;
      }
      await client.query('COMMIT');
    }
  } finally {
    client.release();
  }
  return statements;
}

async function insertMultiRowValues(pool: pg.Pool, rows: BenchRow[], batchSize: number): Promise<number> {
  let statements = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize);
    const params: unknown[] = [];
    const tuples = slice.map((r, idx) => {
      const o = idx * 12;
      params.push(r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw);
      return `($${o+1},$${o+2},$${o+3},$${o+4},$${o+5},$${o+6},$${o+7},$${o+8},$${o+9},$${o+10},$${o+11}::jsonb,$${o+12})`;
    });
    const sql = `INSERT INTO logs_normalized (${COLS}) VALUES ${tuples.join(',')} ON CONFLICT (event_id, timestamp) DO NOTHING`;
    await pool.query(sql, params);
    statements++;
  }
  return statements;
}

async function insertUnnest(pool: pg.Pool, rows: BenchRow[], batchSize: number): Promise<number> {
  const sql = `
    INSERT INTO logs_normalized (${COLS})
    SELECT * FROM UNNEST(
      $1::uuid[], $2::varchar[], $3::timestamptz[], $4::timestamptz[],
      $5::varchar[], $6::varchar[], $7::varchar[], $8::varchar[],
      $9::text[], $10::text[], $11::jsonb[], $12::text[]
    )
    ON CONFLICT (event_id, timestamp) DO NOTHING
  `;
  let statements = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize);
    await pool.query(sql, [
      slice.map((r) => r.id),
      slice.map((r) => r.eventId),
      slice.map((r) => r.timestamp),
      slice.map((r) => r.ingestedAt),
      slice.map((r) => r.serviceName),
      slice.map((r) => r.hostname),
      slice.map((r) => r.level),
      slice.map((r) => r.format),
      slice.map((r) => r.eventTemplate),
      slice.map((r) => r.message),
      slice.map((r) => r.attributesJson),
      slice.map((r) => r.raw)
    ]);
    statements++;
  }
  return statements;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], runs: values };
}

async function runSuite(pool: pg.Pool, withGin: boolean) {
  if (withGin) {
    await pool.query('CREATE INDEX IF NOT EXISTS idx_logs_attributes_gin ON logs_normalized USING GIN (attributes);');
  } else {
    await pool.query('DROP INDEX IF EXISTS idx_logs_attributes_gin;');
  }

  const strategies: Strategy[] = ['row_by_row', 'multi_row_values', 'unnest'];
  const batchSizes = [1, 100, 500, 1000];
  const output = [];

  for (const strategy of strategies) {
    for (const batchSize of batchSizes) {
      const rowCount = batchSize === 1 ? 500 : strategy === 'row_by_row' ? 1000 : 10_000;
      const rpsRuns: number[] = [];
      const stmtMsRuns: number[] = [];

      for (let run = 1; run <= 3; run++) {
        await pool.query('TRUNCATE TABLE logs_normalized;');
        const data = buildRows(rowCount, `${withGin ? 'gin' : 'nogin'}-${strategy}-${batchSize}-${run}`);
        const start = performance.now();
        const stmts =
          strategy === 'row_by_row'
            ? await insertRowByRow(pool, data, batchSize)
            : strategy === 'multi_row_values'
              ? await insertMultiRowValues(pool, data, batchSize)
              : await insertUnnest(pool, data, batchSize);
        const elapsedMs = performance.now() - start;
        rpsRuns.push(Math.round(rowCount / (elapsedMs / 1000)));
        stmtMsRuns.push(Number((elapsedMs / stmts).toFixed(3)));
      }

      const rowResult = {
        ginIndex: withGin,
        strategy,
        batchSize,
        rowCountPerRun: rowCount,
        rowsPerSec: summarize(rpsRuns),
        msPerStatement: summarize(stmtMsRuns)
      };
      console.error(`[Step1] gin=${withGin} ${strategy} batch=${batchSize} -> median ${rowResult.rowsPerSec.median} rows/s (${rowResult.msPerStatement.median} ms/stmt)`);
      output.push(rowResult);
    }
  }
  return output;
}

async function main() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      'postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse'
  });

  try {
    // Warm up Postgres connection pool
    await pool.query('SELECT 1');
    const withGin = await runSuite(pool, true);
    const withoutGin = await runSuite(pool, false);
    console.log(JSON.stringify({ step1InsertBenchmark: [...withGin, ...withoutGin] }, null, 2));
  } finally {
    // Always restore GIN index and clean table
    await pool.query('CREATE INDEX IF NOT EXISTS idx_logs_attributes_gin ON logs_normalized USING GIN (attributes);');
    await pool.query('TRUNCATE TABLE logs_normalized;');
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
