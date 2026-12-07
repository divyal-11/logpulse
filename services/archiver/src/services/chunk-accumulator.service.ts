export interface SizedItem<T> {
  item: T;
  byteLength: number;
}

export class ChunkAccumulator<T> {
  private buffer: SizedItem<T>[] = [];
  private bufferBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly maxBytes: number,
    private readonly maxWaitMs: number,
    private readonly onFlush: (batch: T[]) => Promise<void>
  ) {}

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleTimer(): void {
    if (!this.timer && !this.closed && this.buffer.length > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush().catch((err) => console.error('[Archiver Timer Flush Error]', err));
      }, this.maxWaitMs);
    }
  }

  private takeNextBatch(): T[] {
    let bytes = 0;
    let count = 0;
    while (count < this.buffer.length) {
      const next = this.buffer[count];
      if (count > 0 && bytes + next.byteLength > this.maxBytes) break;
      bytes += next.byteLength;
      count++;
      if (bytes >= this.maxBytes) break;
    }
    const sliced = this.buffer.splice(0, count);
    this.bufferBytes -= bytes;
    return sliced.map((s) => s.item);
  }

  async waitIfFlushing(): Promise<void> {
    while (this.activeFlush) await this.activeFlush;
  }

  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.waitIfFlushing();
    }
    this.clearTimer();
    if (this.buffer.length === 0) return;

    const batch = this.takeNextBatch();
    const run = this.onFlush(batch).finally(() => {
      if (this.activeFlush === run) this.activeFlush = null;
    });
    this.activeFlush = run;
    await run;

    if (this.bufferBytes >= this.maxBytes) {
      await this.flush();
    } else if (this.buffer.length > 0 && !this.closed) {
      this.scheduleTimer();
    }
  }

  async enqueue(items: SizedItem<T>[]): Promise<void> {
    if (items.length === 0) return;
    await this.waitIfFlushing();
    for (const entry of items) {
      this.buffer.push(entry);
      this.bufferBytes += entry.byteLength;
    }

    while (this.bufferBytes >= this.maxBytes) {
      await this.flush();
    }
    this.scheduleTimer();
  }

  async flushAndClose(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.waitIfFlushing();
    while (this.buffer.length > 0) {
      await this.flush();
    }
  }
}
