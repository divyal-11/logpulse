import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

// Matches Nginx/Apache Combined: IP - USER [TIME] "METHOD PATH PROTO" STATUS BYTES "REF" "AGENT"
const NGINX_REGEX = /^(?<ip>\S+)\s+\S+\s+(?<user>\S+)\s+\[(?<time>[^\]]+)\]\s+"(?<method>[A-Z]+)\s+(?<path>\S+)(?:\s+[A-Z0-9/.]+)"\s+(?<status>\d{3})\s+(?<bytes>\S+)(?:\s+"(?<ref>[^"]*)"\s+"(?<agent>[^"]*)")?/;

export const parseNginxLog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const match = raw.trim().match(NGINX_REGEX);
    if (!match || !match.groups) {
      return { success: false, reason: 'unparseable_format', error: 'Does not match Nginx pattern' };
    }

    const { ip, user, time, method, path, status, bytes, ref, agent } = match.groups;
    const statusCode = Number(status);
    const level: LogLevel = statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO';

    // Parse Apache/Nginx format: 26/Nov/2026:01:20:05 +0000
    const parsedTime = new Date(time.replace(':', ' '));
    const timestamp = isNaN(parsedTime.getTime()) ? new Date(fallbackTimestampMs) : parsedTime;

    return {
      success: true,
      data: {
        timestamp,
        level,
        format: 'NGINX',
        message: `${method} ${path} -> ${statusCode}`,
        attributes: { ip, user, method, path, status: statusCode, bytes: Number(bytes) || 0, referrer: ref, user_agent: agent }
      }
    };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
