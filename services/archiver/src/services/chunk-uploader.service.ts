import { archiverConfig } from '../config/env.js';
import { buildGzipChunk, type EncodedChunk } from '../lib/chunk.js';
import type { ArchiveUploader } from '../lib/s3.js';
import { ackArchiverMessages, type StreamArchiveEntry } from '../lib/stream.js';

export async function flushChunkEntries(
  entries: StreamArchiveEntry[],
  uploader: ArchiveUploader
): Promise<EncodedChunk | null> {
  if (entries.length === 0) return null;

  const chunk = buildGzipChunk(entries);
  await uploader.uploadGzipChunk(chunk.key, chunk.body);

  // TEST-ONLY FAULT HOOK: abort process strictly after S3 PutObject succeeds and before Redis XACK.
  if (archiverConfig.testFaultAfterUploadBeforeAck) {
    console.error(
      `[ARCHIVER TEST FAULT] Exiting immediately after S3 upload (key=${chunk.key}, entries=${chunk.entryCount}) and before XACK`
    );
    process.exit(1);
  }

  await ackArchiverMessages(entries.map((e) => e.streamId));
  console.log(
    `[Archiver] Uploaded ${chunk.key} entries=${chunk.entryCount} rawBytes=${chunk.uncompressedBytes} gzBytes=${chunk.body.length}`
  );
  return chunk;
}
