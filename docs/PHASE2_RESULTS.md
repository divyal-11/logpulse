# Phase 2 Live Failure & Benchmark Results

Verified end-to-end on **2026-12-07** against live Docker containers (**PostgreSQL 16 Alpine** and **Redis 7 Alpine**) with zero mocks.

---

## 1. Machine & Environment Specs

| Component | Measured Value |
| :--- | :--- |
| **OS** | Microsoft Windows 11 Home Single Language (`10.0.22631`) |
| **CPU** | 11th Gen Intel(R) Core(TM) i9-11900H @ 2.50GHz (8 Cores / 16 Logical Processors) |
| **RAM** | 16.0 GB (`16,857,210,880` bytes) |
| **Node.js / pnpm** | Node `v24.16.0` / pnpm `11.13.1` |
| **Docker** | Docker `29.4.0` / Docker Compose `v5.1.1` |
| **Containers** | `postgres:16-alpine` (`logpulse-postgres`), `redis:7-alpine` (`logpulse-redis`) |

> **Infrastructure Note:** During setup, `minio/mc:latest` in `docker-compose.yml` returned `pull access denied` from Docker Hub, so Phase 2 live tests were executed using `docker compose up -d postgres redis` (the two services Phase 2 depends on; MinIO cold archiving is Phase 3).

---

## 2. How to Reproduce (Windows PowerShell)

Start PostgreSQL 16 and Redis 7, build the workspace, and run each test script:

```powershell
# 1. Start fresh Postgres 16 + Redis 7 containers
docker compose down -v
docker compose up -d postgres redis

# 2. Build all workspace packages
pnpm -r run build

# 3. Run the 4 live failure tests and the benchmark
pnpm test:phase2:kill
pnpm test:phase2:dlq
pnpm test:phase2:pg
pnpm test:phase2:backpressure
pnpm bench:phase2
```

*(Note: Scripts automatically truncate `logs_normalized` and reset `stream:logs:raw` / `stream:logs:dead-letter` between runs, and override `INGEST_API_PORT` to `4011–4015` to avoid colliding with any local dev server.)*

---

## 3. Measured Failure Test Results

### Test 1: Hard Worker Kill Mid-Batch (`pnpm test:phase2:kill`)
* **Setup:** Queued `5,000` JSON logs (`25 × 200`). Started Worker A (`WORKER_BATCH_SIZE=25`, `JANITOR_INTERVAL_MS=60000`), killed it hard via `taskkill /F /T /PID` once `XPENDING > 0`, then started Worker B (`JANITOR_INTERVAL_MS=1000`, `JANITOR_MIN_IDLE_MS=2000`).
* **Measured Output:**
  * `dbAfterKill`: `400`
  * `pendingAfterKill`: `25`
  * `finalDbTotal`: `5000`
  * `distinctEvents`: `5000` (exact-once, zero duplicates)
  * `finalPending`: `0`
  * `dlqLen`: `0`

### Test 2: Malformed Lines → Dead-Letter Stream (`pnpm test:phase2:dlq`)
* **Setup:** Sent a mixed batch of `3` valid logs (JSON, RFC 5424 Syslog, Nginx) and `2` malformed lines.
* **Measured Output:**
  * `dbCount`: `3`
  * `pending`: `0` (malformed entries acknowledged on main stream after DLQ write)
  * `dlqCount`: `2` (both stored in `stream:logs:dead-letter` with `reason: "unparseable_format"`, `delivery_attempts: "1"`, and original `raw` text preserved)

### Test 3: PostgreSQL Container Stop & Restart Mid-Stream (`pnpm test:phase2:pg`)
* **Setup:** Streamed `500` logs (`10 × 50`, 250ms apart) while running `docker stop logpulse-postgres` after batch 3, waiting ~3s, and running `docker start logpulse-postgres`.
* **Measured Output:**
  * `expected`: `500`
  * `total`: `500`
  * `distinctEvents`: `500` (zero logs lost, zero duplicates)
  * `dlqLen`: `0` (empty dead-letter stream)
  * `pending`: `0`
  * `workerTransientLogs`: `3` (exponential backoff warnings logged cleanly without batch splitting)

### Test 4: Worker Outage Flood → `503 + Retry-After` → Auto-Recovery (`pnpm test:phase2:backpressure`)
* **Setup:** Stopped all workers and ran Ingest API with `STREAM_MAX_BACKLOG=500`, `BACKPRESSURE_RETRY_AFTER_SECONDS=5`, `INGEST_RATE_LIMIT_PER_MINUTE=1000000`. Flooded batches of `100` logs until rejected, then started `1` worker (`WORKER_BATCH_SIZE=100`).
* **Measured Output:**
  * Backpressure Trigger: HTTP `503`, `Retry-After: 5`, JSON `{ "error": "Service Unavailable: stream backlog exceeded", "backlog": 600, "limit": 500 }`
  * `recovered202`: `true` (API resumed accepting `202` automatically once worker drained below limit)
  * `acceptedLogs`: `601`
  * `dbCount`: `601`

---

## 4. Measured Benchmark Results (`pnpm bench:phase2`)

* **Workload:** `10,000` mixed-format logs (`50` requests × `200` logs/batch, HTTP concurrency `5`), followed by `2` parser workers (`WORKER_BATCH_SIZE=100`) draining the queued backlog from Redis → PostgreSQL.
* **Measured Numbers:**

| Metric | Measured Value |
| :--- | :--- |
| **Log Count** | `10,000` (`0` rejected by 503/429) |
| **Ingest Batch Size / Concurrency** | `200` logs/request, `5` concurrent callers |
| **Ingest API Duration** | `0.137 s` |
| **Ingest API Throughput** | `72,910 logs/sec` |
| **Ingest HTTP Latency (p50)** | `10.58 ms` |
| **Ingest HTTP Latency (p95)** | `32.79 ms` |
| **Ingest HTTP Latency (p99)** | `33.94 ms` |
| **Worker Count / Worker Batch Size** | `2` workers / `100` logs/batch |
| **Backlog Drain Time (Redis → Postgres)** | `3.068 s` |
| **Worker Drain Throughput** | `3,259 logs/sec` |
| **Final Postgres `logs_normalized` Count** | `10,000` (`dlqCount: 0`) |
