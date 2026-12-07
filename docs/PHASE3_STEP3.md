# Phase 3 Step 3 — Cold Archive (`services/archiver` & MinIO)

Measured on **2026-12-07** in the containerized Compose stack (`logpulse_logpulse-net` bridge network) using MinIO (`pgsty/minio:RELEASE.2026-08-04T00-00-00Z`) and `@aws-sdk/client-s3`.

---

## 1. Architecture & Guarantees

* **Independent Consumer Group ([`packages/schema/src/stream.ts`](../packages/schema/src/stream.ts)):**
  * Added `REDIS_KEYS.CONSUMER_GROUP_ARCHIVER = 'group:archiver'` reading from `stream:logs:raw` alongside `group:parsers`.
  * Every raw log ingested into Redis is archived independently of PostgreSQL parsing and normalization.
* **Configurable S3 / Gzip Chunk Archiver (`services/archiver`):**
  * Uses **`@aws-sdk/client-s3`** ([`s3.ts`](../services/archiver/src/lib/s3.ts)) with configurable `S3_ENDPOINT`, `S3_REGION`, `MINIO_BUCKET_NAME` (`logpulse-cold-archive`), and credentials (`forcePathStyle: true` for MinIO compatibility).
  * [`ChunkAccumulator`](../services/archiver/src/services/chunk-accumulator.service.ts) flushes when buffered JSONL bytes hit **`ARCHIVER_CHUNK_MAX_BYTES`** (default `1,048,576` = `1 MiB`) OR **`ARCHIVER_FLUSH_INTERVAL_MS`** (default `300,000` ms = `5 minutes`), with `ARCHIVER_BLOCK_MS` clamped `<= flushIntervalMs`.
  * **Deterministic Overwrite-Safe Object Keys ([`chunk.ts`](../services/archiver/src/lib/chunk.ts)):** Keys use the UTC date/hour derived from the first entry's Redis Stream ID plus inclusive first/last stream IDs (`YYYY/MM/DD/HH/<firstStreamId>_<lastStreamId>.jsonl.gz`). Reclaiming and re-uploading a chunk after a post-upload crash overwrites the exact same object key rather than creating duplicates.
  * **Ack After Upload Only ([`chunk-uploader.service.ts`](../services/archiver/src/services/chunk-uploader.service.ts)):** Calls `XACK` only after `PutObjectCommand` resolves. Transient S3 failures trigger exponential backoff retries while pausing reads ([`archiver-worker.service.ts`](../services/archiver/src/services/archiver-worker.service.ts)).
  * **Idle Recovery ([`archiver-janitor.service.ts`](../services/archiver/src/services/archiver-janitor.service.ts)):** `ArchiverJanitorService` reclaims idle PEL entries (`XAUTOCLAIM`, default `ARCHIVER_JANITOR_MIN_IDLE_MS = flushIntervalMs + 120,000` = `420,000` ms so open `5`-minute chunks are never stolen early) and slices reclaimed entries up to `ARCHIVER_CHUNK_MAX_BYTES` without merging them into live unread reads.
  * **Watermark-Safe Stream Retention ([`stream-trim.ts`](../services/archiver/src/lib/stream-trim.ts), [`stream.ts`](../services/archiver/src/lib/stream.ts)):** At the end of each janitor pass, `safeTrimConsumedStreamEntries()` queries `XINFO GROUPS` and `XPENDING` across all required groups (`group:parsers` and `group:archiver`), computes the minimum safe watermark `(oldestPendingId ?? lastDeliveredId)`, and runs `XTRIM stream:logs:raw MINID ~ <safeMinId>` strictly below the slowest consumer group so an ahead group cannot trigger deletion of unarchived entries.
* **Multi-Group Backpressure ([`stream-info.ts`](../apps/ingest-api/src/lib/stream-info.ts)):**
  * Updated `fetchGroupBacklog()` in `@logpulse/ingest-api` to compute `lag + pending` across **both `group:parsers` and `group:archiver`** and enforce `STREAM_MAX_BACKLOG` against the **highest** of the two.
  * *Why:* Both groups consume independently from `stream:logs:raw`. If `group:parsers` stays caught up while `group:archiver` falls behind (for example during an object-store outage), Redis `MAXLEN` trimming or memory eviction would drop raw logs before cold archiving unless backpressure and watermark trimming protect the slowest consumer group.

---

## 2. Unit Tests (Vitest)

* `@logpulse/ingest-api` (**`7/7`** passed): includes the multi-group test confirming `POST /api/v1/ingest` returns `503` when `group:parsers` lag is `10` and `group:archiver` backlog exceeds `STREAM_MAX_BACKLOG` ([`backpressure.test.ts`](../apps/ingest-api/src/__tests__/backpressure.test.ts)).
* `@logpulse/archiver` (**`5/5`** passed in [`archiver.test.ts`](../services/archiver/src/__tests__/archiver.test.ts)): deterministic UTC date/hour S3 key + valid gzip JSONL round-trip, byte-size flush + post-upload `XACK`, timer flush + no `XACK` when S3 fails, `ArchiverJanitorService` `XAUTOCLAIM` recovery, and `computeSafeTrimMinId` watermark calculation bounded by the slowest consumer group.
* `@logpulse/parser-workers` (**`22/22`** passed).

---

## 3. Containerized Live Verification (`pnpm test:phase3:archiver`)

Run with [`scripts/test-step3-archiver.ts`](../scripts/test-step3-archiver.ts) against containerized `ingest-api`, `parser-worker`, `archiver`, `redis`, `postgres`, and `minio`. For every scenario, all `.jsonl.gz` objects in `logpulse-cold-archive` were downloaded, decompressed, and checked line-by-line against `XRANGE stream:logs:raw - +`.

| Scenario | Failure / Fault Injected | State Mid-Fault | Final Group State (`group:archiver`) | S3 Objects (`totalRawBytes` -> `totalGzBytes`) | Entries Archived / Unique | Missing / Duplicate |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| **Mid-chunk crash** | `docker kill` after buffering before upload (`chunkMaxBytes=500000`, `interval=10s`) | `pending=1,000`, `objects=0` | `pending=0`, `lag=0` | `6` (`346,762` -> `32,256` B) | **`1,000 / 1,000`** | **`0 / 0`** |
| **Post-upload / pre-`XACK` fault** | `ARCHIVER_TEST_FAULT_AFTER_UPLOAD_BEFORE_XACK=true` exits (`code 1`) after Chunk 1 upload | `objects=1`, `pending=250` | `pending=0`, `lag=0` | `7` (`346,905` -> `32,823` B) | **`1,000 / 1,000`** | **`0 / 0`** |
| **MinIO outage & multi-group `503`** | `docker stop logpulse-minio` (`1,000` logs ingested, `STREAM_MAX_BACKLOG=500`), probe API, `docker start` | `group:parsers`: `0/0`; `group:archiver`: `pending=159`, `lag=841`; API returned **`503`** (`backlog=1,000`, `limit=500`); `1` retry warning | `pending=0`, `lag=0` | `12` (`346,721` -> `35,947` B) | **`1,000 / 1,000`** | **`0 / 0`** |

* Every entry in all three `1,000`-log runs appeared in **exactly one** archived chunk (`0` missing, `0` duplicated).
* Sample archived object key verified: `2026/12/07/18/1796668326558-0_1796668326560-30.jsonl.gz`.

---

## 4. Reproduction Steps

```powershell
# 1. Build & typecheck all workspace packages and run unit tests
pnpm -r run build; pnpm -r run typecheck
pnpm --filter @logpulse/ingest-api test; pnpm --filter @logpulse/parser-workers test; pnpm --filter @logpulse/archiver test

# 2. Build service images and run containerized Step 3 archiver tests
docker compose build ingest-api archiver
pnpm test:phase3:archiver
```
