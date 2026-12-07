# Phase 3 Step 0 — Baseline & MinIO Setup Verification

Measured on **2026-12-07** against live Docker containers (**PostgreSQL 16 Alpine**, **Redis 7 Alpine**, and **MinIO**) prior to Phase 3 micro-batching optimizations.

---

## 1. MinIO Docker Fix

### Why `minio/mc:latest` Failed
The official `minio/minio:latest` and `minio/mc:latest` images (as well as `quay.io/minio/minio:latest` and `quay.io/minio/mc:latest`) failed to pull in this environment (`pull access denied` / `401 Unauthorized`).

### Fix Applied
Updated [`docker-compose.yml`](../docker-compose.yml) and [`docker/docker-compose.yml`](../docker/docker-compose.yml) to pin tags from a community fork (`pgsty`) for local development:
* **`minio`:** `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`
* **`minio-init`:** `pgsty/mc:RELEASE.2026-11-12T00-00-00Z`

Verified with `docker compose up -d`: `logpulse-minio` started healthy on ports `9000` / `9001` and `logpulse-minio-init` created bucket `logpulse-cold-archive`. The Step 3 archiver service will use `@aws-sdk/client-s3` with a configurable endpoint (not a MinIO-specific SDK).

---

## 2. Machine & Environment Specs

| Component | Measured Value |
| :--- | :--- |
| **OS** | Microsoft Windows 11 Home Single Language (`10.0.22631`) |
| **CPU** | 11th Gen Intel(R) Core(TM) i9-11900H @ 2.50GHz (8 Cores / 16 Logical Processors) |
| **RAM** | 16.0 GB (`16,857,210,880` bytes) |
| **Node.js / pnpm** | Node `v24.16.0` / pnpm `11.13.1` |
| **Docker** | Docker `29.4.0` / Docker Compose `v5.1.1` |
| **Worker Config** | `WORKER_BATCH_SIZE=50` (Phase 2 default), Drizzle multi-row `.values(...)`, `ON CONFLICT (event_id, timestamp) DO NOTHING` |

---

## 3. How to Reproduce (Windows PowerShell)

```powershell
# 1. Start PostgreSQL, Redis, and MinIO
docker compose up -d

# 2. Build all workspace packages
pnpm -r run build

# 3. Run the 200,000-log drain baseline for 1, 2, and 4 workers
pnpm bench:phase3:baseline
```

Script: [`scripts/benchmark-phase3-baseline.ts`](../scripts/benchmark-phase3-baseline.ts).  
Each run resets Postgres + Redis, sets `STREAM_MAX_BACKLOG=250000` and `INGEST_RATE_LIMIT_PER_MINUTE=10000000`, fills `stream:logs:raw` with `200,000` mixed-format logs (`200 × 1,000`, concurrency `5`) while workers are stopped, then starts `N` workers with `WORKER_LOG_TIMINGS=true` and times until `logs_normalized` reaches `200,000` with `XPENDING = 0`.

---

## 4. Measured 200,000-Log Drain Baseline

*(Pre-fill ingest burst across the 3 runs averaged `92,256–111,334 logs/sec` in `1.796–2.168s` with `0` rejected.)*

| Workers | Batch Size | Total Logs | Drain Time | Throughput | Parse Time (`%`) | Postgres Insert (`%`) | Redis `XACK` (`%`) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `50` | `200,000` | `217.311 s` | **`920 logs/sec`** | `1,327.9 ms` (`0.6%`) | **`205,078.1 ms` (`96.4%`)** | `6,365.0 ms` (`3.0%`) |
| **2** | `50` | `200,000` | `127.094 s` | **`1,574 logs/sec`** | `1,401.4 ms` (`0.6%`) | **`241,649.4 ms` (`96.7%`)** | `6,755.3 ms` (`2.7%`) |
| **4** | `50` | `200,000` | `53.101 s` | **`3,766 logs/sec`** | `1,279.7 ms` (`0.6%`) | **`202,049.0 ms` (`97.0%`)** | `5,017.2 ms` (`2.4%`) |

*(Note: Stage totals above sum active stage milliseconds across all `N` workers in each run; wall-clock `Drain Time` is overall elapsed time until all `200,000` rows are committed and `XACK`ed.)*

---

## 5. Key Finding (Why Phase 3 Targets Insert & Batch Size)

Across every run, **96.4%–97.0%** of worker time is spent inside PostgreSQL inserts (`4,000` separate `50`-row Drizzle queries per `200,000` logs), while parsing takes only **0.6%** and Redis `XACK` takes **2.4%–3.0%**. This directly justifies benchmarking `UNNEST` vs. multi-row `VALUES` (Step 1) and scaling up to a `500`-log / `100ms` micro-batch accumulator (Step 2).
