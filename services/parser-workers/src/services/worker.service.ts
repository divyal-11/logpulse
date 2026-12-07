import { redis } from '../lib/redis.js';
import { computeBackoffMs, sleepAbortable } from '../lib/backoff.js';
import { logCumulativeTimings } from '../lib/metrics.js';
import { decodeStreamEntry, type StreamMessage } from '../lib/stream.js';
import { workerConfig } from '../config/env.js';
import { BatchAccumulator } from './accumulator.service.js';
import { processBatch } from './processor.service.js';
import type { LogSink } from './sink.service.js';

type RawReadResult = [string, [string, string[]][]][] | null;

export class ConsumerWorker {
  private running = false;
  private loopDone: Promise<void> | null = null;
  private readonly accumulator: BatchAccumulator<StreamMessage> | null;
  private readonly readerRedis: typeof redis;

  constructor(private readonly sink: LogSink) {
    // Dedicated connection so XREADGROUP BLOCK does not stall Janitor/XACK commands on the shared socket
    this.readerRedis = typeof redis.duplicate === 'function' ? redis.duplicate() : redis;
    if (this.readerRedis !== redis) {
      this.readerRedis.on('error', (err: Error) => {
        console.error('[Worker] Reader Redis error:', err.message);
      });
    }
    this.accumulator = workerConfig.useAccumulator
      ? new BatchAccumulator<StreamMessage>(
          workerConfig.flushSize,
          workerConfig.flushIntervalMs,
          (batch) => this.handleWithTransientRetry(batch)
        )
      : null;
  }

  private async handleWithTransientRetry(messages: StreamMessage[]): Promise<void> {
    let attempt = 0;
    while (true) {
      const res = await processBatch(messages, this.sink, attempt + 1);
      if (!res.transientError) {
        logCumulativeTimings(workerConfig.consumerName);
        if (res.stored > 0 || res.deadLettered > 0 || res.failed > 0) {
          console.log(`[Worker] Processed batch: stored=${res.stored}, deadLettered=${res.deadLettered}, failed=${res.failed}`);
        }
        return;
      }

      if (!this.running) return;
      const delayMs = computeBackoffMs(attempt);
      console.warn(`[Worker] Transient sink error (${res.transientError.message}); backing off ${delayMs}ms before retrying batch of ${messages.length}`);
      attempt++;
      await sleepAbortable(delayMs, () => !this.running);
      if (!this.running) return;
    }
  }

  async start(): Promise<void> {
    this.running = true;
    console.log(`[Worker] Consumer "${workerConfig.consumerName}" listening on ${workerConfig.streamRaw}`);

    this.loopDone = (async () => {
      while (this.running) {
        if (this.accumulator) await this.accumulator.waitIfFlushing();
        if (!this.running) break;

        const response = (await this.readerRedis.xreadgroup(
          'GROUP', workerConfig.consumerGroup, workerConfig.consumerName,
          'COUNT', workerConfig.readBatchSize, 'BLOCK', workerConfig.blockMs,
          'STREAMS', workerConfig.streamRaw, '>'
        )) as RawReadResult;

        const entries = response?.[0]?.[1] ?? [];
        if (entries.length === 0) continue;

        const messages = entries.map(([id, fields]) => decodeStreamEntry(id, fields));
        if (this.accumulator) {
          await this.accumulator.enqueue(messages);
        } else {
          await this.handleWithTransientRetry(messages);
        }
      }
    })();

    await this.loopDone;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopDone) {
      console.log('[Worker] Finishing in-flight read/flush before shutdown...');
      await this.loopDone;
    }
    if (this.accumulator) {
      await this.accumulator.flushAndClose();
    }
    if (this.readerRedis !== redis) {
      await this.readerRedis.quit().catch(() => this.readerRedis.disconnect());
    }
    await this.sink.close?.();
  }
}
