import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamArchiveEntry } from '../lib/stream.js';

const mockXack = vi.fn().mockResolvedValue(1);
const mockAutoclaim = vi.fn();

vi.mock('../lib/redis.js', () => ({
  redis: {
    xack: (...args: unknown[]) => mockXack(...args),
    xautoclaim: (...args: unknown[]) => mockAutoclaim(...args),
    quit: vi.fn().mockResolvedValue('OK')
  },
  ensureArchiverGroup: vi.fn()
}));

import { buildChunkObjectKey, buildGzipChunk, serializeArchiveLine } from '../lib/chunk.js';
import { computeSafeTrimMinId } from '../lib/stream-trim.js';
import { ChunkAccumulator } from '../services/chunk-accumulator.service.js';
import { flushChunkEntries } from '../services/chunk-uploader.service.js';
import { ArchiverJanitorService } from '../services/archiver-janitor.service.js';

function makeEntry(streamId: string, index: number): StreamArchiveEntry {
  return {
    streamId,
    id: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
    service_name: 'payments-api',
    environment: 'production',
    hostname: 'app-01',
    raw: `raw log payload line ${index}`,
    received_at: '2026-12-07T10:15:00.000Z'
  };
}

describe('Archiver chunking, S3 upload, and recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds deterministic UTC date/hour S3 keys and valid gzip JSONL chunks', () => {
    // 2026-12-07T14:00:00.000Z -> 1796652000000
    const tsMs = Date.UTC(2026, 11, 7, 14, 0, 0);
    const e1 = makeEntry(`${tsMs}-0`, 1);
    const e2 = makeEntry(`${tsMs + 50}-1`, 2);

    const chunk = buildGzipChunk([e2, e1]);
    expect(chunk.key).toBe(`2026/12/07/14/${tsMs}-0_${tsMs + 50}-1.jsonl.gz`);
    expect(buildChunkObjectKey(`${tsMs}-0`, `${tsMs + 50}-1`)).toBe(chunk.key);

    const lines = gunzipSync(chunk.body).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].stream_id).toBe(`${tsMs}-0`);
    expect(lines[1].stream_id).toBe(`${tsMs + 50}-1`);
  });

  it('flushes immediately on size limit and ACKs only after upload succeeds', async () => {
    const uploads: { key: string; body: Buffer }[] = [];
    const e1 = makeEntry('1796652000000-0', 1);
    const e2 = makeEntry('1796652000000-1', 2);
    const s1 = serializeArchiveLine(e1);
    const s2 = serializeArchiveLine(e2);

    const acc = new ChunkAccumulator<StreamArchiveEntry>(s1.byteLength + s2.byteLength, 300_000, async (batch) => {
      await flushChunkEntries(batch, {
        uploadGzipChunk: async (key, body) => {
          uploads.push({ key, body });
        }
      });
    });

    await acc.enqueue([
      { item: e1, byteLength: s1.byteLength },
      { item: e2, byteLength: s2.byteLength }
    ]);

    expect(uploads).toHaveLength(1);
    expect(uploads[0].key).toBe('2026/12/07/14/1796652000000-0_1796652000000-1.jsonl.gz');
    expect(mockXack).toHaveBeenCalledTimes(1);
    expect(mockXack).toHaveBeenCalledWith('stream:logs:raw', 'group:archiver', '1796652000000-0', '1796652000000-1');
  });

  it('flushes partial chunk on timer and does not XACK when S3 upload fails', async () => {
    vi.useFakeTimers();
    const e1 = makeEntry('1796652000000-0', 1);
    const s1 = serializeArchiveLine(e1);

    let shouldFail = true;
    const keys: string[] = [];

    const acc = new ChunkAccumulator<StreamArchiveEntry>(1_000_000, 100, async (batch) => {
      await flushChunkEntries(batch, {
        uploadGzipChunk: async (key) => {
          keys.push(key);
          if (shouldFail) throw new Error('ECONNREFUSED minio:9000');
        }
      });
    });

    await acc.enqueue([{ item: e1, byteLength: s1.byteLength }]);
    expect(keys).toHaveLength(0);

    vi.advanceTimersByTime(110);
    await expect(acc.waitIfFlushing()).rejects.toThrow('ECONNREFUSED minio:9000');

    expect(keys).toHaveLength(1);
    expect(mockXack).not.toHaveBeenCalled();

    shouldFail = false;
    await acc.enqueue([{ item: e1, byteLength: s1.byteLength }]);
    await acc.flushAndClose();
    expect(mockXack).toHaveBeenCalledTimes(1);
  });

  it('recovers idle entries via janitor without mixing or duplicating keys', async () => {
    const uploads: string[] = [];
    mockAutoclaim.mockResolvedValueOnce([
      '0-0',
      [
        ['1796652000000-0', ['id', 'a1', 'service_name', 's', 'environment', 'p', 'hostname', 'h', 'raw', 'r1', 'received_at', 't']],
        ['1796652000000-1', null]
      ]
    ]);

    const janitor = new ArchiverJanitorService({
      uploadGzipChunk: async (key) => {
        uploads.push(key);
      }
    });

    const res = await janitor.runOnce();
    expect(res).toEqual({ recoveredEntries: 1, uploadedChunks: 1 });
    expect(uploads).toEqual(['2026/12/07/14/1796652000000-0_1796652000000-0.jsonl.gz']);
    expect(mockXack).toHaveBeenCalledTimes(2); // 1 for trimmed null + 1 for uploaded entry
  });

  it('computes XTRIM MINID watermark strictly from the slowest consumer group', () => {
    // Parsers caught up to 500-0, archiver still has an unacked pending entry at 120-0
    expect(
      computeSafeTrimMinId(
        [
          { name: 'group:parsers', lastDeliveredId: '500-0', oldestPendingId: null },
          { name: 'group:archiver', lastDeliveredId: '400-0', oldestPendingId: '120-0' }
        ],
        ['group:parsers', 'group:archiver']
      )
    ).toBe('120-0');

    // Never trim if a required consumer group has not registered yet
    expect(
      computeSafeTrimMinId(
        [{ name: 'group:parsers', lastDeliveredId: '500-0', oldestPendingId: null }],
        ['group:parsers', 'group:archiver']
      )
    ).toBeNull();
  });
});
