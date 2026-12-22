import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

// Matches RFC 5424: <PRI>VERSION TIMESTAMP HOSTNAME APP PROCID MSGID STRUCTURED-DATA MSG
const RFC5424_REGEX =
  /^<(?<pri>\d+)>(?:(?<ver>\d+)\s+)?(?<time>[^\s]+)\s+(?<host>[^\s]+)\s+(?<app>[^\s]+)\s+(?<pid>[^\s]+)\s+(?<mid>[^\s]+)(?:\s+(?<sd>\[.*?\]|-))?\s*(?<msg>.*)$/;

// Matches RFC 3164 BSD Syslog (e.g. LogHub OpenSSH): "Dec 10 06:55:46 LabSZ sshd[24200]: message"
const RFC3164_REGEX =
  /^(?<mon>[A-Z][a-z]{2})\s+(?<day>\d{1,2})\s+(?<hms>\d{2}:\d{2}:\d{2})\s+(?<host>\S+)\s+(?<app>[^\s\[:]+)(?:\[(?<pid>\d+)\])?:\s*(?<msg>.*)$/;

function inferLevelFromMessage(msg: string): LogLevel {
  const low = msg.toLowerCase();
  if (low.includes('fatal') || low.includes('panic')) return 'FATAL';
  if (low.includes('break-in') || low.includes('error') || low.includes('authentication failure')) return 'ERROR';
  if (low.includes('failed') || low.includes('invalid user') || low.includes('warn')) return 'WARN';
  return 'INFO';
}

export const parseSyslog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const trimmed = raw.trim();
    const match5424 = trimmed.match(RFC5424_REGEX);
    if (match5424?.groups) {
      const { pri, host, app, pid, mid, time, sd, msg } = match5424.groups;
      const severity = Number(pri) % 8;
      const level: LogLevel =
        severity <= 2 ? 'FATAL' : severity === 3 ? 'ERROR' : severity === 4 ? 'WARN' : severity <= 6 ? 'INFO' : 'DEBUG';

      const parsedTime = new Date(time);
      const timestamp = Number.isNaN(parsedTime.getTime()) ? new Date(fallbackTimestampMs) : parsedTime;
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
    }

    const match3164 = trimmed.match(RFC3164_REGEX);
    if (match3164?.groups) {
      const { mon, day, hms, host, app, pid, msg } = match3164.groups;
      const year = new Date(fallbackTimestampMs).getUTCFullYear();
      const parsedTime = new Date(`${mon} ${day}, ${year} ${hms} UTC`);
      const timestamp = Number.isNaN(parsedTime.getTime()) ? new Date(fallbackTimestampMs) : parsedTime;

      return {
        success: true,
        data: {
          timestamp,
          level: inferLevelFromMessage(msg),
          format: 'RFC5424_SYSLOG',
          message: msg.trim(),
          attributes: {
            hostname: host,
            app_name: app,
            process_id: pid ?? '-',
            syslog_variant: 'RFC3164'
          }
        }
      };
    }

    return { success: false, reason: 'unparseable_format', error: 'Does not match RFC 5424 or RFC 3164 syslog pattern' };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
