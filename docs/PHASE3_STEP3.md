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
  * **Watermark-Safe Stream Retention ([`stream-trim.ts`](../services/archiver/src/lib/stream-trim.ts), [`stream.ts`](../services/archiver/src/lib/stream.ts)):** Removed `XADD ... MAXLEN` from [`producer.service.ts`](../apps/ingest-api/src/services/producer.service.ts) so ingestion never silently drops unarchived entries. Stream reclamation is handled exclusively by `safeTrimConsumedStreamEntries()` in `ArchiverJanitorService`, which computes the minimum safe watermark `(oldestPendingId ?? lastDeliveredId)` across `group:parsers` and `group:archiver` and runs `XTRIM stream:logs:raw MINID ~ <safeMinId>`.
  * **Overwrite-Safe S3 Keys & Boundary-Change Caveat:** Keys use `<firstStreamId>_<lastStreamId>.jsonl.gz`, preventing duplicates when retries reclaim the exact same chunk boundaries (verified across all `test:phase3:archiver` crash tests). If `ARCHIVER_CHUNK_MAX_BYTES` changes between retries, reclaimed entries split into smaller range keys and cold-tier readers deduplicate by Redis Stream ID (`id`) embedded in each JSONL line.
* **Multi-Group Backpressure & Atomic `MULTI/EXEC` on OOM ([`stream-info.ts`](../apps/ingest-api/src/lib/stream-info.ts), [`producer.service.ts`](../apps/ingest-api/src/services/producer.service.ts), [`ingest.controller.ts`](../apps/ingest-api/src/controllers/ingest.controller.ts)):**
  * Enforces `STREAM_MAX_BACKLOG` across the **highest** backlog of `group:parsers` and `group:archiver`.
  * `produceBatch` wraps all `XADD` calls in `redis.multi()` (`MULTI/EXEC`) and maps Redis `noeviction` `OOM` / `EXECABORT` rejections cleanly to HTTP `503` with `Retry-After` so batches never write partial entries.

---

## 2. Unit Tests (Vitest)

* `@logpulse/ingest-api` (**`9/9`** passed): includes multi-group `503` backpressure and Redis `noeviction` `OOM` / `EXECABORT` `503` rejection ([`backpressure.test.ts`](../apps/ingest-api/src/__tests__/backpressure.test.ts)).
* `@logpulse/archiver` (**`5/5`** passed in [`archiver.test.ts`](../services/archiver/src/__tests__/archiver.test.ts)).
* `@logpulse/parser-workers` (**`23/23`** passed, including `recovery.service.ts` permanent `dataFailures` gating).

---

## 3. Containerized Live Verification (`pnpm test:phase3:archiver`, `pnpm test:phase3:redis`, `pnpm test:phase3:oom`)

Run with [`scripts/test-step3-archiver.ts`](../scripts/test-step3-archiver.ts), [`scripts/test-redis-restart.ts`](../scripts/test-redis-restart.ts), and [`scripts/test-redis-oom-atomic.ts`](../scripts/test-redis-oom-atomic.ts) against containerized `ingest-api`, `parser-worker`, `archiver`, `redis`, `postgres`, and `minio`:

| Scenario | Failure / Fault Injected | State Mid-Fault | Final Group State | Output / S3 Recovery | Entries Archived / Unique | Missing / Duplicate |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| **Mid-chunk crash** | `docker kill` after buffering before upload (`chunkMaxBytes=500000`, `interval=10s`) | `pending=1,000`, `objects=0` | `pending=0`, `lag=0` | `6` (`346,854` -> `32,265` B) | **`1,000 / 1,000`** | **`0 / 0`** |
| **Post-upload / pre-`XACK` fault** | `ARCHIVER_TEST_FAULT_AFTER_UPLOAD_BEFORE_XACK=true` exits (`code 1`) after Chunk 1 upload | `objects=1`, `pending=250` | `pending=0`, `lag=0` | `7` (`346,914` -> `32,826` B) | **`1,000 / 1,000`** | **`0 / 0`** |
| **MinIO outage & multi-group `503`** | `docker stop logpulse-minio` (`1,000` logs ingested, `STREAM_MAX_BACKLOG=500`), probe API, `docker start` | `group:parsers`: `0/0`; `group:archiver`: `pending=206`, `lag=794`; API returned **`503`** (`backlog=1,000`, `limit=500`); `1` retry warning | `pending=0`, `lag=0` | `12` (`346,762` -> `35,946` B) | **`1,000 / 1,000`** | **`0 / 0`** |
| **Redis `SIGKILL` & AOF restart** | `500` logs ingested -> wait `1.5s` (`appendfsync everysec`) -> `docker kill -s KILL logpulse-redis` -> `docker start` | `xlenBeforeSigkill=500` -> `xlenAfterRestart=500` | `pending=0`, `lag=0` | Postgres=`500`, MinIO=`500` | **`500 / 500`** | **`0 / 0`** |
| **Redis out of memory (`MULTI/EXEC`)** | `CONFIG SET maxmemory 1374928` (`used_memory + 32 KiB`), send `400`-log batch, then raise `maxmemory` and retry | `503 Retry-After: 5`, `xlenBefore=0`, `xlenAfterRejected=0` | `pending=0`, `lag=0` | `retryStatus=202`, `xlenAfterRetry=400`, Postgres=`400` | `n/a` (parser test) | **`0 / 0`** |

* Every entry in all three `1,000`-log runs appeared in **exactly one** archived chunk (`0` missing, `0` duplicated); at ~10:1 gzip compression (`346.8 KB` raw -> `32–36 KB`), capping uncompressed chunks at `1 MiB` produces small `~100 KB` objects in MinIO.
* Redis `appendfsync everysec` recovers process `SIGKILL` cleanly (`500/500`), leaving up to a `~1 s` flush window on sudden OS/power loss.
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
