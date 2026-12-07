import { archiverConfig } from '../config/env.js';
import { serializeArchiveLine } from '../lib/chunk.js';
import type { ArchiveUploader } from '../lib/s3.js';
import {
  ackArchiverMessages,
  autoClaimIdleArchiverEntries,
  decodeStreamEntry,
  safeTrimConsumedStreamEntries,
  type StreamArchiveEntry
} from '../lib/stream.js';
import { flushChunkEntries } from './chunk-uploader.service.js';

export class ArchiverJanitorService {
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<unknown> | null = null;
  private running = false;

  constructor(
    private readonly uploader: ArchiveUploader,
    private readonly isWorkerBusy: () => boolean = () => false
  ) {}

  private takeChunkUpToMaxBytes(queue: { entry: StreamArchiveEntry; byteLength: number }[]): StreamArchiveEntry[] {
    let bytes = 0;
    let count = 0;
    while (count < queue.length) {
      const next = queue[count];
      if (count > 0 && bytes + next.byteLength > archiverConfig.chunkMaxBytes) break;
      bytes += next.byteLength;
      count++;
      if (bytes >= archiverConfig.chunkMaxBytes) break;
    }
    return queue.splice(0, count).map((q) => q.entry);
  }

  async runOnce(): Promise<{ recoveredEntries: number; uploadedChunks: number }> {
    if (this.isWorkerBusy()) {
      return { recoveredEntries: 0, uploadedChunks: 0 };
    }

    let cursor = '0-0';
    let recoveredEntries = 0;
    let uploadedChunks = 0;
    const queue: { entry: StreamArchiveEntry; byteLength: number }[] = [];
    let queueBytes = 0;

    while (true) {
      const [nextCursor, rawEntries] = await autoClaimIdleArchiverEntries(cursor);
      const trimmedAckIds: string[] = [];

      for (const [streamId, fields] of rawEntries) {
        if (!fields) {
          trimmedAckIds.push(streamId);
        } else {
          const entry = decodeStreamEntry(streamId, fields);
          const { byteLength } = serializeArchiveLine(entry);
          queue.push({ entry, byteLength });
          queueBytes += byteLength;
        }
      }

      if (trimmedAckIds.length > 0) {
        await ackArchiverMessages(trimmedAckIds);
      }

      while (queueBytes >= archiverConfig.chunkMaxBytes || (nextCursor === '0-0' && queue.length > 0)) {
        const chunkBatch = this.takeChunkUpToMaxBytes(queue);
        queueBytes = queue.reduce((sum, q) => sum + q.byteLength, 0);
        await flushChunkEntries(chunkBatch, this.uploader);
        recoveredEntries += chunkBatch.length;
        uploadedChunks++;
      }

      if (nextCursor === '0-0' || rawEntries.length === 0) break;
      cursor = nextCursor;
    }

    if (recoveredEntries > 0) {
      console.log(`[Archiver Janitor] Sweep complete: recoveredEntries=${recoveredEntries} chunks=${uploadedChunks}`);
    }
    await safeTrimConsumedStreamEntries().catch(() => {});
    return { recoveredEntries, uploadedChunks };
  }

  start(): void {
    this.running = true;
    const sweep = () => {
      if (!this.running || this.inFlight) return;
      this.inFlight = this.runOnce()
        .catch((err) => console.error('[Archiver Janitor Sweep Error]', (err as Error).message))
        .finally(() => {
          this.inFlight = null;
        });
    };

    this.timer = setInterval(sweep, archiverConfig.janitorIntervalMs);
    sweep();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }
}
