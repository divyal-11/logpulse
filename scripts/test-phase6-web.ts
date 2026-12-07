import { execSync } from 'node:child_process';

const WEB_URL = 'http://127.0.0.1:3000';

async function main() {
  // Ensure fresh demo dataset + open AWAITING_APPROVAL incident
  execSync('pnpm demo:seed', { stdio: 'inherit' });

  const pageRes = await fetch(WEB_URL);
  const html = await pageRes.text();
  if (!pageRes.ok || !html.includes('LogPulse')) {
    throw new Error(`Unexpected / response ${pageRes.status}`);
  }

  const ov = await (await fetch(`${WEB_URL}/api/overview`)).json();
  if (!ov.stats || ov.stats.totalLogs < 260 || ov.services.length < 5) {
    throw new Error(`Invalid /api/overview payload: ${JSON.stringify(ov)}`);
  }

  const hdfsRes = await (await fetch(`${WEB_URL}/api/logs?format=HDFS&limit=50`)).json();
  if (!Array.isArray(hdfsRes.logs) || hdfsRes.logs.length < 1) {
    throw new Error(`Expected HDFS log rows from /api/logs?format=HDFS: ${JSON.stringify(hdfsRes)}`);
  }

  const incList = await (await fetch(`${WEB_URL}/api/incidents?status=AWAITING_APPROVAL`)).json();
  if (!Array.isArray(incList.incidents) || incList.incidents.length < 1) {
    throw new Error(`Expected AWAITING_APPROVAL incident from /api/incidents: ${JSON.stringify(incList)}`);
  }
  const inc = incList.incidents[0];

  // Verify cited-log filtering endpoint used by "Filter Cited Logs in Stream"
  const citedRes = await (await fetch(`${WEB_URL}/api/logs?ids=${encodeURIComponent(inc.cited_log_ids.join(','))}`)).json();
  if (!Array.isArray(citedRes.logs) || citedRes.logs.length !== inc.cited_log_ids.length) {
    throw new Error(`Cited log filter mismatch: expected ${inc.cited_log_ids.length}, got ${citedRes.logs?.length}`);
  }

  // Verify HITL review proxy endpoint POST /api/incidents/[id]/review
  const reviewRes = await fetch(`${WEB_URL}/api/incidents/${encodeURIComponent(inc.id)}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'APPROVE',
      analyst: 'web-qa',
      notes: 'Verified from Phase 6 integration check'
    })
  });
  const approved = await reviewRes.json();
  if (!reviewRes.ok || approved.status !== 'APPROVED' || approved.approved_by !== 'web-qa') {
    throw new Error(`Review proxy failed: ${JSON.stringify(approved)}`);
  }

  console.log(JSON.stringify({
    phase6WebVerification: {
      ssrStatus: pageRes.status,
      servicesUp: ov.services.filter((s: { healthy: boolean }) => s.healthy).length,
      totalServices: ov.services.length,
      totalLogs: ov.stats.totalLogs,
      timelineBuckets: ov.timeline.length,
      hdfsFilteredCount: hdfsRes.logs.length,
      citedFilteredCount: citedRes.logs.length,
      reviewedIncidentId: approved.id,
      finalIncidentStatus: approved.status,
      approvedBy: approved.approved_by
    }
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
