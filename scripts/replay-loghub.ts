import { readFileSync } from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

const INGEST_URL = 'http://127.0.0.1:4000/api/v1/ingest';
const ANOMALY_URL = 'http://127.0.0.1:8000';
const TRIAGE_URL = 'http://127.0.0.1:8001';

async function postBatches(service: string, lines: string[], batchSize = 250) {
  for (let i = 0; i < lines.length; i += batchSize) {
    const chunk = lines.slice(i, i + batchSize);
    const res = await fetch(INGEST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': `10.99.0.${(Math.floor(i / batchSize) % 200) + 1}`
      },
      body: JSON.stringify({ service_name: service, environment: 'production', hostname: 'loghub-replay', raw_logs: chunk })
    });
    if (res.status !== 202) throw new Error(`Ingest failed for ${service}: ${res.status} ${await res.text()}`);
  }
}

async function main() {
  const dataDir = path.resolve('data/loghub');
  const hdfs = readFileSync(path.join(dataDir, 'HDFS_2k.log'), 'utf8').split(/\r?\n/).filter(Boolean);
  const ssh = readFileSync(path.join(dataDir, 'OpenSSH_2k.log'), 'utf8').split(/\r?\n/).filter(Boolean);
  const bgl = readFileSync(path.join(dataDir, 'BGL_2k.log'), 'utf8').split(/\r?\n/).filter(Boolean);

  // Separate clean BGL ("- ...") for training vs real anomalous BGL ("APPREAD ..." etc.)
  const bglNormal = bgl.filter((l) => l.startsWith('- '));
  const bglAnom = bgl.filter((l) => !l.startsWith('- '));

  execSync('docker compose up -d --scale parser-worker=2 --scale archiver=1', {
    env: { ...process.env, INGEST_RATE_LIMIT_PER_MINUTE: '100000' },
    stdio: 'inherit'
  });
  const { redis, pool } = createTestClients();

  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await waitUntil(async () => (await fetch(`${ANOMALY_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);
  await waitUntil(async () => (await fetch(`${TRIAGE_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);

  await resetClusterState(redis, pool);
  await pool.query('TRUNCATE TABLE incident_reports;');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM').catch(() => {});

  // 1. Replay normal HDFS + normal BGL baseline (first 500 lines each for crisp training)
  const trainHdfs = hdfs.slice(0, 500);
  const trainBgl = bglNormal.slice(0, 500);
  await postBatches('loghub-hdfs', trainHdfs);
  await postBatches('loghub-bgl', trainBgl);

  await waitUntil(async () => {
    const c = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    return c === trainHdfs.length + trainBgl.length && (await getPendingTotal(redis)) === 0;
  }, 30_000, 100);

  // Train anomaly detector directly on ingested real LogHub normal logs
  const trainRes = await fetch(`${ANOMALY_URL}/train`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lookback_minutes: 10, window_sec: 10, contamination: 0.02 })
  });
  if (!trainRes.ok) throw new Error(`/train failed: ${trainRes.status} ${await trainRes.text()}`);
  const trainSummary = await trainRes.json();

  // 2. Stream remaining real LogHub logs including labeled BGL anomalies + real OpenSSH brute-force logs
  const remHdfs = hdfs.slice(500);
  const remBglNormal = bglNormal.slice(500);
  await postBatches('loghub-hdfs', remHdfs);
  await postBatches('loghub-bgl', remBglNormal);
  await postBatches('loghub-bgl', bglAnom);
  await postBatches('loghub-openssh', ssh);

  const expectedTotal = hdfs.length + bgl.length + ssh.length;
  await waitUntil(async () => {
    const c = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    return c === expectedTotal && (await getPendingTotal(redis)) === 0;
  }, 45_000, 200);

  // Wait up to 12s for anomaly-detector + triage-agent to process & stage incidents
  await waitUntil(async () => {
    const c = Number((await pool.query("SELECT COUNT(*)::int AS c FROM incident_reports WHERE status IN ('AWAITING_APPROVAL', 'TRIAGING')")).rows[0].c);
    return c >= 1;
  }, 15_000, 300).catch(() => {});

  const dlqLen = await redis.xlen('stream:logs:dead-letter');
  const byFmt = (await pool.query('SELECT format, COUNT(*)::int AS c FROM logs_normalized GROUP BY format ORDER BY c DESC')).rows;
  const incidents = (await pool.query('SELECT id::text, title, severity, status, anomaly_score, mitre_attack_technique FROM incident_reports ORDER BY detected_at DESC')).rows;

  console.log(JSON.stringify({
    loghubLivePipeline: {
      totalIngestedAndStored: expectedTotal,
      deadLetterCount: dlqLen,
      breakdownByFormat: byFmt,
      trainSummary,
      incidentsAutoFlagged: incidents
    }
  }, null, 2));

  await redis.quit();
  await pool.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
