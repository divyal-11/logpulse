import { execSync } from 'node:child_process';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { gunzipSync } from 'node:zlib';
import { createTestClients, getPendingTotal, resetClusterState, waitUntil } from './lib/harness.js';

const BUCKET = 'logpulse-cold-archive';
const s3 = new S3Client({
  endpoint: 'http://127.0.0.1:9000',
  region: 'us-east-1',
  credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  forcePathStyle: true
});

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  const env = { ...process.env, ...extraEnv };
  delete env.PATH;
  return execSync(`docker compose ${args}`, {
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

async function clearBucket() {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET }));
  const objs = (listed.Contents ?? []).map((o) => ({ Key: o.Key! }));
  if (objs.length > 0) {
    await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: objs } }));
  }
}

async function countArchivedUniqueIds(): Promise<number> {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET }));
  const ids = new Set<string>();
  for (const obj of listed.Contents ?? []) {
    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: obj.Key! }));
    const bytes = await res.Body!.transformToByteArray();
    const lines = gunzipSync(Buffer.from(bytes)).toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      ids.add((JSON.parse(line) as { id: string }).id);
    }
  }
  return ids.size;
}

async function main() {
  const { redis, pool } = createTestClients();
  runCompose('rm -f -s parser-worker archiver anomaly-detector triage-agent', {}, true);
  runCompose('up -d postgres redis minio ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);
  await clearBucket();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:archiver', '0', 'MKSTREAM');

  // 1. Ingest 500 logs with no consumers running, then wait >1s for AOF appendfsync=everysec
  const res = await fetch('http://127.0.0.1:4000/api/v1/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_name: 'aof-recovery-check',
      environment: 'production',
      hostname: 'redis-test-01',
      raw_logs: Array.from({ length: 500 }, (_, i) => JSON.stringify({ seq: i, level: 'INFO', message: `aof durability check ${i}` }))
    })
  });
  if (res.status !== 202) throw new Error(`Expected 202 ingest, got ${res.status}`);

  await new Promise((r) => setTimeout(r, 1500));
  const xlenBeforeKill = await redis.xlen('stream:logs:raw');
  if (xlenBeforeKill !== 500) throw new Error(`Expected 500 before kill, got ${xlenBeforeKill}`);

  // 2. Hard-kill Redis with SIGKILL and restart from appendonly.aof
  execSync('docker kill -s KILL logpulse-redis', { stdio: 'ignore' });
  execSync('docker start logpulse-redis', { stdio: 'ignore' });

  await waitUntil(async () => {
    try {
      return (await redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }, 30_000, 200);

  const xlenAfterRestart = await redis.xlen('stream:logs:raw');
  if (xlenAfterRestart !== 500) {
    throw new Error(`Expected AOF to recover 500 stream entries after SIGKILL, got ${xlenAfterRestart}`);
  }

  // 3. Spin up parser-worker + archiver and verify all 500 survive into Postgres and MinIO
  runCompose('up -d --scale parser-worker=1 parser-worker', {}, true);
  runCompose('up -d --scale archiver=1 archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '60000',
    ARCHIVER_FLUSH_INTERVAL_MS: '1000',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100'
  }, true);

  try {
    await waitUntil(async () => {
      const pgCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
      const pending = await getPendingTotal(redis);
      const archived = await countArchivedUniqueIds();
      return pgCount === 500 && pending === 0 && archived === 500;
    }, 30_000, 200);

    const pgCount = Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c);
    const archivedUnique = await countArchivedUniqueIds();
    console.log(JSON.stringify({
      redisCrashAofRecovery: {
        aofPolicy: 'appendfsync everysec',
        xlenBeforeSigkill: xlenBeforeKill,
        xlenAfterRestart,
        postgresRowsRecovered: pgCount,
        minioArchivedRecovered: archivedUnique
      }
    }, null, 2));
  } finally {
    runCompose('rm -f -s parser-worker archiver', {}, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
