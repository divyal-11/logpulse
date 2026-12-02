import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

// Matches HDFS: YYMMDD HHMMSS PID LEVEL COMPONENT: MESSAGE
const HDFS_REGEX = /^(?<date>\d{6})\s+(?<time>\d{6})\s+(?<pid>\d+)\s+(?<level>[A-Z]+)\s+(?<comp>[^:]+):\s+(?<msg>.*)$/;

export const parseHdfsLog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const match = raw.trim().match(HDFS_REGEX);
    if (!match || !match.groups) {
      return { success: false, reason: 'unparseable_format', error: 'Does not match HDFS pattern' };
    }

    const { date, time, pid, level: rawLevel, comp, msg } = match.groups;
    const year = 2000 + Number(date.slice(0, 2));
    const month = date.slice(2, 4);
    const day = date.slice(4, 6);
    const hour = time.slice(0, 2);
    const minute = time.slice(2, 4);
    const second = time.slice(4, 6);

    const parsedDate = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    const timestamp = isNaN(parsedDate.getTime()) ? new Date(fallbackTimestampMs) : parsedDate;
    const level: LogLevel = rawLevel === 'ERROR' || rawLevel === 'FATAL' ? 'ERROR' : rawLevel === 'WARN' ? 'WARN' : 'INFO';

    return {
      success: true,
      data: {
        timestamp,
        level,
        format: 'HDFS',
        message: msg.trim(),
        attributes: { pid: Number(pid), component: comp.trim() }
      }
    };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
