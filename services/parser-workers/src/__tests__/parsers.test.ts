import { describe, it, expect } from 'vitest';
import { parseStreamEntry, detectAndParse } from '../parsers/index.js';

describe('LogPulse Universal Parsers & Detector', () => {
  const STREAM_ID = '1732583921000-0';
  const EXPECTED_FALLBACK_DATE = new Date(1732583921000);

  it('parses valid JSON structured logs and puts unknown keys into attributes', () => {
    const raw = JSON.stringify({
      timestamp: '2026-11-26T01:25:00.000Z',
      level: 'ERROR',
      service: 'payment-api',
      user_id: 9841,
      message: 'Stripe gateway timeout'
    });

    const result = parseStreamEntry(STREAM_ID, raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.format).toBe('JSON');
      expect(result.data.level).toBe('ERROR');
      expect(result.data.message).toBe('Stripe gateway timeout');
      expect(result.data.attributes).toMatchObject({
        service: 'payment-api',
        user_id: 9841
      });
      expect(result.data.timestamp.toISOString()).toBe('2026-11-26T01:25:00.000Z');
    }
  });

  it('uses the Redis Stream ID millisecond part as deterministic fallback timestamp when JSON has no timestamp', () => {
    const raw = JSON.stringify({
      level: 'WARN',
      message: 'Missing timestamp event'
    });

    const result1 = parseStreamEntry(STREAM_ID, raw);
    const result2 = parseStreamEntry(STREAM_ID, raw);

    expect(result1.success).toBe(true);
    expect(result2.success).toBe(true);
    if (result1.success && result2.success) {
      // Both runs must produce the exact same deterministic timestamp
      expect(result1.data.timestamp.getTime()).toBe(EXPECTED_FALLBACK_DATE.getTime());
      expect(result2.data.timestamp.getTime()).toBe(EXPECTED_FALLBACK_DATE.getTime());
    }
  });

  it('parses RFC 5424 Syslog', () => {
    const raw = '<34>1 2026-11-26T01:20:00.003Z worker-node-01 sshd 2412 - - Failed password for invalid user admin';
    const result = parseStreamEntry(STREAM_ID, raw);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.format).toBe('RFC5424_SYSLOG');
      expect(result.data.message).toBe('Failed password for invalid user admin');
      expect(result.data.attributes).toMatchObject({
        hostname: 'worker-node-01',
        app_name: 'sshd',
        process_id: '2412'
      });
    }
  });

  it('parses HDFS distributed cluster logs', () => {
    const raw = '081109 203518 143 INFO dfs.DataNode$DataXceiver: Receiving block blk_-1608999835 src: /10.250.19.102:54106 dest: /10.250.19.102:50010';
    const result = parseStreamEntry(STREAM_ID, raw);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.format).toBe('HDFS');
      expect(result.data.level).toBe('INFO');
      expect(result.data.message).toContain('Receiving block blk_-1608999835');
      expect(result.data.attributes).toMatchObject({
        pid: 143,
        component: 'dfs.DataNode$DataXceiver'
      });
    }
  });

  it('parses Nginx / Apache access logs', () => {
    const raw = '192.168.1.50 - - [26/Nov/2026:01:20:05 +0000] "GET /api/v1/health HTTP/1.1" 200 64 "-" "Go-http-client/1.1"';
    const result = parseStreamEntry(STREAM_ID, raw);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.format).toBe('NGINX');
      expect(result.data.level).toBe('INFO');
      expect(result.data.attributes).toMatchObject({
        ip: '192.168.1.50',
        method: 'GET',
        path: '/api/v1/health',
        status: 200,
        bytes: 64
      });
    }
  });

  it('gracefully handles malformed lines without throwing (unparseable_format for dead-lettering)', () => {
    const malformedRaw = '??? @@ garbage binary payload \x00\x01\x02';
    expect(() => detectAndParse(malformedRaw, 1732583921000)).not.toThrow();

    const result = detectAndParse(malformedRaw, 1732583921000);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe('unparseable_format');
    }
  });

  it('parses real LogHub OpenSSH RFC 3164 and BGL supercomputer formats', () => {
    const ssh = parseStreamEntry(
      STREAM_ID,
      'Dec 10 06:55:48 LabSZ sshd[24200]: Failed password for invalid user webmaster from 173.234.31.186 port 38926 ssh2'
    );
    expect(ssh.success).toBe(true);
    if (ssh.success) {
      expect(ssh.data.format).toBe('RFC5424_SYSLOG');
      expect(ssh.data.level).toBe('WARN');
      expect(ssh.data.attributes).toMatchObject({ hostname: 'LabSZ', app_name: 'sshd', syslog_variant: 'RFC3164' });
    }

    const bgl = parseStreamEntry(
      STREAM_ID,
      'APPREAD 1117869872 2005.06.04 R04-M1-N4-I:J18-U11 2005-06-04-00.24.32.432192 R04-M1-N4-I:J18-U11 RAS APP FATAL ciod: failed to read message prefix'
    );
    expect(bgl.success).toBe(true);
    if (bgl.success) {
      expect(bgl.data.format).toBe('CUSTOM_TEXT');
      expect(bgl.data.level).toBe('FATAL');
      expect(bgl.data.attributes).toMatchObject({ hostname: 'R04-M1-N4-I:J18-U11', bgl_label: 'APPREAD', is_bgl_anomaly: true });
    }
  });
});
