import { execSync } from 'node:child_process';
import { createTestClients, resetClusterState, waitUntil } from './lib/harness.js';

const INGEST_URL = 'http://127.0.0.1:4000/api/v1/ingest';
const ANOMALY_URL = 'http://127.0.0.1:8000';
const TRIAGE_URL = 'http://127.0.0.1:8001';
const WEB_URL = 'http://127.0.0.1:3000';

function makeNormalBatch(batchIdx: number) {
  const now = new Date().toISOString();
  return [
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `User ${1000 + batchIdx} authenticated from 10.0.1.${10 + (batchIdx % 20)}` }),
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `Loaded catalog page ${1 + (batchIdx % 5)} in 14 ms` }),
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `Added item ${200 + batchIdx} to cart session ${900 + batchIdx}` }),
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `Verified stock inventory for sku ${40 + (batchIdx % 4)}` }),
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `Payment authorized amount 38 ms tx ${7000 + batchIdx}` }),
    JSON.stringify({ timestamp: now, level: 'INFO', service: 'checkout-api', message: `Order confirmation sent for order ${5000 + batchIdx}` })
  ];
}

async function sendLogs(service: string, rawLogs: string[], host = 'app-node-01') {
  const res = await fetch(INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service_name: service, environment: 'production', hostname: host, raw_logs: rawLogs })
  });
  if (res.status !== 202) throw new Error(`Ingest failed ${res.status}: ${await res.text()}`);
}

async function main() {
  execSync('docker compose up -d --scale parser-worker=1 --scale archiver=1', { stdio: 'inherit' });
  const { redis, pool } = createTestClients();

  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await waitUntil(async () => (await fetch(`${ANOMALY_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);
  await waitUntil(async () => (await fetch(`${TRIAGE_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);
  await waitUntil(async () => (await fetch(WEB_URL).then((r) => r.ok).catch(() => false)), 30_000, 300);

  await resetClusterState(redis, pool);
  await pool.query('TRUNCATE TABLE incident_reports;');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM').catch(() => {});
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:archiver', '0', 'MKSTREAM').catch(() => {});

  // 1. Clean baseline logs for Drain3 + IsolationForest training
  for (let i = 0; i < 30; i++) await sendLogs('checkout-api', makeNormalBatch(i));
  await waitUntil(async () => Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c) === 180, 20_000, 100);

  const trainRes = await fetch(`${ANOMALY_URL}/train`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lookback_minutes: 10, window_sec: 10, contamination: 0.02 })
  });
  if (!trainRes.ok) throw new Error(`/train failed: ${trainRes.status}`);

  // 2. Mixed multi-format sample logs so the UI displays JSON, SYSLOG, NGINX, and HDFS badges
  const now = new Date().toISOString();
  await sendLogs('edge-proxy', [
    `<34>1 ${now} edge-node-01 sshd 2412 - - Accepted publickey for deploy from 10.0.2.8 port 51200 ssh2`,
    `192.168.1.50 - - [12/Nov/2026:01:20:05 +0000] "GET /api/v1/health HTTP/1.1" 200 64 "-" "Go-http-client/1.1"`,
    `081109 203518 143 INFO dfs.DataNode$DataXceiver: Receiving block blk_-160899983557502474 src: /10.250.19.102:54106 dest: /10.250.19.102:50010`
  ], 'edge-node-01');

  // 3. Inject silent /etc/shadow credential-probe burst -> auto-triaged to AWAITING_APPROVAL
  const probeLogs = Array.from({ length: 80 }, (_, idx) =>
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'INFO',
      service: 'checkout-api',
      message: `Unexpected shadow token exfiltration probe slice ${idx} target /etc/shadow`
    })
  );
  await sendLogs('checkout-api', probeLogs);

  await waitUntil(async () => {
    const res = await fetch(`${TRIAGE_URL}/incidents?status=AWAITING_APPROVAL`);
    const body = await res.json();
    return Array.isArray(body.incidents) && body.incidents.length >= 1;
  }, 25_000, 200);

  const ov = await (await fetch(`${WEB_URL}/api/overview`)).json();
  console.log(JSON.stringify({ demoReady: true, webUrl: WEB_URL, totalLogs: ov.stats.totalLogs, openIncidents: ov.stats.openIncidents }, null, 2));

  await redis.quit();
  await pool.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
