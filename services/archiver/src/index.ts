import { S3ChunkUploader } from './lib/s3.js';
import { ensureArchiverGroup, redis } from './lib/redis.js';
import { ArchiverJanitorService } from './services/archiver-janitor.service.js';
import { ArchiverWorker } from './services/archiver-worker.service.js';

async function main(): Promise<void> {
  await ensureArchiverGroup();
  const uploader = new S3ChunkUploader();
  try {
    await uploader.ensureBucket();
  } catch (err) {
    console.warn(`[Archiver] Initial S3 bucket check skipped (will retry on upload): ${(err as Error).message}`);
  }

  const worker = new ArchiverWorker(uploader);
  const janitor = new ArchiverJanitorService(uploader, () => worker.isFlushing());

  const shutdown = async (signal: string) => {
    console.log(`[Archiver] Received ${signal}, shutting down gracefully...`);
    await janitor.stop();
    await worker.stop();
    await redis.quit();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  janitor.start();
  await worker.start();
}

main().catch((err) => {
  console.error('[Archiver Fatal]', err);
  process.exit(1);
});
