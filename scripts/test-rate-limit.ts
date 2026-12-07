import { createTestClients, killHard, resetClusterState, startService, waitUntil } from './lib/harness.js';

async function main() {
  const { redis, pool } = createTestClients();
  await resetClusterState(redis, pool);

  // Use default rate limit: 5,000 logs/min per single client token/IP
  const api = startService('apps/ingest-api', {
    INGEST_API_PORT: '4016',
    INGEST_RATE_LIMIT_PER_MINUTE: '5000'
  });

  try {
    await waitUntil(async () => (await fetch('http://127.0.0.1:4016/health').then((r) => r.ok).catch(() => false)));

    const batchSize = 500;
    const totalRequests = 13; // 6,500 logs total on ONE IP token
    const batch = Array.from({ length: batchSize }, (_, i) => JSON.stringify({ level: 'INFO', message: `rl-${i}` }));

    let accepted202 = 0;
    let acceptedLogs = 0;
    let rejected429 = 0;
    let first429Body: unknown = null;

    for (let i = 0; i < totalRequests; i++) {
      const res = await fetch('http://127.0.0.1:4016/api/v1/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
        body: JSON.stringify({ service_name: 'rate-limit-test', raw_logs: batch })
      });
      if (res.status === 202) {
        accepted202++;
        acceptedLogs += batchSize;
      } else if (res.status === 429) {
        rejected429++;
        if (!first429Body) first429Body = await res.json();
      } else {
        throw new Error(`Unexpected status ${res.status}`);
      }
    }

    console.log(JSON.stringify({
      test: 'rate_limit_429',
      rateLimitPerMinute: 5000,
      sentLogsOnSingleToken: totalRequests * batchSize,
      accepted202Requests: accepted202,
      acceptedLogs,
      rejected429Requests: rejected429,
      first429Body
    }, null, 2));
  } finally {
    killHard(api.proc);
    await redis.quit();
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
