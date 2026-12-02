import { adminPool, checkDatabaseHealth } from '@logpulse/database';
import { ensureConsumerGroup, redis } from './lib/redis.js';
import { PostgresLogSink } from './services/sink.service.js';
import { ConsumerWorker } from './services/worker.service.js';

async function main(): Promise<void> {
  const dbHealth = await checkDatabaseHealth();
  if (dbHealth.status !== 'healthy') {
    throw new Error('PostgreSQL admin pool is unhealthy on startup');
  }

  await ensureConsumerGroup();
  const sink = new PostgresLogSink();
  const worker = new ConsumerWorker(sink);

  const shutdown = async (signal: string) => {
    console.log(`[Worker] Received ${signal}, shutting down gracefully...`);
    await worker.stop();
    await redis.quit();
    await adminPool.end();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await worker.start();
}

main().catch((err) => {
  console.error('[Worker Fatal]', err);
  process.exit(1);
});
