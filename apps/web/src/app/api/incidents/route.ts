import { NextRequest, NextResponse } from 'next/server';
import { readOnlyPool } from '@logpulse/database';
import { BACKEND_URLS, fetchWithTimeout } from '@/lib/backend';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const status = searchParams.get('status')?.trim() || '';
  const query = status ? `?status=${encodeURIComponent(status)}` : '';

  const upstream = await fetchWithTimeout<{ incidents: unknown[] }>(
    `${BACKEND_URLS.triageAgent}/incidents${query}`,
    undefined,
    2000
  );
  if (upstream.ok && upstream.data) {
    return NextResponse.json(upstream.data);
  }

  try {
    const res = status
      ? await readOnlyPool.query(
          `SELECT id::text, title, severity, status, detected_at, anomaly_score, root_cause_summary, mitre_attack_technique, mitigation_steps, cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at FROM incident_reports WHERE status = $1 ORDER BY detected_at DESC LIMIT 50`,
          [status]
        )
      : await readOnlyPool.query(
          `SELECT id::text, title, severity, status, detected_at, anomaly_score, root_cause_summary, mitre_attack_technique, mitigation_steps, cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at FROM incident_reports ORDER BY detected_at DESC LIMIT 50`
        );
    return NextResponse.json({ incidents: res.rows });
  } catch {
    return NextResponse.json({ incidents: [] });
  }
}
