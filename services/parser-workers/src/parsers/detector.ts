import { parseJsonLog } from './json.parser.js';
import { parseSyslog } from './syslog.parser.js';
import { parseHdfsLog } from './hdfs.parser.js';
import { parseNginxLog } from './nginx.parser.js';
import { parseBglLog } from './bgl.parser.js';
import type { ParseResult } from './types.js';

export function detectAndParse(raw: string, fallbackTimestampMs: number): ParseResult {
  const trimmed = raw.trim();

  // 1. JSON Heuristic
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const res = parseJsonLog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 2. Syslog Heuristic (RFC 5424 <PRI>... or RFC 3164 "Mon DD HH:MM:SS ...")
  if ((trimmed.startsWith('<') && trimmed.includes('>')) || /^[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+/.test(trimmed)) {
    const res = parseSyslog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 3. LogHub BlueGene/L (BGL) Supercomputer Log Heuristic
  if (/^\S+\s+\d{9,12}\s+\d{4}\.\d{2}\.\d{2}\s+/.test(trimmed)) {
    const res = parseBglLog(trimmed, fallbackTimestampMs);
    if (res.success) return res;
  }

  // 4. HDFS Cluster Log Heuristic: YYMMDD HHMMSS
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
