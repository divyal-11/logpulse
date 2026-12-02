import type { LogFormat, LogLevel } from '@logpulse/schema';

export interface ParsedLog {
  timestamp: Date;
  level: LogLevel;
  format: LogFormat;
  message: string;
  attributes: Record<string, unknown>;
  event_template?: string | null;
}

export interface ParseSuccess {
  success: true;
  data: ParsedLog;
}

export interface ParseFailure {
  success: false;
  reason: 'unparseable_format' | string;
  error?: string;
}

export type ParseResult = ParseSuccess | ParseFailure;

/**
 * Universal Parser Signature
 * Must NEVER throw on malformed input.
 */
export type LogParser = (raw: string, fallbackTimestampMs: number) => ParseResult;
