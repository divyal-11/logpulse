import { execSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { createTestClients, resetClusterState, waitUntil } from './lib/harness.js';

const BUCKET = process.env.MINIO_BUCKET_NAME || 'logpulse-cold-archive';
const S3_ENDPOINT = process.env.HOST_S3_ENDPOINT || 'http://127.0.0.1:9000';

const s3 = new S3Client({
  endpoint: S3_ENDPOINT,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MINIO_ROOT_USER || 'minioadmin',
    secretAccessKey: process.env.MINIO_ROOT_PASSWORD || 'minioadmin'
  }
});

function runCompose(args: string, extraEnv: Record<string, string> = {}, capture = false): string {
  return execSync(`docker compose ${args}`, {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  }) ?? '';
}

function getContainerState(name: string): { status: string; exitCode: number } {
  const raw = execSync(`docker inspect -f "{{.State.Status}} {{.State.ExitCode}}" ${name}`, { encoding: 'utf8' }).trim();
  const [status, code] = raw.split(' ');
  return { status, exitCode: Number(code) };
}

async function clearBucket(): Promise<void> {
  let token: string | undefined;
  while (true) {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, ContinuationToken: token }));
    const keys = (res.Contents ?? []).map((o) => ({ Key: o.Key! })).filter((x) => Boolean(x.Key));
    if (keys.length > 0) {
      await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys } }));
    }
    if (!res.IsTruncated) break;
    token = res.NextContinuationToken;
  }
}

async function listAllObjects() {
  const objects: { key: string; size: number }[] = [];
  let token: string | undefined;
  while (true) {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, ContinuationToken: token }));
    for (const o of res.Contents ?? []) {
      if (o.Key) objects.push({ key: o.Key, size: o.Size ?? 0 });
    }
    if (!res.IsTruncated) break;
    token = res.NextContinuationToken;
  }
  return objects;
}

async function getGroupStats(redis: ReturnType<typeof createTestClients>['redis'], groupName: string) {
  const groups = (await redis.xinfo('GROUPS', 'stream:logs:raw')) as unknown[];
  for (const g of groups) {
    if (!Array.isArray(g)) continue;
    const map: Record<string, unknown> = {};
    for (let i = 0; i < g.length; i += 2) map[String(g[i])] = g[i + 1];
    if (map.name === groupName) {
      return { pending: Number(map.pending ?? 0), lag: Number(map.lag ?? 0) };
    }
  }
  return { pending: 0, lag: 0 };
}

async function verifyExactCoverage(expectedStreamIds: string[]) {
  const objects = await listAllObjects();
  const seenCounts = new Map<string, number>();
  let totalArchivedLines = 0;
  let totalGzBytes = 0;
  let totalRawBytes = 0;

  for (const obj of objects) {
    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: obj.key }));
    const bytes = Buffer.from(await res.Body!.transformToByteArray());
    totalGzBytes += bytes.length;
    const text = gunzipSync(bytes).toString('utf8');
    totalRawBytes += Buffer.byteLength(text, 'utf8');
    const lines = text.trim().split('\n').filter(Boolean);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { stream_id: string };
      seenCounts.set(parsed.stream_id, (seenCounts.get(parsed.stream_id) ?? 0) + 1);
      totalArchivedLines++;
    }
  }

  const missing = expectedStreamIds.filter((id) => !seenCounts.has(id));
  const duplicates = [...seenCounts.entries()].filter(([, c]) => c > 1);
  if (missing.length > 0 || duplicates.length > 0 || totalArchivedLines !== expectedStreamIds.length) {
    throw new Error(
      `Coverage mismatch: expected=${expectedStreamIds.length} archived=${totalArchivedLines} missing=${missing.length} duplicates=${duplicates.length}`
    );
  }

  return {
    objectCount: objects.length,
    sampleKeys: objects.slice(0, 3).map((o) => o.key),
    totalArchivedLines,
    uniqueArchivedIds: seenCounts.size,
    missingCount: missing.length,
    duplicateCount: duplicates.length,
    totalRawBytes,
    totalGzBytes
  };
}

async function setupFreshStream(redis: ReturnType<typeof createTestClients>['redis'], pool: ReturnType<typeof createTestClients>['pool'], totalLogs: number) {
  runCompose('rm -f -s parser-worker archiver', {}, true);
  try { execSync('docker rm -f logpulse-fault-archiver', { stdio: 'ignore' }); } catch {}
  await clearBucket();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:archiver', '0', 'MKSTREAM');

  const out = runCompose(
    '--profile tools run --rm --no-deps replay',
    { REPLAY_BATCH_SIZE: '250', REPLAY_ITERATIONS: String(totalLogs / 250), REPLAY_CONCURRENCY: '2' },
    true
  );
  if (!out.includes(`totalLogsSent: ${totalLogs}`)) throw new Error(`Replay short:\n${out}`);

  const entries = (await redis.xrange('stream:logs:raw', '-', '+')) as [string, string[]][];
  if (entries.length !== totalLogs) throw new Error(`Expected ${totalLogs} entries in stream, got ${entries.length}`);
  return entries.map(([id]) => id);
}

async function runMidChunkKillTest(redis: ReturnType<typeof createTestClients>['redis'], pool: ReturnType<typeof createTestClients>['pool']) {
  const expectedIds = await setupFreshStream(redis, pool, 1000);

  // Worker A buffers >300KB / 10s so it holds read entries in RAM before any S3 upload.
  runCompose('up -d --scale archiver=1 archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '500000',
    ARCHIVER_FLUSH_INTERVAL_MS: '10000',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100',
    ARCHIVER_JANITOR_INTERVAL_MS: '60000',
    ARCHIVER_JANITOR_MIN_IDLE_MS: '60000'
  }, true);

  await waitUntil(async () => (await getGroupStats(redis, 'group:archiver')).pending >= 250, 15_000, 10);
  runCompose('kill -s KILL archiver', {}, true);

  const pendingAfterKill = (await getGroupStats(redis, 'group:archiver')).pending;
  const objectsAfterKill = (await listAllObjects()).length;

  runCompose('rm -f -s archiver', {}, true);
  runCompose('up -d --scale archiver=1 archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '60000',
    ARCHIVER_FLUSH_INTERVAL_MS: '1000',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100',
    ARCHIVER_JANITOR_INTERVAL_MS: '500',
    ARCHIVER_JANITOR_MIN_IDLE_MS: '2000'
  }, true);

  try {
    await waitUntil(async () => {
      const st = await getGroupStats(redis, 'group:archiver');
      return st.pending === 0 && st.lag === 0;
    }, 30_000, 100);

    const coverage = await verifyExactCoverage(expectedIds);
    return {
      test: 'archiver_mid_chunk_kill_recovery',
      pendingAfterKill,
      objectsAfterKill,
      finalStats: await getGroupStats(redis, 'group:archiver'),
      ...coverage
    };
  } finally {
    runCompose('rm -f -s archiver', {}, true);
  }
}

async function runPostUploadPreAckFaultTest(redis: ReturnType<typeof createTestClients>['redis'], pool: ReturnType<typeof createTestClients>['pool']) {
  const expectedIds = await setupFreshStream(redis, pool, 1000);

  runCompose('run -d --no-deps --name logpulse-fault-archiver archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '60000',
    ARCHIVER_FLUSH_INTERVAL_MS: '1000',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100',
    ARCHIVER_JANITOR_INTERVAL_MS: '60000',
    ARCHIVER_JANITOR_MIN_IDLE_MS: '60000',
    ARCHIVER_TEST_FAULT_AFTER_UPLOAD_BEFORE_XACK: 'true'
  }, true);

  await waitUntil(async () => getContainerState('logpulse-fault-archiver').status === 'exited', 15_000, 50);
  const st = getContainerState('logpulse-fault-archiver');
  const faultLogs = execSync('docker logs logpulse-fault-archiver 2>&1', { encoding: 'utf8' });
  try { execSync('docker rm -f logpulse-fault-archiver', { stdio: 'ignore' }); } catch {}
  if (st.exitCode !== 1 || !faultLogs.includes('[ARCHIVER TEST FAULT]')) {
    throw new Error(`Archiver fault hook failed to trigger: ${faultLogs}`);
  }

  const objectsAfterFault = await listAllObjects();
  const pendingAfterFault = (await getGroupStats(redis, 'group:archiver')).pending;

  runCompose('up -d --scale archiver=1 archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '60000',
    ARCHIVER_FLUSH_INTERVAL_MS: '1000',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100',
    ARCHIVER_JANITOR_INTERVAL_MS: '500',
    ARCHIVER_JANITOR_MIN_IDLE_MS: '2000',
    ARCHIVER_TEST_FAULT_AFTER_UPLOAD_BEFORE_XACK: 'false'
  }, true);

  try {
    await waitUntil(async () => {
      const gs = await getGroupStats(redis, 'group:archiver');
      return gs.pending === 0 && gs.lag === 0;
    }, 30_000, 100);

    const coverage = await verifyExactCoverage(expectedIds);
    return {
      test: 'archiver_post_upload_pre_xack_overwrite',
      keyUploadedBeforeCrash: objectsAfterFault[0]?.key ?? null,
      objectsAfterFault: objectsAfterFault.length,
      pendingAfterFault,
      finalStats: await getGroupStats(redis, 'group:archiver'),
      ...coverage
    };
  } finally {
    runCompose('rm -f -s archiver', {}, true);
  }
}

async function runMinioOutageAndBackpressureTest(redis: ReturnType<typeof createTestClients>['redis'], pool: ReturnType<typeof createTestClients>['pool']) {
  runCompose('rm -f -s parser-worker archiver', {}, true);
  await clearBucket();
  await resetClusterState(redis, pool);
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:parsers', '0', 'MKSTREAM');
  await redis.xgroup('CREATE', 'stream:logs:raw', 'group:archiver', '0', 'MKSTREAM');

  // Set STREAM_MAX_BACKLOG=500 so we can verify slow-archiver triggers ingest-api 503 even while parsers are caught up.
  runCompose('up -d ingest-api', { STREAM_MAX_BACKLOG: '500', INGEST_RATE_LIMIT_PER_MINUTE: '1000000' }, true);
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 20_000, 200);

  runCompose('up -d --scale parser-worker=1 parser-worker', {}, true);
  runCompose('up -d --scale archiver=1 archiver', {
    ARCHIVER_CHUNK_MAX_BYTES: '30000',
    ARCHIVER_FLUSH_INTERVAL_MS: '500',
    ARCHIVER_BATCH_SIZE: '250',
    ARCHIVER_BLOCK_MS: '100',
    ARCHIVER_JANITOR_INTERVAL_MS: '10000',
    ARCHIVER_JANITOR_MIN_IDLE_MS: '60000'
  }, true);

  await waitUntil(async () => runCompose('logs --no-color archiver', {}, true).includes('listening on stream:logs:raw'), 15_000, 200);

  // Stop MinIO, send 1,000 logs (4 x 250). Parsers drain Postgres to 1,000 while archiver keeps them pending/lagging!
  execSync('docker stop logpulse-minio', { stdio: 'inherit' });
  const replayOut = runCompose(
    '--profile tools run --rm --no-deps replay',
    { REPLAY_BATCH_SIZE: '250', REPLAY_ITERATIONS: '4', REPLAY_CONCURRENCY: '1' },
    true
  );
  if (!replayOut.includes('totalLogsSent: 1000')) throw new Error(`Outage replay unexpected:\n${replayOut}`);

  // Wait until parser-worker finishes Postgres inserts while archiver still cannot upload to MinIO
  await waitUntil(async () => Number((await pool.query('SELECT COUNT(*)::int AS c FROM logs_normalized')).rows[0].c) === 1000, 15_000, 100);
  await new Promise((r) => setTimeout(r, 2000));

  const parserStatsDuringOutage = await getGroupStats(redis, 'group:parsers');
  const archiverStatsDuringOutage = await getGroupStats(redis, 'group:archiver');

  // Probe ingest-api: parser lag is 0, archiver backlog is 1000 > 500 -> must return 503!
  const bpRes = await fetch('http://127.0.0.1:4000/api/v1/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service_name: 'bp-probe', environment: 'prod', hostname: 'h1', raw_logs: ['{"level":"INFO","message":"bp"}'] })
  });
  if (bpRes.status !== 503) {
    throw new Error(`Expected 503 backpressure when archiver lags behind parsers, got ${bpRes.status}: ${await bpRes.text()}`);
  }
  const bpBody = await bpRes.json();

  // Bring MinIO back up and wait for archiver retry backoff to complete uploads & XACKs.
  execSync('docker start logpulse-minio', { stdio: 'inherit' });
  await waitUntil(async () => {
    const gs = await getGroupStats(redis, 'group:archiver');
    return gs.pending === 0 && gs.lag === 0;
  }, 45_000, 200);

  const entries = (await redis.xrange('stream:logs:raw', '-', '+')) as [string, string[]][];
  const expectedIds = entries.map(([id]) => id);
  const coverage = await verifyExactCoverage(expectedIds);
  const archiverLogs = runCompose('logs --no-color archiver', {}, true);
  const retryWarnings = archiverLogs.split('\n').filter((l) => l.includes('[Archiver] S3 upload failed')).length;

  runCompose('rm -f -s parser-worker archiver', {}, true);
  return {
    test: 'minio_outage_and_multi_group_backpressure',
    parserStatsDuringOutage,
    archiverStatsDuringOutage,
    backpressureStatusWhenParsersCaughtUp: bpRes.status,
    backpressurePayload: bpBody,
    retryWarningsDuringOutage: retryWarnings,
    finalArchiverStats: await getGroupStats(redis, 'group:archiver'),
    ...coverage
  };
}

async function main() {
  runCompose('up -d postgres redis minio minio-init ingest-api', {
    STREAM_MAX_BACKLOG: '200000',
    INGEST_RATE_LIMIT_PER_MINUTE: '1000000'
  });

  const { redis, pool } = createTestClients();
  await waitUntil(async () => (await fetch('http://127.0.0.1:4000/health').then((r) => r.ok).catch(() => false)), 30_000, 300);

  try {
    const midChunkKill = await runMidChunkKillTest(redis, pool);
    const postUploadFault = await runPostUploadPreAckFaultTest(redis, pool);
    const minioOutage = await runMinioOutageAndBackpressureTest(redis, pool);
    console.log(JSON.stringify({ step3ArchiverTests: { midChunkKill, postUploadFault, minioOutage } }, null, 2));
  } finally {
    runCompose('up -d ingest-api', { STREAM_MAX_BACKLOG: '200000', INGEST_RATE_LIMIT_PER_MINUTE: '1000000' }, true);
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
