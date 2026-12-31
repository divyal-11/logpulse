import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

const VALID_LEVELS = new Set(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']);

export const parseJsonLog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { success: false, reason: 'unparseable_format', error: 'JSON payload is not an object' };
    }

    const { timestamp: rawTs, time, date, level: rawLevel, message, msg, ...attributes } = parsed;

    let timestamp: Date;
    const candidateTs = rawTs || time || date;
    if (candidateTs && !Number.isNaN(new Date(candidateTs).getTime())) {
      timestamp = new Date(candidateTs);
    } else {
      timestamp = new Date(fallbackTimestampMs);
    }

    const candidateLevel = String(rawLevel || '').toUpperCase();
    const level: LogLevel = VALID_LEVELS.has(candidateLevel) ? (candidateLevel as LogLevel) : 'INFO';
    const logMessage = String(message || msg || JSON.stringify(attributes));

    return {
      success: true,
      data: {
        timestamp,
        level,
        format: 'JSON',
        message: logMessage,
        attributes
      }
    };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
