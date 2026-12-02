import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

// Matches RFC 5424: <PRI>VERSION TIMESTAMP HOSTNAME APP PROCID MSGID STRUCTURED-DATA MSG
const SYSLOG_REGEX = /^<(?<pri>\d+)>(?:(?<ver>\d+)\s+)?(?<time>[^\s]+)\s+(?<host>[^\s]+)\s+(?<app>[^\s]+)\s+(?<pid>[^\s]+)\s+(?<mid>[^\s]+)(?:\s+(?<sd>\[.*?\]|-))?\s*(?<msg>.*)$/;

export const parseSyslog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const match = raw.trim().match(SYSLOG_REGEX);
    if (!match || !match.groups) {
      return { success: false, reason: 'unparseable_format', error: 'Does not match RFC 5424 pattern' };
    }

    const { pri, host, app, pid, mid, time, sd, msg } = match.groups;
    const severity = Number(pri) % 8;
    const level: LogLevel = severity <= 2 ? 'FATAL' : severity === 3 ? 'ERROR' : severity === 4 ? 'WARN' : severity <= 6 ? 'INFO' : 'DEBUG';

    const parsedTime = new Date(time);
    const timestamp = isNaN(parsedTime.getTime()) ? new Date(fallbackTimestampMs) : parsedTime;

    // Clean up message if structured-data nilvalue dash leaked
    const cleanMsg = msg.startsWith('- ') ? msg.slice(2).trim() : msg.trim();

    return {
      success: true,
      data: {
        timestamp,
        level,
        format: 'RFC5424_SYSLOG',
        message: cleanMsg,
        attributes: {
          hostname: host,
          app_name: app,
          process_id: pid,
          message_id: mid,
          priority: Number(pri),
          structured_data: sd !== '-' ? sd : undefined
        }
      }
    };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
