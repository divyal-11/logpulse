import type { Request, Response, NextFunction } from 'express';
import { config } from '../config/env.js';
import { getStreamBacklog } from '../services/backlog.service.js';

/**
 * Enforces stream backpressure BEFORE rate limiting so rejected batches
 * do not consume the caller's per-minute rate-limit quota.
 */
export async function checkBackpressure(
  _req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const retryAfter = String(config.backpressureRetryAfterSeconds);

  try {
    const backlog = await getStreamBacklog();
    if (backlog > config.streamMaxBacklog) {
      res.setHeader('Retry-After', retryAfter);
      res.status(503).json({
        error: 'Service Unavailable: stream backlog exceeded',
        backlog,
        limit: config.streamMaxBacklog
      });
      return;
    }
    next();
  } catch {
    res.setHeader('Retry-After', retryAfter);
    res.status(503).json({
      error: 'Service Unavailable: unable to check stream backlog',
      backlog: null,
      limit: config.streamMaxBacklog
    });
  }
}
