/**
 * Exponential backoff capped at 30 seconds with full-range half-jitter.
 */
export function computeBackoffMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

export async function sleepAbortable(ms: number, shouldStop: () => boolean): Promise<void> {
  const stepMs = 250;
  let elapsed = 0;
  while (elapsed < ms && !shouldStop()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(stepMs, ms - elapsed)));
    elapsed += stepMs;
  }
}
