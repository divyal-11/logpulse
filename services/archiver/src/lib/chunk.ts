import { gzipSync } from 'node:zlib';
import { compareStreamIds, type StreamArchiveEntry } from './stream.js';

export interface EncodedChunk {
  key: string;
  body: Buffer;
  firstStreamId: string;
  lastStreamId: string;
  entryCount: number;
  uncompressedBytes: number;
}

export function serializeArchiveLine(entry: StreamArchiveEntry): { line: string; byteLength: number } {
  const line = JSON.stringify({
    stream_id: entry.streamId,
    id: entry.id,
    service_name: entry.service_name,
    environment: entry.environment,
    hostname: entry.hostname,
    raw: entry.raw,
    received_at: entry.received_at
  }) + '\n';
  return { line, byteLength: Buffer.byteLength(line, 'utf8') };
}

/**
 * Derives a deterministic S3 object key from the first entry's Redis Stream ID UTC timestamp
 * and the inclusive first/last stream IDs, so retries overwrite rather than duplicate.
 */
export function buildChunkObjectKey(firstStreamId: string, lastStreamId: string): string {
  const epochMs = Number(firstStreamId.split('-')[0]);
  const d = Number.isFinite(epochMs) && epochMs > 0 ? new Date(epochMs) : new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}/${hh}/${firstStreamId}_${lastStreamId}.jsonl.gz`;
}

export function buildGzipChunk(entries: StreamArchiveEntry[]): EncodedChunk {
  if (entries.length === 0) {
    throw new Error('Cannot build gzip chunk from empty entries array');
  }

  const ordered = [...entries].sort((a, b) => compareStreamIds(a.streamId, b.streamId));
  const payload = ordered.map((e) => serializeArchiveLine(e).line).join('');
  const uncompressed = Buffer.from(payload, 'utf8');
  const body = gzipSync(uncompressed);
  const firstStreamId = ordered[0].streamId;
  const lastStreamId = ordered[ordered.length - 1].streamId;

  return {
    key: buildChunkObjectKey(firstStreamId, lastStreamId),
    body,
    firstStreamId,
    lastStreamId,
    entryCount: ordered.length,
    uncompressedBytes: uncompressed.length
  };
}
