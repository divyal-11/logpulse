import { redis } from '../lib/redis.js';
import { computeBackoffMs, sleepAbortable } from '../lib/backoff.js';
import { logCumulativeTimings } from '../lib/metrics.js';
import { decodeStreamEntry, type StreamMessage } from '../lib/stream.js';
import { workerConfig } from '../config/env.js';
import { processBatch } from './processor.service.js';
import type { LogSink } from './sink.service.js';

type RawReadResult = [string, [string, string[]][]][] | null;

export class ConsumerWorker {
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly sink: LogSink) {}

  private async handleWithTransientRetry(messages: StreamMessage[]): Promise<void> {
    let attempt = 0;
    while (this.running) {
      const res = await processBatch(messages, this.sink, attempt + 1);
      if (!res.transientError) {
        logCumulativeTimings(workerConfig.consumerName);
        if (res.stored > 0 || res.deadLettered > 0 || res.failed > 0) {
          console.log(`[Worker] Processed batch: stored=${res.stored}, deadLettered=${res.deadLettered}, failed=${res.failed}`);
        }
        return;
      }

      const delayMs = computeBackoffMs(attempt);
      console.warn(`[Worker] Transient sink error (${res.transientError.message}); backing off ${delayMs}ms before retrying batch of ${messages.length}`);
      attempt++;
      await sleepAbortable(delayMs, () => !this.running);
    }
  }

  async start(): Promise<void> {
    this.running = true;
    console.log(`[Worker] Consumer "${workerConfig.consumerName}" listening on ${workerConfig.streamRaw}`);

    while (this.running) {
      const response = (await redis.xreadgroup(
        'GROUP', workerConfig.consumerGroup, workerConfig.consumerName,
        'COUNT', workerConfig.readBatchSize, 'BLOCK', workerConfig.blockMs,
        'STREAMS', workerConfig.streamRaw, '>'
      )) as RawReadResult;

      const entries = response?.[0]?.[1] ?? [];
      if (entries.length === 0) continue;

      const messages = entries.map(([id, fields]) => decodeStreamEntry(id, fields));
      this.inFlight = this.handleWithTransientRetry(messages);
      await this.inFlight;
      this.inFlight = null;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.inFlight) {
      console.log('[Worker] Finishing in-flight batch before shutdown...');
      await this.inFlight;
    }
    await this.sink.close?.();
  }
}
