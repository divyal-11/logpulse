import { redis } from '../lib/redis.js';
import { decodeStreamEntry } from '../lib/stream.js';
import { workerConfig } from '../config/env.js';
import { processBatch } from './processor.service.js';
import type { LogSink } from './sink.service.js';

type RawReadResult = [string, [string, string[]][]][] | null;

export class ConsumerWorker {
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly sink: LogSink) {}

  async start(): Promise<void> {
    this.running = true;
    console.log(`[Worker] Consumer "${workerConfig.consumerName}" listening on ${workerConfig.streamRaw}`);

    while (this.running) {
      const response = (await redis.xreadgroup(
        'GROUP', workerConfig.consumerGroup, workerConfig.consumerName,
        'COUNT', workerConfig.readBatchSize,
        'BLOCK', workerConfig.blockMs,
        'STREAMS', workerConfig.streamRaw, '>'
      )) as RawReadResult;

      if (!response || response.length === 0) continue;

      const entries = response[0]?.[1] ?? [];
      if (entries.length === 0) continue;

      const messages = entries.map(([id, fields]) => decodeStreamEntry(id, fields));
      this.inFlight = processBatch(messages, this.sink).then(({ stored, deadLettered, failed }) => {
        if (stored > 0 || deadLettered > 0 || failed > 0) {
          console.log(`[Worker] Processed batch: stored=${stored}, deadLettered=${deadLettered}, failed=${failed}`);
        }
      });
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
