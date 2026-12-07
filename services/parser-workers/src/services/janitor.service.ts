import { workerConfig } from '../config/env.js';
import { autoClaimIdleEntries, getPendingDeliveryCounts } from '../lib/pending.js';
import { recoverClaimedEntry } from './recovery.service.js';
import type { LogSink } from './sink.service.js';

export class JanitorService {
  private timer: NodeJS.Timeout | null = null;
  private runningSweep: Promise<unknown> | null = null;

  constructor(private readonly sink: LogSink) {}

  start(): void {
    if (this.timer) return;
    console.log(
      `[Janitor] Active (interval=${workerConfig.janitorIntervalMs}ms, minIdle=${workerConfig.janitorMinIdleMs}ms)`
    );
    this.timer = setInterval(() => {
      if (!this.runningSweep) {
        this.runningSweep = this.runOnce()
          .catch((err) => console.error('[Janitor Sweep Error]', err))
          .finally(() => {
            this.runningSweep = null;
          });
      }
    }, workerConfig.janitorIntervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.runningSweep) await this.runningSweep;
  }

  async runOnce(): Promise<{ reclaimed: number; quarantined: number }> {
    const [, entries] = await autoClaimIdleEntries('0-0');
    if (!entries || entries.length === 0) return { reclaimed: 0, quarantined: 0 };

    const deliveryCounts = await getPendingDeliveryCounts(entries.map(([id]) => id));
    let reclaimed = 0;
    let quarantined = 0;

    for (const [streamId, fields] of entries) {
      const outcome = await recoverClaimedEntry(streamId, fields, deliveryCounts.get(streamId) ?? 1, this.sink);
      if (outcome === 'reclaimed') reclaimed++;
      if (outcome === 'quarantined') quarantined++;
    }

    if (reclaimed > 0 || quarantined > 0) {
      console.log(`[Janitor] Sweep complete: reclaimed=${reclaimed}, quarantined=${quarantined}`);
    }
    return { reclaimed, quarantined };
  }
}
