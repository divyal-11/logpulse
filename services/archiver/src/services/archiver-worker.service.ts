import { archiverConfig } from '../config/env.js';
import { computeBackoffMs, sleepAbortable } from '../lib/backoff.js';
import { serializeArchiveLine } from '../lib/chunk.js';
import { redis } from '../lib/redis.js';
import type { ArchiveUploader } from '../lib/s3.js';
import { decodeStreamEntry, type StreamArchiveEntry } from '../lib/stream.js';
import { ChunkAccumulator } from './chunk-accumulator.service.js';
import { flushChunkEntries } from './chunk-uploader.service.js';

type RawReadResult = [string, [string, string[]][]][] | null;

export class ArchiverWorker {
  private running = false;
  private loopDone: Promise<void> | null = null;
  private flushing = false;
  private readonly accumulator: ChunkAccumulator<StreamArchiveEntry>;
  private readonly readerRedis: typeof redis;

  constructor(private readonly uploader: ArchiveUploader) {
    // Dedicated connection so XREADGROUP BLOCK does not stall janitor XAUTOCLAIM or XACK on the shared socket.
    this.readerRedis = typeof redis.duplicate === 'function' ? redis.duplicate() : redis;
    if (this.readerRedis !== redis) {
      this.readerRedis.on('error', (err: Error) => {
        console.error('[Archiver] Reader Redis error:', err.message);
      });
    }

    this.accumulator = new ChunkAccumulator<StreamArchiveEntry>(
      archiverConfig.chunkMaxBytes,
      archiverConfig.flushIntervalMs,
      (batch) => this.uploadWithRetry(batch)
    );
  }

  isFlushing(): boolean {
    return this.flushing;
  }

  private async uploadWithRetry(batch: StreamArchiveEntry[]): Promise<void> {
    this.flushing = true;
    let attempt = 0;
    try {
      while (true) {
        try {
          await flushChunkEntries(batch, this.uploader);
          return;
        } catch (err) {
          if (!this.running) {
            console.warn(`[Archiver] Upload retry interrupted on shutdown; ${batch.length} entries remain pending in PEL`);
            return;
          }
          const delayMs = computeBackoffMs(attempt);
          console.warn(
            `[Archiver] S3 upload failed (${(err as Error).message}); retrying chunk of ${batch.length} entries in ${delayMs}ms`
          );
          attempt++;
          await sleepAbortable(delayMs, () => !this.running);
          if (!this.running) {
            console.warn(`[Archiver] Upload retry aborted during backoff; ${batch.length} entries remain pending in PEL`);
            return;
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async start(): Promise<void> {
    this.running = true;
    console.log(
      `[Archiver] Consumer "${archiverConfig.consumerName}" listening on ${archiverConfig.streamRaw} (group=${archiverConfig.consumerGroup})`
    );

    this.loopDone = (async () => {
      while (this.running) {
        await this.accumulator.waitIfFlushing();
        if (!this.running) break;

        const response = (await this.readerRedis.xreadgroup(
          'GROUP',
          archiverConfig.consumerGroup,
          archiverConfig.consumerName,
          'COUNT',
          archiverConfig.readBatchSize,
          'BLOCK',
          archiverConfig.blockMs,
          'STREAMS',
          archiverConfig.streamRaw,
          '>'
        )) as RawReadResult;

        const entries = response?.[0]?.[1] ?? [];
        if (entries.length === 0) continue;

        const sizedItems = entries.map(([id, fields]) => {
          const entry = decodeStreamEntry(id, fields);
          return { item: entry, byteLength: serializeArchiveLine(entry).byteLength };
        });

        await this.accumulator.enqueue(sizedItems);
      }
    })();

    await this.loopDone;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopDone) {
      console.log('[Archiver] Waiting for active read/upload before shutdown...');
      await this.loopDone;
    }
    await this.accumulator.flushAndClose().catch((err) => {
      console.error('[Archiver] Shutdown flush failed (entries remain pending for recovery):', (err as Error).message);
    });
    if (this.readerRedis !== redis) {
      await this.readerRedis.quit().catch(() => this.readerRedis.disconnect());
    }
  }
}
