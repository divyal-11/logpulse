import { randomUUID, getRandomValues } from 'node:crypto';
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

function buildRows(count: number, seed: string): BenchRow[] {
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

async function execBatch(pool: pg.Pool, table: string, strategy: Strategy, slice: BenchRow[]): Promise<number> {
  if (strategy === 'row_by_row') {
    const sql = `INSERT INTO ${table} (${COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) ON CONFLICT (event_id, timestamp) DO NOTHING`;
    if (slice.length === 1) {
      const r = slice[0];
      await pool.query(sql, [r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw]);
      return 1;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const r of slice) {
        await client.query(sql, [r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw]);
      }
      await client.query('COMMIT');
      return slice.length;
    } finally {
      client.release();
    }
  }

  if (strategy === 'multi_row_values') {
    const params: unknown[] = [];
    const tuples = slice.map((r, idx) => {
      const o = idx * 12;
      params.push(r.id, r.eventId, r.timestamp, r.ingestedAt, r.serviceName, r.hostname, r.level, r.format, r.eventTemplate, r.message, r.attributesJson, r.raw);
      return `($${o+1},$${o+2},$${o+3},$${o+4},$${o+5},$${o+6},$${o+7},$${o+8},$${o+9},$${o+10},$${o+11}::jsonb,$${o+12})`;
    });
    await pool.query(`INSERT INTO ${table} (${COLS}) VALUES ${tuples.join(',')} ON CONFLICT (event_id, timestamp) DO NOTHING`, params);
    return 1;
  }

  await pool.query(
    `INSERT INTO ${table} (${COLS}) SELECT * FROM UNNEST($1::uuid[],$2::varchar[],$3::timestamptz[],$4::timestamptz[],$5::varchar[],$6::varchar[],$7::varchar[],$8::varchar[],$9::text[],$10::text[],$11::jsonb[],$12::text[]) ON CONFLICT (event_id, timestamp) DO NOTHING`,
    [
      slice.map((r) => r.id), slice.map((r) => r.eventId), slice.map((r) => r.timestamp), slice.map((r) => r.ingestedAt),
      slice.map((r) => r.serviceName), slice.map((r) => r.hostname), slice.map((r) => r.level), slice.map((r) => r.format),
      slice.map((r) => r.eventTemplate), slice.map((r) => r.message), slice.map((r) => r.attributesJson), slice.map((r) => r.raw)
    ]
  );
  return 1;
}

async function setupTwinTable(pool: pg.Pool) {
  await pool.query('DROP TABLE IF EXISTS logs_normalized_nogin CASCADE;');
  await pool.query(`
    CREATE TABLE logs_normalized_nogin (
      id UUID NOT NULL DEFAULT gen_random_uuid(),
      event_id VARCHAR(64) NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      service_name VARCHAR(64) NOT NULL,
      hostname VARCHAR(128) NOT NULL DEFAULT 'unknown-host',
      level VARCHAR(16) NOT NULL,
      format VARCHAR(16) NOT NULL,
      event_template TEXT,
      message TEXT NOT NULL,
      attributes JSONB DEFAULT '{}'::jsonb,
      raw TEXT NOT NULL,
      PRIMARY KEY (id, timestamp),
      CONSTRAINT uq_nogin_event_timestamp UNIQUE (event_id, timestamp)
    ) PARTITION BY RANGE (timestamp);
    CREATE TABLE logs_nogin_p_default PARTITION OF logs_normalized_nogin DEFAULT;
    CREATE INDEX idx_nogin_timestamp ON logs_normalized_nogin (timestamp DESC);
    CREATE INDEX idx_nogin_service_level ON logs_normalized_nogin (service_name, level);
    CREATE INDEX idx_nogin_event_template ON logs_normalized_nogin (event_template);
  `);
  await pool.query(`
    DO $$
    DECLARE cur_d DATE := CURRENT_DATE; p_d DATE; p_name TEXT;
    BEGIN
      FOR i IN -7..7 LOOP
        p_d := cur_d + i;
        p_name := 'logs_nogin_p_' || TO_CHAR(p_d, 'YYYY_MM_DD');
        EXECUTE format('CREATE TABLE %I PARTITION OF logs_normalized_nogin FOR VALUES FROM (%L) TO (%L)', p_name, TO_CHAR(p_d, 'YYYY-MM-DD 00:00:00+00'), TO_CHAR(p_d + 1, 'YYYY-MM-DD 00:00:00+00'));
      END LOOP;
    END $$;
  `);
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  const randValues = new Uint32Array(copy.length);
  getRandomValues(randValues);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor((randValues[i] / (0xffffffff + 1)) * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function summarize(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  return { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1], runs: values };
}

async function runConfigRound(pool: pg.Pool, ginIndex: boolean, strategy: Strategy, batchSize: number, seed: string) {
  const table = ginIndex ? 'logs_normalized' : 'logs_normalized_nogin';
  const isBatched = strategy !== 'row_by_row' && batchSize >= 100;
  const targetRows = isBatched ? 20_000 : 0;
  const timeLimitMs = isBatched ? 0 : 2000;

  let rowsInserted = 0;
  let stmts = 0;
  const start = performance.now();

  if (isBatched) {
    const all = buildRows(targetRows, seed);
    for (let i = 0; i < all.length; i += batchSize) {
      stmts += await execBatch(pool, table, strategy, all.slice(i, i + batchSize));
      rowsInserted += Math.min(batchSize, all.length - i);
    }
  } else {
    let chunkIdx = 0;
    while (performance.now() - start < timeLimitMs) {
      const slice = buildRows(batchSize, `${seed}-${chunkIdx++}`);
      stmts += await execBatch(pool, table, strategy, slice);
      rowsInserted += slice.length;
    }
  }

  const elapsedMs = performance.now() - start;
  return {
    rowsInserted,
    rps: Math.round(rowsInserted / (elapsedMs / 1000)),
    msPerStmt: Number((elapsedMs / Math.max(stmts, 1)).toFixed(3))
  };
}

async function main() {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      'postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse'
  });

  try {
    await pool.query('SELECT 1');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_logs_attributes_gin ON logs_normalized USING GIN (attributes);');
    await setupTwinTable(pool);

    const strategies: Strategy[] = ['row_by_row', 'multi_row_values', 'unnest'];
    const batchSizes = [1, 100, 500, 1000];
    const configs = [true, false].flatMap((ginIndex) =>
      strategies.flatMap((strategy) => batchSizes.map((batchSize) => ({ ginIndex, strategy, batchSize })))
    );

    // Discarded warm-up across all configurations, then truncate before measured rounds
    for (const c of configs) {
      await runConfigRound(pool, c.ginIndex, c.strategy, c.batchSize, `warmup-${c.ginIndex}-${c.strategy}-${c.batchSize}`);
    }
    await pool.query('TRUNCATE TABLE logs_normalized, logs_normalized_nogin;');
    console.error('[Step1] Warm-up complete & tables truncated. Starting 5 shuffled rounds...');

    const store = new Map<string, { totalRows: number; rps: number[]; ms: number[] }>();
    for (const c of configs) store.set(`${c.ginIndex}:${c.strategy}:${c.batchSize}`, { totalRows: 0, rps: [], ms: [] });

    for (let round = 1; round <= 5; round++) {
      for (const c of shuffle(configs)) {
        const res = await runConfigRound(pool, c.ginIndex, c.strategy, c.batchSize, `r${round}-${c.ginIndex}-${c.strategy}-${c.batchSize}`);
        const entry = store.get(`${c.ginIndex}:${c.strategy}:${c.batchSize}`)!;
        entry.totalRows += res.rowsInserted;
        entry.rps.push(res.rps);
        entry.ms.push(res.msPerStmt);
      }
      console.error(`[Step1] Round ${round}/5 complete`);
    }

    const results = configs.map((c) => {
      const entry = store.get(`${c.ginIndex}:${c.strategy}:${c.batchSize}`)!;
      return {
        ginIndex: c.ginIndex,
        strategy: c.strategy,
        batchSize: c.batchSize,
        totalRows: entry.totalRows,
        rowsPerSec: summarize(entry.rps),
        msPerStatement: summarize(entry.ms)
      };
    });

    console.log(JSON.stringify({ interleavedBenchmark: results }, null, 2));
  } finally {
    await pool.query('DROP TABLE IF EXISTS logs_normalized_nogin CASCADE;');
    await pool.query('TRUNCATE TABLE logs_normalized;');
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
