# Phase 3 Step 0 — Baseline & MinIO Setup Verification

Measured on **2026-12-07** against live Docker containers (**PostgreSQL 16 Alpine**, **Redis 7 Alpine**, and **MinIO**) prior to Phase 3 micro-batching optimizations.

> **Important Measurement Caveat (Windows Host Port Forward vs. Compose Network):**  
> The initial host-side baseline (Section 5 below) ran parser workers on the Windows host through Docker Desktop's Windows-to-WSL2 port forward (`localhost:5432`), which adds a ~48 ms stall on `16–65 KB` Postgres wire payloads (see [`PHASE3_STEP1.md`](./PHASE3_STEP1.md)). Those host-side throughput figures were distorted by that port-forward stall (kept below for reference; correctness is unaffected). **Section 4 is the clean Compose-network baseline** (containerized `ingest-api`, `parser-worker`, and `replay` all communicating directly over `logpulse_logpulse-net`).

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

## 2. Containerized Pipeline & Machine Specs

* **Dockerfiles Added:** [`apps/ingest-api/Dockerfile`](../apps/ingest-api/Dockerfile), [`services/parser-workers/Dockerfile`](../services/parser-workers/Dockerfile), [`scripts/Dockerfile.replay`](../scripts/Dockerfile.replay).
* **Compose Scaling:** `parser-worker` has no fixed `container_name`, allowing horizontal scaling via `docker compose up -d --scale parser-worker=N`.

| Component | Measured Value |
| :--- | :--- |
| **OS** | Microsoft Windows 11 Home Single Language (`10.0.22631`) |
| **CPU** | 11th Gen Intel(R) Core(TM) i9-11900H @ 2.50GHz (8 Cores / 16 Logical Processors) |
| **RAM** | 16.0 GB (`16,857,210,880` bytes) |
| **Node.js / pnpm** | Node `v24.16.0` host / `node:22-alpine` (`v22.23.5`) in containers / pnpm `11.13.1` |
| **Docker** | Docker `29.4.0` / Docker Compose `v5.1.1` |
| **Existing Sink** | Drizzle multi-row `.values(...)` with `ON CONFLICT (event_id, timestamp) DO NOTHING` (no accumulator or `UNNEST`) |

---

## 3. How to Reproduce (Clean Compose Network)

```powershell
# 1. Build all service containers (ingest-api, parser-worker, replay)
docker compose build ingest-api parser-worker replay

# 2. Run the 18-run baseline (WORKER_BATCH_SIZE=50 and 500 across 1, 2, 4 workers × 3 rounds)
pnpm bench:phase3:baseline
```

Script: [`scripts/benchmark-phase3-baseline.ts`](../scripts/benchmark-phase3-baseline.ts).  
Each run stops workers, resets Postgres + Redis, runs the `replay` container inside `logpulse_logpulse-net` (`200,000` mixed-format logs into `http://ingest-api:4000/api/v1/ingest`), pre-creates and starts `N` scaled `parser-worker` containers (`WORKER_LOG_TIMINGS=true`), and measures until `logs_normalized = 200,000` and `XPENDING = 0`.

---

## 4. Clean Compose-Network Baseline (`200,000` Logs, `3` Runs Each)

### 4.1 `WORKER_BATCH_SIZE=50` (Phase 2 Default)

| Workers | Drain Time `min` / **`med`** / `max` | Throughput `min` / **`med`** / `max` | Median Parse (`%`) | Median Postgres Insert (`%`) | Median Redis `XACK` (`%`) |
| :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `29.985` / **`30.416`** / `30.764` s | `6,501` / **`6,575`** / `6,670` logs/s | `1,132.0 ms` (`4.3%`) | **`24,000.4 ms` (`89.6%`)** | `1,638.4 ms` (`6.1%`) |
| **2** | `33.651` / **`39.123`** / `45.029` s | `4,442` / **`5,112`** / `5,943` logs/s | `1,368.8 ms` (`2.1%`) | **`68,344.7 ms` (`94.0%`)** | `2,903.6 ms` (`4.0%`) |
| **4** | `11.885` / **`12.500`** / `17.144` s | `11,666` / **`16,000`** / `16,828` logs/s | `1,683.6 ms` (`4.4%`) | **`35,547.6 ms` (`88.5%`)** | `3,042.8 ms` (`7.1%`) |

### 4.2 `WORKER_BATCH_SIZE=500` (Control: Batching Only, No Accumulator or `UNNEST`)

| Workers | Drain Time `min` / **`med`** / `max` | Throughput `min` / **`med`** / `max` | Median Parse (`%`) | Median Postgres Insert (`%`) | Median Redis `XACK` (`%`) |
| :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `24.173` / **`24.733`** / `35.374` s | `5,654` / **`8,086`** / `8,274` logs/s | `993.9 ms` (`4.6%`) | **`20,233.7 ms` (`92.8%`)** | `562.6 ms` (`2.6%`) |
| **2** | `13.273` / **`23.165`** / `23.966` s | `8,345` / **`8,634`** / `15,068` logs/s | `1,127.6 ms` (`2.6%`) | **`40,073.9 ms` (`95.2%`)** | `708.4 ms` (`2.1%`) |
| **4** | `8.851` / **`9.272`** / `11.409` s | `17,530` / **`21,570`** / `22,596` logs/s | `1,486.1 ms` (`5.3%`) | **`26,469.8 ms` (`91.9%`)** | `810.2 ms` (`2.9%`) |

*(Note: Stage totals above sum active stage milliseconds across all `N` workers in each run; wall-clock `Drain Time` is overall elapsed time until all `200,000` rows are committed and `XACK`ed. Even without the Windows port-forward stall, PostgreSQL inserts still account for **88.5%–95.2%** of worker execution time.)*

---

## 5. Historical Host-Run Baseline (Distorted by Windows Port Forward — Kept for Reference)

Measured earlier from Windows host (`WORKER_BATCH_SIZE=50` via `localhost:5432` port forward, hitting the ~48 ms payload stall):

| Workers | Batch Size | Drain Time | Throughput | Parse (`%`) | Postgres Insert (`%`) | Redis `XACK` (`%`) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `50` | `217.311 s` | `920 logs/sec` | `1,327.9 ms` (`0.6%`) | `205,078.1 ms` (`96.4%`) | `6,365.0 ms` (`3.0%`) |
| **2** | `50` | `127.094 s` | `1,574 logs/sec` | `1,401.4 ms` (`0.6%`) | `241,649.4 ms` (`96.7%`) | `6,755.3 ms` (`2.7%`) |
| **4** | `50` | `53.101 s` | `3,766 logs/sec` | `1,279.7 ms` (`0.6%`) | `202,049.0 ms` (`97.0%`) | `5,017.2 ms` (`2.4%`) |
