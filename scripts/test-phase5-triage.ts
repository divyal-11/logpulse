import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

const { Pool } = pg;
const INGEST_URL = 'http://127.0.0.1:4000/api/v1/ingest';
const ANOMALY_URL = 'http://127.0.0.1:8000';
const TRIAGE_URL = 'http://127.0.0.1:8001';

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

async function verifyReadonlyRoleSandbox() {
  const roPool = new Pool({
    connectionString: process.env.DATABASE_RO_URL || 'postgresql://logpulse_agent_readonly:agent_readonly_pass@localhost:5432/logpulse'
  });
  try {
    const okRes = await roPool.query('SELECT COUNT(*)::int AS c FROM logs_normalized');
    if (typeof okRes.rows[0].c !== 'number') throw new Error('Read-only SELECT failed');

    let deleteBlockedCode = '';
    try {
      await roPool.query('DELETE FROM logs_normalized');
    } catch (err: unknown) {
      deleteBlockedCode = (err as { code?: string }).code ?? 'ERR';
    }
    if (deleteBlockedCode !== '42501') {
      throw new Error(`Expected SQLSTATE 42501 permission denied on DELETE, got "${deleteBlockedCode}"`);
    }

    let insertBlockedCode = '';
    try {
      await roPool.query("INSERT INTO incident_reports (title, severity, anomaly_score) VALUES ('x', 'HIGH', 0.9)");
    } catch (err: unknown) {
      insertBlockedCode = (err as { code?: string }).code ?? 'ERR';
    }
    if (insertBlockedCode !== '42501') {
      throw new Error(`Expected SQLSTATE 42501 permission denied on INSERT, got "${insertBlockedCode}"`);
    }

    return { selectAllowed: true, deleteBlockedSqlState: deleteBlockedCode, insertBlockedSqlState: insertBlockedCode };
  } finally {
    await roPool.end();
  }
}

async function main() {
  runCompose('rm -f -s parser-worker archiver anomaly-detector triage-agent', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  await resetClusterState(redis, pool);
  await pool.query('TRUNCATE TABLE incident_reports;');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');

  const sandboxAudit = await verifyReadonlyRoleSandbox();

  const anomalyModelPath = path.join(os.tmpdir(), 'phase5_iforest.joblib');
  runCompose('up -d --scale parser-worker=1 parser-worker', {}, true);
  runCompose('up -d anomaly-detector', {
    ANOMALY_MODEL_PATH: anomalyModelPath,
    ANOMALY_POLL_INTERVAL_SECONDS: '1',
    ANOMALY_MIN_TRAIN_WINDOWS: '8',
    ANOMALY_CONTAMINATION: '0.02'
  }, true);
  runCompose('up -d triage-agent', {
    TRIAGE_POLL_INTERVAL_SECONDS: '1',
    TRIAGE_ENABLE_LOOP: 'true'
  }, true);

  try {
    await waitUntil(async () => (await fetch(`${ANOMALY_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);
    await waitUntil(async () => (await fetch(`${TRIAGE_URL}/health`).then((r) => r.ok).catch(() => false)), 30_000, 300);

    const triageHealth = await (await fetch(`${TRIAGE_URL}/health`)).json();
    if (!triageHealth.graph_ready || triageHealth.readonly_db !== 'connected') {
      throw new Error(`Triage health invalid: ${JSON.stringify(triageHealth)}`);
    }

    // 1. Ingest clean baseline -> train anomaly detector
    for (let i = 0; i < 30; i++) await sendLogs('checkout-api', makeNormalBatch(i));
    await waitUntil(async () => {
      const c = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      return c === 180 && (await getPendingTotal(redis)) === 0;
    }, 20_000, 100);

    const trainRes = await fetch(`${ANOMALY_URL}/train`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lookback_minutes: 10, window_sec: 10, contamination: 0.02 })
    });
    if (!trainRes.ok) throw new Error(`/train failed: ${trainRes.status}`);

    // 2. Inject silent INFO /etc/shadow credential-probe flood -> end-to-end auto-triage to AWAITING_APPROVAL
    const pipelineStart = performance.now();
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
    }, 25_000, 150);
    const timeToAwaitingApprovalMs = Math.round(performance.now() - pipelineStart);

    const stagedList = await (await fetch(`${TRIAGE_URL}/incidents?status=AWAITING_APPROVAL`)).json();
    const incident = stagedList.incidents[0];

    // 3. Human-in-the-Loop approval via POST /incidents/:id/review
    const reviewRes = await fetch(`${TRIAGE_URL}/incidents/${incident.id}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        decision: 'APPROVE',
        analyst: 'divya-soc',
        notes: 'Isolated checkout pod and rotated signing keys'
      })
    });
    if (!reviewRes.ok) throw new Error(`/review failed: ${reviewRes.status} ${await reviewRes.text()}`);
    const approvedIncident = await reviewRes.json();

    if (approvedIncident.status !== 'APPROVED' || approvedIncident.approved_by !== 'divya-soc') {
      throw new Error(`Unexpected approved incident state: ${JSON.stringify(approvedIncident)}`);
    }

    console.log(JSON.stringify({
      phase5TriageE2E: {
        sandboxAudit,
        triageHealth,
        timeToAwaitingApprovalMs,
        stagedIncident: {
          id: incident.id,
          status: incident.status,
          severity: incident.severity,
          anomaly_score: incident.anomaly_score,
          mitre_attack_technique: incident.mitre_attack_technique,
          mitigationCount: incident.mitigation_steps.length,
          citedLogCount: incident.cited_log_ids.length
        },
        approvedIncident: {
          id: approvedIncident.id,
          status: approvedIncident.status,
          approved_by: approvedIncident.approved_by,
          approved_at: approvedIncident.approved_at,
          root_cause_summary: approvedIncident.root_cause_summary
        }
      }
    }, null, 2));
  } finally {
    runCompose('rm -f -s parser-worker anomaly-detector triage-agent', {}, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
