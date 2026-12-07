export interface StageTimings {
  batches: number;
  logs: number;
  parseMs: number;
  insertMs: number;
  ackMs: number;
}

const totals: StageTimings = {
  batches: 0,
  logs: 0,
  parseMs: 0,
  insertMs: 0,
  ackMs: 0
};

export function recordStageTimings(delta: Omit<StageTimings, 'batches'>): void {
  totals.batches += 1;
  totals.logs += delta.logs;
  totals.parseMs += delta.parseMs;
  totals.insertMs += delta.insertMs;
  totals.ackMs += delta.ackMs;
}

export function logCumulativeTimings(consumer: string): void {
  if (process.env.WORKER_LOG_TIMINGS !== 'true') return;
  console.log(
    `[Worker Timings] ${JSON.stringify({
      consumer,
      batches: totals.batches,
      logs: totals.logs,
      parseMs: Number(totals.parseMs.toFixed(2)),
      insertMs: Number(totals.insertMs.toFixed(2)),
      ackMs: Number(totals.ackMs.toFixed(2))
    })}`
  );
}
