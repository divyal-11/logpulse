import { adminPool, checkDatabaseHealth } from '@logpulse/database';
import { workerConfig } from './config/env.js';
import { ensureConsumerGroup, redis } from './lib/redis.js';
import { createPostgresSink } from './services/sink.service.js';
import { ConsumerWorker } from './services/worker.service.js';
import { JanitorService } from './services/janitor.service.js';

async function main(): Promise<void> {
  const dbHealth = await checkDatabaseHealth();
  if (dbHealth.status !== 'healthy') {
    throw new Error('PostgreSQL admin pool is unhealthy on startup');
  }

  await ensureConsumerGroup();
  const sink = createPostgresSink(workerConfig.sinkMode);
  const worker = new ConsumerWorker(sink);
  const janitor = new JanitorService(sink);

  const shutdown = async (signal: string) => {
    console.log(`[Worker] Received ${signal}, shutting down gracefully...`);
    await janitor.stop();
    await worker.stop();
    await redis.quit();
    await adminPool.end();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  janitor.start();
  await worker.start();
}

main().catch((err) => {
  console.error('[Worker Fatal]', err);
  process.exit(1);
});
