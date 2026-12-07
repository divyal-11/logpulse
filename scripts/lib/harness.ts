import { spawn, execSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { Redis } from 'ioredis';
import pg from 'pg';

const { Pool } = pg;

export function createTestClients() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ||
      'postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse'
  });
  pool.on('error', () => {});
  return { redis, pool };
}

export async function resetClusterState(redis: Redis, pool: pg.Pool): Promise<void> {
  await pool.query('TRUNCATE TABLE logs_normalized;');
  await redis.del('stream:logs:raw', 'stream:logs:dead-letter');
  for (const pattern of ['logpulse:fail:*', 'ratelimit:ingest:*']) {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) await redis.del(...keys);
  }
}

export function startService(
  relDir: string,
  extraEnv: Record<string, string> = {}
): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const proc = spawn('node', ['dist/index.js'], {
    cwd: path.resolve(relDir),
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout?.on('data', (d) => logs.push(d.toString()));
  proc.stderr?.on('data', (d) => logs.push(d.toString()));
  return { proc, logs };
}

export function killHard(proc: ChildProcess): void {
  if (!proc.pid) return;
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: 'ignore' });
      return;
    } catch {
      // Fallback if already exited
    }
  }
  proc.kill('SIGKILL');
}

export async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 100
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

export async function getPendingTotal(redis: Redis): Promise<number> {
  try {
    const summary = (await redis.xpending('stream:logs:raw', 'group:parsers')) as [number, ...unknown[]];
    return Number(summary?.[0] ?? 0);
  } catch {
    return 0;
  }
}
