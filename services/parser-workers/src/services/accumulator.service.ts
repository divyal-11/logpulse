export class BatchAccumulator<T> {
  private buffer: T[] = [];
  private timer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly maxSize: number,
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
        void this.flush().catch((err) => console.error('[Accumulator Timer Flush Error]', err));
      }, this.maxWaitMs);
    }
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

    const batch = this.buffer.splice(0, this.maxSize);
    const run = this.onFlush(batch).finally(() => {
      if (this.activeFlush === run) this.activeFlush = null;
    });
    this.activeFlush = run;
    await run;

    if (this.buffer.length >= this.maxSize) {
      await this.flush();
    } else if (this.buffer.length > 0 && !this.closed) {
      this.scheduleTimer();
    }
  }

  async enqueue(items: T[]): Promise<void> {
    if (items.length === 0) return;
    await this.waitIfFlushing();
    this.buffer.push(...items);

    while (this.buffer.length >= this.maxSize) {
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
