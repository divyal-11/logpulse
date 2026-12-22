import { execSync } from 'node:child_process';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

const INGEST_URL = 'http://127.0.0.1:4000/api/v1/ingest';
const ANOMALY_URL = 'http://127.0.0.1:8000';

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

function makeNormalBatch(batchIdx: number) {
  return [
    `User ${1000 + batchIdx} authenticated from 10.0.1.${10 + (batchIdx % 20)}`,
    `Loaded catalog page ${1 + (batchIdx % 5)} in 14 ms`,
    `Added item ${200 + batchIdx} to cart session ${900 + batchIdx}`,
    `Verified stock inventory for sku ${40 + (batchIdx % 4)}`,
    `Payment authorized amount 38 ms tx ${7000 + batchIdx}`,
    `Order confirmation sent for order ${5000 + batchIdx}`
  ].map((msg) => JSON.stringify({ timestamp: new Date().toISOString(), level: 'INFO', service: 'checkout-api', message: msg }));
}

async function sendLogs(service: string, rawLogs: string[]) {
  const res = await fetch(INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service_name: service, environment: 'production', hostname: 'app-node-01', raw_logs: rawLogs })
  });
  if (res.status !== 202) throw new Error(`Ingest returned ${res.status}: ${await res.text()}`);
}

async function main() {
  runCompose('rm -f -s parser-worker archiver anomaly-detector', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  await resetClusterState(redis, pool);
  await pool.query('TRUNCATE TABLE incident_reports;');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  runCompose('up -d --scale parser-worker=1 parser-worker', {}, true);
  runCompose('up -d anomaly-detector', {
    ANOMALY_MODEL_PATH: './data/phase4_live_iforest.joblib',
    ANOMALY_POLL_INTERVAL_SECONDS: '1',
    ANOMALY_WINDOW_SECONDS: '10',
    ANOMALY_MIN_WINDOW_LOGS: '5',
    ANOMALY_MIN_TRAIN_WINDOWS: '8',
    ANOMALY_CONTAMINATION: '0.02'
  }, true);

  try {
    await waitUntil(async () => (await fetch(`${ANOMALY_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);

    // 1. Send 180 normal baseline logs (30 batches x 6 templates, zero anomalies)
    for (let i = 0; i < 30; i++) await sendLogs('checkout-api', makeNormalBatch(i));
    await waitUntil(async () => {
      const c = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      return c === 180 && (await getPendingTotal(redis)) === 0;
    }, 20_000, 100);

    // 2. Train IsolationForest on the clean baseline in logs_normalized
    const trainRes = await fetch(`${ANOMALY_URL}/train`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lookback_minutes: 10, window_sec: 10, contamination: 0.02 })
    });
    if (!trainRes.ok) throw new Error(`/train failed: ${trainRes.status} ${await trainRes.text()}`);
    const trainSummary = await trainRes.json();
    const healthAfterTrain = await (await fetch(`${ANOMALY_URL}/health`)).json();
    if (!healthAfterTrain.model_loaded) throw new Error('Expected model_loaded=true after /train');

    // 3. Direct /score sanity check: normal vs silent zero-ERROR anomaly
    const normalScore = await (await fetch(`${ANOMALY_URL}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'live-normal-check',
        logs: [
          { message: 'User 9001 authenticated from 10.0.1.12', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Loaded catalog page 2 in 11 ms', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Added item 991 to cart session 4001', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Verified stock inventory for sku 41', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Payment authorized amount 31 ms tx 8123', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Order confirmation sent for order 9100', level: 'INFO', hostname: 'app-node-01' }
        ]
      })
    })).json();

    // Also test a pure out-of-order anomaly using only KNOWN templates (zero unseen templates, zero ERRORs)
    const orderSwapScore = await (await fetch(`${ANOMALY_URL}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'live-order-swap-check',
        logs: [
          { message: 'Order confirmation sent for order 9101', level: 'INFO', hostname: 'app-node-01' },
          { message: 'User 9002 authenticated from 10.0.1.12', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Order confirmation sent for order 9102', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Added item 992 to cart session 4002', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Payment authorized amount 31 ms tx 8124', level: 'INFO', hostname: 'app-node-01' },
          { message: 'Loaded catalog page 2 in 11 ms', level: 'INFO', hostname: 'app-node-01' }
        ]
      })
    })).json();
    if (!orderSwapScore.is_anomaly) {
      throw new Error(`Expected known-template out-of-order sequence to trigger anomaly, got: ${JSON.stringify(orderSwapScore)}`);
    }

    // 4. Stream another clean batch (30 logs) through the live loop & confirm 0 false-positive incidents
    for (let i = 30; i < 35; i++) await sendLogs('checkout-api', makeNormalBatch(i));
    await waitUntil(async () => Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c) === 210, 15_000, 100);
    await new Promise((r) => setTimeout(r, 3500));
    const falsePositivesAfterNormal = Number((await pool.query('SELECT COUNT(*)::int AS c FROM incident_reports')).rows[0].c);
    if (falsePositivesAfterNormal !== 0) {
      throw new Error(`Expected 0 false positives on clean traffic, got ${falsePositivesAfterNormal}`);
    }

    // 5. Inject a silent zero-ERROR sequence/flood anomaly (80 unseen INFO logs) into live pipeline
    const anomalyStart = performance.now();
    const silentAnomalyLogs = Array.from({ length: 80 }, (_, idx) =>
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'INFO',
        service: 'checkout-api',
        message: `Unexpected shadow token exfiltration probe slice ${idx} target /etc/shadow`
      })
    );
    await sendLogs('checkout-api', silentAnomalyLogs);

    await waitUntil(async () => {
      const rowCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const incCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM incident_reports')).rows[0].c);
      return rowCount === 290 && incCount >= 1;
    }, 20_000, 100);
    const detectionLatencyMs = Math.round(performance.now() - anomalyStart);

    const incidents = (await pool.query('SELECT id::text, title, severity, status, anomaly_score, root_cause_summary, array_length(cited_log_ids, 1) AS cited_count FROM incident_reports')).rows;
    const templatedLogs = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized WHERE event_template IS NOT NULL')).rows[0].c);

    console.log(JSON.stringify({
      phase4AnomalyE2E: {
        trainSummary,
        healthAfterTrain,
        directScoreCheck: {
          normalIsAnomaly: normalScore.is_anomaly,
          normalScore: normalScore.anomaly_score,
          knownTemplateOrderSwapIsAnomaly: orderSwapScore.is_anomaly,
          knownTemplateOrderSwapScore: orderSwapScore.anomaly_score,
          knownTemplateOrderSwapBigramNovelty: orderSwapScore.features.seq_bigram_novelty
        },
        falsePositivesOnCleanTraffic: falsePositivesAfterNormal,
        silentAnomalyDetectionLatencyMs: detectionLatencyMs,
        incidentsCreated: incidents,
        logsWithBackfilledTemplate: templatedLogs
      }
    }, null, 2));
  } finally {
    runCompose('rm -f -s parser-worker anomaly-detector', {}, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
