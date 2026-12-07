# Phase 2 Live Failure & Benchmark Results

Verified end-to-end on **2026-12-07** against live Docker containers (**PostgreSQL 16 Alpine** and **Redis 7 Alpine**) with zero mocks.

> **Important Measurement Caveat (Docker Desktop on Windows Port Forward):**  
> All throughput and latency figures below were measured from Node.js processes on the Windows host connecting through Docker Desktop's Windows-to-WSL2 port forward (`localhost:5432`, `localhost:6379`). Subsequent diagnostics (see [`PHASE3_STEP1.md`](./PHASE3_STEP1.md)) proved that this port forward adds a ~48 ms stall on `16–65 KB` Postgres wire payloads. Those host-side latency/throughput figures are distorted by that port-forward overhead (kept below as historical reference; **correctness results—zero lost logs, zero duplicates, dead-lettering, and crash recovery—are unaffected**).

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

> **Infrastructure Note:** During setup, `minio/mc:latest` in `docker-compose.yml` returned `pull access denied` from Docker Hub, so Phase 2 live tests ran using `docker compose up -d postgres redis` (the two services Phase 2 depends on; MinIO cold archiving is Phase 3).

---

## 2. How to Reproduce (Windows PowerShell)

Start PostgreSQL 16 and Redis 7, build the workspace, and run each verification script:

```powershell
# 1. Start fresh Postgres 16 + Redis 7 containers
docker compose down -v
docker compose up -d postgres redis

# 2. Build all workspace packages
pnpm -r run build

# 3. Run all Phase 2 failure tests and the sustained benchmark
pnpm test:phase2:ratelimit
pnpm test:phase2:kill
pnpm test:phase2:dlq
pnpm test:phase2:pg
pnpm test:phase2:backpressure
pnpm bench:phase2
```

*(Scripts automatically reset `logs_normalized` and Redis test streams between runs, and bind the temporary Ingest API to ports `4011–4016`.)*

---

## 3. Rate-Limit Configuration & Live `429` Verification (`pnpm test:phase2:ratelimit`)

### Why the Earlier 10,000-Log Burst Showed `0` Rate-Limit Rejections
In the initial 10,000-log (`0.137s`) burst run, `rejected429` was `0` for **two explicit reasons**:
1. `INGEST_RATE_LIMIT_PER_MINUTE` was overridden to `1,000,000` in the benchmark process environment.
2. `scripts/replay-logs.ts` rotated synthetic `x-forwarded-for` headers across requests (`10.0.0.1`–`10.0.0.50`).

### Live `429` Test on a Single Token (Default Limit)
* **Setup:** Default `INGEST_RATE_LIMIT_PER_MINUTE=5000`, single client IP (`x-forwarded-for: 203.0.113.42`), sending `13` batches × `500` logs (`6,500` logs total).
* **Measured Output:**
  * `accepted202Requests`: `10` (`5,000` logs accepted)
  * `rejected429Requests`: `3` (`1,500` logs rejected)
  * First `429` response body: `{ "error": "Too Many Requests", "retryAfterSeconds": 40 }`

---

## 4. Measured Failure Test Results

### Test 1: Hard Worker Kill Mid-Batch — 5 Consecutive Runs (`pnpm test:phase2:kill`)
* **Setup:** Each run queued `5,000` logs (`25 × 200`), started Worker A (`WORKER_BATCH_SIZE=25`, `JANITOR_INTERVAL_MS=60000`), hard-killed Worker A (`taskkill /F /T /PID`) after `XPENDING > 0`, then started Worker B (`JANITOR_INTERVAL_MS=1000`, `JANITOR_MIN_IDLE_MS=2000`).
* **Measured Runs:**

| Run | DB Before Kill | `XPENDING` After Kill | Final DB Total | Distinct `event_id` | Final `XPENDING` | DLQ | Duration |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `350` | `25` | `5000` | `5000` | `0` | `0` | `5.91s` |
| **2** | `375` | `0` *(worker ACKed right as kill hit)* | `5000` | `5000` | `0` | `0` | `5.89s` |
| **3** | `375` | `25` | `5000` | `5000` | `0` | `0` | `5.75s` |
| **4** | `325` | `25` | `5000` | `5000` | `0` | `0` | `5.83s` |
| **5** | `400` | `25` | `5000` | `5000` | `0` | `0` | `5.90s` |

### Test 2: Malformed Lines → Dead-Letter Stream (`pnpm test:phase2:dlq`)
* **Setup:** Sent `3` valid logs (JSON, RFC 5424 Syslog, Nginx) + `2` malformed lines.
* **Measured Output:**
  * `dbCount`: `3` | `pending`: `0` | `dlqCount`: `2`
  * Both malformed lines landed in `stream:logs:dead-letter` with `reason: "unparseable_format"`, `delivery_attempts: "1"`, and original `raw` preserved.

### Test 3: 150-Second PostgreSQL Outage Mid-Stream (`pnpm test:phase2:pg`)
* **Setup:** Started 1 worker with **default** janitor timing (`JANITOR_INTERVAL_MS=30000`, `JANITOR_MIN_IDLE_MS=60000`, `WORKER_BATCH_SIZE=25`). Sent `3` initial batches (`50` logs each), ran `docker stop logpulse-postgres`, kept ingesting `50` logs every `5s` across a **150.9-second** outage (`1,650` logs total), then ran `docker start logpulse-postgres`.
* **Measured Output:**
  * `actualOutageSec`: `150.9 s`
  * `totalSent`: `1,650` | `finalDbTotal`: `1,650` | `distinctEvents`: `1,650` (**0 lost, 0 duplicates**)
  * `dlqLen`: `0` (empty dead-letter stream) | `pending`: `0`
  * `maxDeliveryCountObservedInXpending`: `3` (`reclaimedCountFromMaxDelivery: 2` — messages were reclaimed twice via `XAUTOCLAIM` during the 150.9s outage without being dead-lettered because their failure kind was `transient`)
  * `workerTransientLogs`: `11` (clean exponential backoff retries, zero batch splitting)

### Test 4: Worker Outage Flood → `503 + Retry-After` → Auto-Recovery (`pnpm test:phase2:backpressure`)
* **Setup:** Stopped all workers with `STREAM_MAX_BACKLOG=500`, `BACKPRESSURE_RETRY_AFTER_SECONDS=5`, `INGEST_RATE_LIMIT_PER_MINUTE=1000000`. Flooded `100`-log batches until rejected, then started `1` worker (`WORKER_BATCH_SIZE=100`).
* **Measured Output:**
  * Triggered `503` with `Retry-After: 5` and `{ "error": "Service Unavailable: stream backlog exceeded", "backlog": 600, "limit": 500 }`
  * `recovered202`: `true` | `acceptedLogs`: `601` | `dbCount`: `601`

---

## 5. Phase 2 Sustained Baseline Benchmark (`pnpm bench:phase2`)

* **Configuration:** `INGEST_RATE_LIMIT_PER_MINUTE=10000000`, `STREAM_MAX_BACKLOG=200000` (with rotated `x-forwarded-for` across callers).
* **Workload:** `4,201` HTTP `POST /api/v1/ingest` requests × `50` mixed-format logs/request (`concurrency: 4`, 45ms pacing) = **`210,050` logs** over **`63.443 s`**.
* **Workers:** `4` parser workers (`WORKER_BATCH_SIZE=100`, default janitor `30s`/`60s`).

| Metric | Measured Baseline |
| :--- | :--- |
| **Total Logs Accepted & Stored** | `210,050` (`distinctEvents = 210,050`, `dlqCount = 0`) |
| **HTTP Requests / Batch Size** | `4,201` requests × `50` logs/request (`0` rejected by 503/429) |
| **Workers** | `4` workers (`WORKER_BATCH_SIZE = 100`) |
| **Ingest Window Duration** | `63.443 s` |
| **Tail Drain Time (after last request)** | `0.058 s` *(workers drained concurrently in real time)* |
| **Total End-to-End Duration** | `63.501 s` |
| **Sustained End-to-End Throughput** | **`3,308 logs/sec`** *(accepted → stored in Postgres)* |
| **Ingest API HTTP Latency (p50 / p95 / p99)** | **`4.15 ms` / `7.96 ms` / `14.8 ms`** |

*(Reference burst-ingest capacity from earlier `replay-logs` 10,000-log run: `72,910 logs/sec` into Redis in `0.137s`, `p50=10.58ms`, `p95=32.79ms`, `p99=33.94ms`; 2 workers drained the 10k backlog in `3.068s` = `3,259 logs/sec`.)*
