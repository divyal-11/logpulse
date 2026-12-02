import { parseJsonLog } from './json.parser.js';
import { parseSyslog } from './syslog.parser.js';
import { parseHdfsLog } from './hdfs.parser.js';
import { parseNginxLog } from './nginx.parser.js';
import type { ParseResult } from './types.js';

export function detectAndParse(raw: string, fallbackTimestampMs: number): ParseResult {
  const trimmed = raw.trim();

  // 1. JSON Heuristic
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const res = parseJsonLog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 2. Syslog RFC 5424 Heuristic
  if (trimmed.startsWith('<') && trimmed.includes('>')) {
    const res = parseSyslog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 3. HDFS Cluster Log Heuristic: YYMMDD HHMMSS
  if (/^\d{6}\s+\d{6}\s+\d+/.test(trimmed)) {
    const res = parseHdfsLog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 4. Nginx / Apache Access Log Heuristic
  if (/^\S+\s+\S+\s+\S+\s+\[/.test(trimmed)) {
    const res = parseNginxLog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  return {
    success: false,
    reason: 'unparseable_format',
    error: 'No matching log format detector succeeded'
  };
}

/**
 * Parses a raw stream entry using the Redis Stream ID as deterministic fallback timestamp
 */
export function parseStreamEntry(streamId: string, raw: string): ParseResult {
  const streamMs = Number(streamId.split('-')[0]);
  const fallbackMs = isNaN(streamMs) || streamMs <= 0 ? Date.now() : streamMs;
  return detectAndParse(raw, fallbackMs);
}
