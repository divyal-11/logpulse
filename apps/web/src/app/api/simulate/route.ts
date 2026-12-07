import { NextRequest, NextResponse } from 'next/server';
import { BACKEND_URLS } from '@/lib/backend';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const { mode = 'normal' } = (await req.json().catch(() => ({}))) as { mode?: 'normal' | 'anomaly' };
  const nowIso = new Date().toISOString();

  const raw_logs =
    mode === 'anomaly'
      ? Array.from({ length: 60 }, (_, idx) =>
          JSON.stringify({
            timestamp: nowIso,
            level: 'INFO',
            service: 'checkout-api',
            message: `Unexpected shadow token exfiltration probe slice ${idx} target /etc/shadow`
          })
        )
      : [
          JSON.stringify({ timestamp: nowIso, level: 'INFO', service: 'checkout-api', message: `User 1024 authenticated from 10.0.1.14` }),
          JSON.stringify({ timestamp: nowIso, level: 'INFO', service: 'checkout-api', message: `Loaded catalog page 2 in 11 ms` }),
          `<34>1 ${nowIso} worker-node-01 sshd 2412 - - Accepted publickey for deploy from 10.0.2.8 port 51200 ssh2`,
          `192.168.1.50 - - [12/Nov/2026:01:20:05 +0000] "GET /api/v1/health HTTP/1.1" 200 64 "-" "Go-http-client/1.1"`,
          `081109 203518 143 INFO dfs.DataNode$DataXceiver: Receiving block blk_-160899983557502474 src: /10.250.19.102:54106 dest: /10.250.19.102:50010`,
          JSON.stringify({ timestamp: nowIso, level: 'WARN', service: 'checkout-api', message: `Slow payment gateway ack 840 ms` })
        ];

  try {
    const res = await fetch(`${BACKEND_URLS.ingestApi}/api/v1/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service_name: mode === 'anomaly' ? 'checkout-api' : 'gateway-edge',
        environment: 'production',
        hostname: 'ui-simulator-01',
        raw_logs
      }),
      cache: 'no-store'
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json({ sent: raw_logs.length, mode, upstreamStatus: res.status, data }, { status: res.ok ? 202 : res.status });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 502 });
  }
}
