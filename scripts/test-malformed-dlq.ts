import { createTestClients, getPendingTotal, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);

  const api = startService('apps/ingest-api', { INGEST_API_PORT: '4012', INGEST_RATE_LIMIT_PER_MINUTE: '10000' });
  const worker = startService('services/parser-workers', { JANITOR_INTERVAL_MS: '2000', JANITOR_MIN_IDLE_MS: '3000' });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4012/health').then((r) => r.ok).catch(() => false)));
    await waitUntil(async () => worker.logs.join('').includes('listening on stream:logs:raw'), 10_000, 100);

    const payload = {
      service_name: 'dlq-test',
      raw_logs: [
        JSON.stringify({ level: 'INFO', message: 'valid-json' }),
        '<34>1 2026-12-07T01:00:00.000Z node-1 sshd 100 - - valid-syslog',
        '192.168.1.10 - - [07/Dec/2026:01:00:00 +0000] "GET /health HTTP/1.1" 200 12 "-" "curl"',
        '??? @@ garbage binary payload malformed-1',
        'not_matching_any_log_format_at_all_malformed-2'
      ]
    };

    const res = await fetch('http://127.0.0.1:4012/api/v1/ingest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (res.status !== 202) throw new Error(`Expected 202, got ${res.status}`);

    await waitUntil(async () => {
      const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const dlqLen = await redis.xlen('stream:logs:dead-letter');
      const pending = await getPendingTotal(redis);
      return dbCount === 3 && dlqLen === 2 && pending === 0;
    }, 15_000, 100);

    const dlqEntries = (await redis.xrange('stream:logs:dead-letter', '-', '+')) as [string, string[]][];
    const parsedDlq = dlqEntries.map(([, fields]) => {
      const obj: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
      return { raw: obj.raw, reason: obj.reason, delivery_attempts: obj.delivery_attempts };
    });
    const dbCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    const pending = await getPendingTotal(redis);

    console.log(JSON.stringify({ test: '2_malformed_dlq', dbCount, pending, dlqCount: parsedDlq.length, dlqEntries: parsedDlq }, null, 2));
  } finally {
    killHard(worker.proc);
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
