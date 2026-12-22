import type { LogLevel } from '@logpulse/schema';
import type { LogParser, ParseResult } from './types.js';

// Matches LogHub BlueGene/L (BGL) lines:
// "- 1117838570 2005.06.03 R02-M1-N0-C:J12-U11 2005-06-03-15.42.50.675872 R02-M1-N0-C:J12-U11 RAS KERNEL INFO instruction cache..."
const BGL_REGEX =
  /^(?<label>[^\s]+)\s+(?<epoch>\d{9,12})\s+\d{4}\.\d{2}\.\d{2}\s+(?<node>[^\s]+)\s+\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.\d{2}\.\d+\s+\S+\s+(?<subsystem>[^\s]+)\s+(?<component>[^\s]+)\s+(?<level>[A-Z]+)\s+(?<msg>.*)$/;

const LEVEL_MAP: Record<string, LogLevel> = {
  INFO: 'INFO',
  WARNING: 'WARN',
  WARN: 'WARN',
  ERROR: 'ERROR',
  SEVERE: 'ERROR',
  FAILURE: 'FATAL',
  FATAL: 'FATAL'
};

export const parseBglLog: LogParser = (raw: string, fallbackTimestampMs: number): ParseResult => {
  try {
    const match = raw.trim().match(BGL_REGEX);
    if (!match?.groups) {
      return { success: false, reason: 'unparseable_format', error: 'Does not match BGL log format' };
    }

    const { label, epoch, node, subsystem, component, level, msg } = match.groups;
    const epochMs = Number(epoch) * 1000;
    const timestamp = Number.isFinite(epochMs) && epochMs > 0 ? new Date(epochMs) : new Date(fallbackTimestampMs);

    return {
      success: true,
      data: {
        timestamp,
        level: LEVEL_MAP[level.toUpperCase()] ?? 'UNKNOWN',
        format: 'CUSTOM_TEXT',
        message: msg.trim(),
        attributes: {
          hostname: node,
          bgl_label: label,
          is_bgl_anomaly: label !== '-',
          subsystem,
          component
        }
      }
    };
  } catch (err) {
    return { success: false, reason: 'unparseable_format', error: (err as Error).message };
  }
};
