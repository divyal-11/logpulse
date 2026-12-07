import { NextResponse } from 'next/server';
import { readOnlyPool } from '@logpulse/database';
import { BACKEND_URLS, fetchWithTimeout, getRedisGroupStats } from '@/lib/backend';

export const dynamic = 'force-dynamic';

export async function GET() {
  const [ingestRes, anomalyRes, triageRes, redisStats, dbSummary, timelineRes] = await Promise.all([
    fetchWithTimeout<{ status: string }>(`${BACKEND_URLS.ingestApi}/health`),
    fetchWithTimeout<{ status: string; model_loaded?: boolean; windows_trained?: number }>(
      `${BACKEND_URLS.anomalyDetector}/health`
    ),
    fetchWithTimeout<{ status: string; graph_ready?: boolean }>(
      `${BACKEND_URLS.triageAgent}/health`
    ),
    getRedisGroupStats(),
    readOnlyPool
      .query(`
        SELECT
          (SELECT COUNT(*)::int FROM logs_normalized) AS total_logs,
          (SELECT COUNT(*)::int FROM logs_normalized WHERE level IN ('ERROR', 'FATAL')) AS error_count,
          (SELECT COUNT(*)::int FROM logs_normalized WHERE event_template IS NOT NULL) AS templated_count,
          (SELECT COUNT(*)::int FROM incident_reports WHERE status IN ('TRIAGING', 'AWAITING_APPROVAL')) AS open_incidents,
          (SELECT COALESCE(ARRAY(SELECT DISTINCT service_name FROM logs_normalized ORDER BY service_name LIMIT 30), ARRAY[]::varchar[])) AS services_list
      `)
      .then((r) => ({ ok: true, row: r.rows[0] }))
      .catch(() => ({ ok: false, row: null })),
    readOnlyPool
      .query(`
        WITH buckets AS (
          SELECT
            to_char(date_trunc('minute', ingested_at), 'HH24:MI') AS bucket,
            date_trunc('minute', ingested_at) AS ts_bucket,
            COUNT(*) FILTER (WHERE level NOT IN ('WARN', 'ERROR', 'FATAL'))::int AS normal_logs,
            COUNT(*) FILTER (WHERE level = 'WARN')::int AS warn_logs,
            COUNT(*) FILTER (WHERE level IN ('ERROR', 'FATAL'))::int AS error_logs
          FROM logs_normalized
          WHERE ingested_at >= NOW() - INTERVAL '45 minutes'
          GROUP BY 1, 2
          ORDER BY 2 ASC
        ),
        inc AS (
          SELECT
            date_trunc('minute', detected_at) AS ts_bucket,
            MAX(anomaly_score)::float AS max_score
          FROM incident_reports
          WHERE detected_at >= NOW() - INTERVAL '45 minutes'
          GROUP BY 1
        )
        SELECT
          b.bucket,
          b.normal_logs AS "normalLogs",
          b.warn_logs AS "warnLogs",
          b.error_logs AS "errorLogs",
          COALESCE(i.max_score, 0)::float AS "maxAnomalyScore"
        FROM buckets b
        LEFT JOIN inc i ON i.ts_bucket = b.ts_bucket
        ORDER BY b.ts_bucket ASC
      `)
      .then((r) => r.rows)
      .catch(() => [])
  ]);

  const row = dbSummary.row ?? {
    total_logs: 0,
    error_count: 0,
    templated_count: 0,
    open_incidents: 0,
    services_list: []
  };

  return NextResponse.json({
    services: [
      {
        name: 'ingest-api',
        healthy: ingestRes.ok,
        detail: ingestRes.ok ? 'HTTP 202 ready' : 'Unreachable'
      },
      {
        name: 'redis-streams',
        healthy: redisStats.healthy,
        detail: redisStats.healthy ? `lag ${Math.max(redisStats.parsersLag, redisStats.archiverLag)}` : 'Disconnected'
      },
      {
        name: 'postgres-hot',
        healthy: dbSummary.ok,
        detail: dbSummary.ok ? `${Number(row.total_logs).toLocaleString()} rows` : 'Read error'
      },
      {
        name: 'anomaly-detector',
        healthy: anomalyRes.ok,
        detail: anomalyRes.ok
          ? anomalyRes.data?.model_loaded
            ? `Model ready (${anomalyRes.data.windows_trained ?? 0}w)`
            : 'Model uninitialized'
          : 'Offline'
      },
      {
        name: 'triage-agent',
        healthy: triageRes.ok,
        detail: triageRes.ok ? (triageRes.data?.graph_ready ? 'LangGraph HITL ready' : 'Initializing') : 'Offline'
      }
    ],
    redisBacklog: {
      parsersLag: redisStats.parsersLag,
      parsersPending: redisStats.parsersPending,
      archiverLag: redisStats.archiverLag,
      archiverPending: redisStats.archiverPending
    },
    stats: {
      totalLogs: Number(row.total_logs),
      errorCount: Number(row.error_count),
      templatedCount: Number(row.templated_count),
      openIncidents: Number(row.open_incidents),
      servicesList: row.services_list ?? []
    },
    timeline: timelineRes
  });
}
