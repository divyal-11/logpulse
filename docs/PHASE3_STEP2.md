# Phase 3 Step 2 — Micro-Batch Accumulator & `UNNEST` Sink

Measured on **2026-12-07** in the containerized Compose stack (`logpulse_logpulse-net` bridge network, no Windows host port-forward stall). Durability settings (`synchronous_commit`, `fsync`) were left at Postgres defaults, and `log_checkpoints = on` was enabled for all benchmark runs.

---

## 1. Implementation Summary

* **Micro-Batch Accumulator ([`accumulator.service.ts`](../services/parser-workers/src/services/accumulator.service.ts)):**
  * Buffers incoming decoded stream entries up to **`WORKER_FLUSH_SIZE=500`** rows OR **`WORKER_FLUSH_INTERVAL_MS=100`** ms (both configurable).
  * Enforces **`WORKER_BATCH_SIZE >= WORKER_FLUSH_SIZE`** (`500`) and **`WORKER_BLOCK_MS <= WORKER_FLUSH_INTERVAL_MS`** (`100` ms) in [`env.ts`](../services/parser-workers/src/config/env.ts), alongside the accumulator's own timer so partial batches are never held past `~100 ms` on a quiet stream.
  * Keeps **at most one flush in flight** per worker (`activeFlush`) and pauses `XREADGROUP` reads via `waitIfFlushing()` while a flush or transient-error retry is active.
  * Graceful shutdown (`SIGTERM`/`SIGINT`) waits for the read loop, runs `flushAndClose()`, and `XACK`s stored rows before closing connections.
* **`UNNEST` Sink ([`sink.service.ts`](../services/parser-workers/src/services/sink.service.ts)):**
  * Added `PostgresUnnestSink` executing `INSERT INTO logs_normalized (...) SELECT * FROM UNNEST($1::uuid[], ..., $12::jsonb[]) ON CONFLICT (event_id, timestamp) DO NOTHING` on `adminPool` (12 fixed array parameters instead of $12 \times N$ multi-row `VALUES` placeholders).
  * Preserves schema validation before accumulation, data-error batch binary splitting down to single bad rows, 3-strike dead-lettering (`maxDeliveryAttempts = 3`), and transient-error exponential backoff retries.
* **Dedicated Blocking Reader Socket ([`worker.service.ts`](../services/parser-workers/src/services/worker.service.ts)):**
  * `ConsumerWorker` uses a duplicated `ioredis` connection (`readerRedis`) exclusively for `XREADGROUP ... BLOCK`. Keeping `XREADGROUP BLOCK 100` on the shared `redis` singleton stalled `JanitorService` (`XAUTOCLAIM` / `XPENDING`) and `XACK` commands behind `100 ms` block cycles. Isolating the blocking reader socket restored fast idle recovery.
* **Janitor Threshold Safety Check ([`env.ts`](../services/parser-workers/src/config/env.ts), [`backoff.ts`](../services/parser-workers/src/lib/backoff.ts)):**
  * In the 1-worker `(c)` benchmark, active stage time across `200,000` logs (`~400` 500-row batches) had medians of `1,437.7 ms` parse + `12,711.2 ms` insert + `693.5 ms` ack = `14,842.4 ms` total (**`~37.1 ms` per 500-row batch**). Combined with at most `100 ms` timer wait, normal flush latency is **`~137 ms`**, which is **`438x` below** `JANITOR_MIN_IDLE_MS=60000` (and **`876x` below** the `120,000 ms` benchmark setting).
  * Under transient DB failures, backoff is `500–1000 ms`, `1000–2000 ms`, `2000–4000 ms` for the first 3 retries (`~3.5–7 s`), well under `60,000 ms`. During extended outages exceeding `60 s`, entries reclaimed by the janitor remain protected by `JanitorService`'s transient-failure guard (never dead-lettered for DB unavailability).

---

## 2. Unit Tests (Vitest)

All unit tests pass (`6/6` in `@logpulse/ingest-api`, `21/21` in `@logpulse/parser-workers`), including `5/5` new micro-batch accumulator tests in [`accumulator.test.ts`](../services/parser-workers/src/__tests__/accumulator.test.ts):
1. Flushes immediately on reaching batch size (`500` items) with a single `XACK` and DB flush.
2. Flushes partial batches on the `100 ms` timer when no more items arrive.
3. Graceful shutdown (`stop()` / `flushAndClose()`) flushes remaining buffered items before exit.
4. Isolates `1` invalid row inside a `500`-row `UNNEST` batch: stores + `XACK`s `499` valid rows and recovers/retries only the bad entry without losing the batch.
5. Pauses new `XREADGROUP` reads (`waitIfFlushing()`) while retrying a transient Postgres failure during flush.

---

## 3. Interleaved 5-Round Drain Benchmark (`200,000` Logs, `log_checkpoints = on`)

Run with [`scripts/benchmark-phase3-step2.ts`](../scripts/benchmark-phase3-step2.ts) (`pnpm bench:phase3:step2`).  
All services (`ingest-api`, `parser-worker`, `replay`, `postgres`, `redis`) ran inside Docker containers on `logpulse_logpulse-net`. Each round rotated the config execution order across **5 rounds** (`(a)->(b)->(c)`, `(b)->(c)->(a)`, `(c)->(a)->(b)`, `(a)->(c)->(b)`, `(b)->(a)->(c)`) to distribute thermal/checkpoint/autovacuum drift evenly.

### 3.1 Throughput (`logs/sec`), Drain Time, and Checkpoints

| Workers | Config | Throughput `min` / **`med`** / `max` (logs/s) | Drain Time `min` / **`med`** / `max` (s) | Checkpoints per Round (Total) |
| :---: | :--- | :---: | :---: | :---: |
| **1** | **(a)** Phase 2 default (`values`, batch `50`) | `4,704` / **`4,765`** / `6,310` | `31.696` / **`41.977`** / `42.517` | `0, 0, 0, 0, 0` (`0`) |
| **1** | **(b)** Control (`values`, batch `500`) | `4,210` / **`6,197`** / `7,397` | `27.037` / **`32.273`** / `47.510` | `1, 0, 1, 0, 1` (`3`) |
| **1** | **(c)** Accumulator + `UNNEST` (`500` / `100 ms`) | `5,799` / **`10,948`** / `12,868` | `15.543` / **`18.268`** / `34.488` | `0, 1, 1, 1, 1` (`4`) |
| **2** | **(a)** Phase 2 default (`values`, batch `50`) | `4,436` / **`7,818`** / `8,380` | `23.865` / **`25.581`** / `45.087` | `0, 1, 1, 1, 1` (`4`) |
| **2** | **(b)** Control (`values`, batch `500`) | `5,599` / **`7,603`** / `10,758` | `18.591` / **`26.306`** / `35.722` | `0, 0, 0, 1, 0` (`1`) |
| **2** | **(c)** Accumulator + `UNNEST` (`500` / `100 ms`) | `10,952` / **`18,240`** / `19,548` | `10.231` / **`10.965`** / `18.262` | `1, 0, 0, 0, 0` (`1`) |
| **4** | **(a)** Phase 2 default (`values`, batch `50`) | `10,998` / **`11,520`** / `15,838` | `12.628` / **`17.361`** / `18.185` | `0, 0, 0, 0, 0` (`0`) |
| **4** | **(b)** Control (`values`, batch `500`) | `13,503` / **`14,745`** / `17,472` | `11.447` / **`13.564`** / `14.811` | `0, 0, 1, 0, 1` (`2`) |
| **4** | **(c)** Accumulator + `UNNEST` (`500` / `100 ms`) | `8,969` / **`22,474`** / `24,624` | `8.122` / **`8.899`** / `22.299` | `0, 1, 1, 1, 1` (`4`) |

### 3.2 Worker Stage Breakdown (Median Sum Across Workers)

| Workers | Config | Median Parse (`%`) | Median Postgres Insert (`%`) | Median Redis `XACK` (`%`) |
| :---: | :--- | :---: | :---: | :---: |
| **1** | **(a)** `values` batch `50` | `1,485.0 ms` (`4.1%`) | **`32,519.4 ms` (`88.3%`)** | `2,720.9 ms` (`7.6%`) |
| **1** | **(b)** `values` batch `500` | `1,142.7 ms` (`4.5%`) | **`26,687.6 ms` (`93.1%`)** | `699.0 ms` (`2.5%`) |
| **1** | **(c)** Accumulator + `UNNEST` | `1,437.7 ms` (`9.9%`) | **`12,711.2 ms` (`85.7%`)** | `693.5 ms` (`4.5%`) |
| **2** | **(a)** `values` batch `50` | `1,820.2 ms` (`4.3%`) | **`38,371.4 ms` (`88.3%`)** | `3,153.8 ms` (`7.4%`) |
| **2** | **(b)** `values` batch `500` | `1,468.5 ms` (`3.1%`) | **`44,408.3 ms` (`94.9%`)** | `889.8 ms` (`2.0%`) |
| **2** | **(c)** Accumulator + `UNNEST` | `1,693.2 ms` (`10.5%`) | **`13,743.4 ms` (`84.1%`)** | `905.4 ms` (`5.4%`) |
| **4** | **(a)** `values` batch `50` | `2,618.2 ms` (`4.6%`) | **`49,254.8 ms` (`87.7%`)** | `4,291.1 ms` (`7.7%`) |
| **4** | **(b)** `values` batch `500` | `2,157.7 ms` (`5.3%`) | **`40,752.7 ms` (`91.8%`)** | `1,267.5 ms` (`2.9%`) |
| **4** | **(c)** Accumulator + `UNNEST` | `2,383.3 ms` (`10.8%`) | **`19,572.0 ms` (`83.4%`)** | `1,456.6 ms` (`5.8%`) |

### 3.3 Paired Per-Round Ratios (`throughput(c)/throughput(b)` & `throughput(c)/throughput(a)`)

Computed directly from the paired round measurements inside each of the 5 interleaved rounds (`min / med / max` reported below each per-round block):

| Workers | Round | `(a)` (logs/s) | `(b)` (logs/s) | `(c)` (logs/s) | `(c) / (b)` | `(c) / (a)` | `(c)` Checkpoints |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | 1 | `6,310` | `7,397` | `5,799` | `0.78x` | `0.92x` | `0` |
| **1** | 2 | `4,765` | `6,028` | `12,868` | `2.13x` | `2.70x` | `1` |
| **1** | 3 | `4,894` | `4,210` | `10,948` | `2.60x` | `2.24x` | `1` |
| **1** | 4 | `4,758` | `6,197` | `10,528` | `1.70x` | `2.21x` | `1` |
| **1** | 5 | `4,704` | `6,245` | `10,961` | `1.76x` | `2.33x` | `1` |
| **1** | **Summary** | `4,704–6,310` | `4,210–7,397` | `5,799–12,868` | **`0.78x / 1.76x / 2.60x`** | **`0.92x / 2.24x / 2.70x`** | Total `4` |
| **2** | 1 | `4,436` | `5,599` | `19,548` | `3.49x` | `4.41x` | `1` |
| **2** | 2 | `8,380` | `7,088` | `19,548` | `2.76x` | `2.33x` | `0` |
| **2** | 3 | `8,052` | `10,758` | `18,240` | `1.70x` | `2.27x` | `0` |
| **2** | 4 | `7,113` | `7,603` | `17,289` | `2.27x` | `2.43x` | `0` |
| **2** | 5 | `7,818` | `10,222` | `10,952` | `1.07x` | `1.40x` | `0` |
| **2** | **Summary** | `4,436–8,380` | `5,599–10,758` | `10,952–19,548` | **`1.07x / 2.27x / 3.49x`** | **`1.40x / 2.33x / 4.41x`** | Total `1` |
| **4** | 1 | `15,838` | `14,910` | `24,624` | `1.65x` | `1.55x` | `0` |
| **4** | 2 | `11,980` | `17,472` | `10,786` | `0.62x` | `0.90x` | `1` |
| **4** | 3 | `11,109` | `14,745` | `23,866` | `1.62x` | `2.15x` | `1` |
| **4** | 4 | `11,520` | `13,503` | `22,474` | `1.66x` | `1.95x` | `1` |
| **4** | 5 | `10,998` | `14,029` | `8,969` | `0.64x` | `0.82x` | `1` |
| **4** | **Summary** | `10,998–15,838` | `13,503–17,472` | `8,969–24,624` | **`0.62x / 1.62x / 1.66x`** | **`0.82x / 1.55x / 2.15x`** | Total `4` |

### 3.4 Range Overlap & `(c)` vs `(a)` / `(b)` Comparison

| Workers | `(c)` vs `(a)` Range Overlap? | `(c)` vs `(a)` Range (`min–max`, med) | `(c)` vs `(b)` Range Overlap? | `(c)` vs `(b)` Range (`min–max`, med) |
| :---: | :---: | :---: | :---: | :---: |
| **1** | **Yes (overlaps)** — `(c)` min `5,799` < `(a)` max `6,310` | `5,799–12,868` (med `10,948`) vs `4,704–6,310` (med `4,765`) | **Yes (overlaps)** — `(c)` min `5,799` < `(b)` max `7,397` | `5,799–12,868` (med `10,948`) vs `4,210–7,397` (med `6,197`) |
| **2** | **No (real separation)** — `(c)` min `10,952` > `(a)` max `8,380` | `10,952–19,548` (med `18,240`) vs `4,436–8,380` (med `7,818`) | **No (real separation, narrow edge)** — `(c)` min `10,952` > `(b)` max `10,758` | `10,952–19,548` (med `18,240`) vs `5,599–10,758` (med `7,603`) |
| **4** | **Yes (overlaps)** — `(c)` min `8,969` < `(a)` max `15,838` | `8,969–24,624` (med `22,474`) vs `10,998–15,838` (med `11,520`) | **Yes (overlaps)** — `(c)` min `8,969` < `(b)` max `17,472` | `8,969–24,624` (med `22,474`) vs `13,503–17,472` (med `14,745`) |

* **Where ranges separate cleanly:** Only at **2 workers** are `(c)`'s throughput (`10,952–19,548` logs/s, paired ratios `1.07x–3.49x` vs `(b)` and `1.40x–4.41x` vs `(a)`) and drain time (`10.231–18.262 s`) strictly better than both `(a)` (`4,436–8,380` logs/s; `23.865–45.087 s`) and `(b)` (`5,599–10,758` logs/s; `18.591–35.722 s`) with zero range overlap.
* **Where ranges overlap:**
  * At **1 worker**, `(c)` (`5,799–12,868` logs/s, med `10,948`) overlaps `(a)` (`4,704–6,310` logs/s) and `(b)` (`4,210–7,397` logs/s) due to Round 1 (`5,799` logs/s; `0.78x` vs `(b)` and `0.92x` vs `(a)`).
  * At **4 workers**, `(c)` spans **`8,969–24,624` logs/s** (med `22,474`; `8.122–22.299 s`), which overlaps both `(a)` (`10,998–15,838` logs/s; `12.628–18.185 s`) and `(b)` (`13,503–17,472` logs/s; `11.447–14.811 s`). Three rounds were fast (`24,624`, `23,866`, `22,474` logs/s) and two were slow (`10,786` in Round 2, `8,969` in Round 5; paired `(c)/(b)` ratios spanned `0.62x–1.66x`).
  * **Checkpoints:** Correlation not established — `4` of `5` rounds in the 4-worker `(c)` runs recorded a checkpoint (`1` each in Rounds 2, 3, 4, and 5), including fast runs (`23,866` logs/s in Round 3 and `22,474` logs/s in Round 4) as well as slow runs (`10,786` and `8,969` logs/s).

### 3.5 What the Accumulator Contributes vs. What `UNNEST` + Batch Size Contribute (`(b)` vs `(c)`)

1. **What `UNNEST` + batch size `500` contribute (seen in `(b)` vs `(a)` and `(c)` vs `(b)`):**
   * Raising batch size from `50` to `500` alone (`(a)` -> `(b)`) cuts Redis `XACK` round-trips 10x (median `XACK` time drops from `2.72–4.29 s` to `0.70–1.27 s`), though total throughput ranges between `(a)` and `(b)` overlap across all worker counts.
   * Switching the insert statement from multi-row `VALUES` (`6,000` parameters at 500 rows) to `UNNEST` (`12` fixed array parameters) in `(c)` cuts median aggregate Postgres insert time across all worker counts by more than half vs `(b)`: **`26.69 s -> 12.71 s`** (1w), **`44.41 s -> 13.74 s`** (2w), and **`40.75 s -> 19.57 s`** (4w). Because all `200,000` logs are already pre-filled in Redis before workers start in this drain test, `(b)` already reads full `500`-item chunks immediately; therefore the `(b)` -> `(c)` median gain during backlogged drain is driven by `UNNEST`, not read coalescing.
2. **What the `BatchAccumulator` contributes (under live, non-backlogged traffic):**
   * **Coalesces small reads:** Under steady low/medium arrival rates where `XREADGROUP` wakes up with `< 500` logs, the accumulator merges small stream reads up to `500` entries so Postgres still receives full micro-batches.
   * **Bounds tail latency (`~100 ms`):** `XREADGROUP BLOCK 100` + the `100 ms` timer guarantee buffered logs are committed and `XACK`ed within `~100 ms` on a quiet stream.
   * **Single-flight backpressure & graceful drain:** `waitIfFlushing()` prevents accumulating unbounded batches during Postgres slowdowns/retries, and `flushAndClose()` drains partial batches cleanly on `SIGTERM`/`SIGINT`.

---

## 4. Containerized Reliability Tests (New Accumulator + `UNNEST` Sink)

### 4.1 Hard-Kill Recovery (`5` Runs)

Run with [`scripts/test-step2-kill.ts`](../scripts/test-step2-kill.ts) (`pnpm test:phase3:kill`). In each run, Worker A (`WORKER_FLUSH_SIZE=500`, `WORKER_FLUSH_INTERVAL_MS=5000`, `JANITOR_MIN_IDLE_MS=2000`) processes `15,000` logs while `docker kill` terminates it mid-stream (`1,500` stored, `500` pending uncommitted in Redis), and Worker B recovers all entries via `JanitorService` (`minIdle=2s`).

| Run | Sent | DB After Kill | Pending After Kill | Final DB Rows | Distinct Events | Final Pending | DLQ Length | Recovery Time |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `15,000` | `1,500` | `500` | **`15,000`** | **`15,000`** | `0` | `0` | `6.09 s` |
| **2** | `15,000` | `1,500` | `500` | **`15,000`** | **`15,000`** | `0` | `0` | `6.04 s` |
| **3** | `15,000` | `1,500` | `500` | **`15,000`** | **`15,000`** | `0` | `0` | `6.06 s` |
| **4** | `15,000` | `1,500` | `500` | **`15,000`** | **`15,000`** | `0` | `0` | `6.53 s` |
| **5** | `15,000` | `1,500` | `500` | **`15,000`** | **`15,000`** | `0` | `0` | `5.92 s` |

**Result:** **5/5 passed** — `0` lost, `0` duplicates, `0` dead-lettered.

### 4.2 150-Second Postgres Outage Test (Containerized)

Run with [`scripts/test-step2-pg.ts`](../scripts/test-step2-pg.ts) (`pnpm test:phase3:pg`). `logpulse-postgres` was stopped via `docker stop` while ingestion continued into Redis via containerized `ingest-api`, then restarted via `docker start`.

| Metric | Measured Result |
| :--- | :---: |
| **Actual Outage Duration** | **`150.9 s`** |
| **Logs Sent During/Around Outage** | `1,350` |
| **Final Rows Stored (`logs_normalized`)** | **`1,350`** |
| **Distinct `event_id`s** | **`1,350`** |
| **Final `XPENDING` (Unacked)** | **`0`** |
| **Dead-Letter Stream (`stream:logs:dead`)** | **`0`** |
| **Max Delivery Count Observed in `XPENDING`** | `2` (`reclaimedCountFromMaxDelivery = 1`) |
| **Worker Transient-Retry Log Lines** | `10` |

**Result:** Passed with **0 lost, 0 duplicates, and empty dead-letter stream**. Workers backed off cleanly across the `150.9 s` outage without tripping 3-strike quarantine.

### 4.3 Post-Insert / Pre-`XACK` Fault Recovery & `ON CONFLICT DO NOTHING` Skip Check (`5` Runs)

Added a test-only fault hook env flag (`WORKER_TEST_FAULT_AFTER_INSERT_BEFORE_XACK`, default `false`) in [`env.ts`](../services/parser-workers/src/config/env.ts) and [`batch-writer.service.ts`](../services/parser-workers/src/services/batch-writer.service.ts) that calls `process.exit(1)` immediately after `sink.writeBatch` commits and before `ackMessages`. Run with [`scripts/test-step2-fault-xack.ts`](../scripts/test-step2-fault-xack.ts) (`pnpm test:phase3:fault`):
* Worker A runs with `WORKER_TEST_FAULT_AFTER_INSERT_BEFORE_XACK=true` against `1,500` logs in `stream:logs:raw` (`flushSize=500`), commits Batch 1 (`500` rows), and exits before `XACK`.
* Worker B (`JANITOR_MIN_IDLE_MS=2000`, `JANITOR_INTERVAL_MS=500`, fault flag off) drains the remaining `1,000` logs and reclaims the `500` idle pending entries. [`batch-writer.service.ts`](../services/parser-workers/src/services/batch-writer.service.ts) logs `rowsSkippedByOnConflict` from Postgres `rowCount`.

| Run | Sent | Fault Exit Code | DB After Fault | Pending After Fault | Rows Skipped (`ON CONFLICT DO NOTHING`) | Final DB Rows | Distinct Events | Final Pending | DLQ | Duration |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1** | `1,500` | `1` | `500` | `500` | **`500`** | **`1,500`** | **`1,500`** | `0` | `0` | `5.06 s` |
| **2** | `1,500` | `1` | `500` | `500` | **`500`** | **`1,500`** | **`1,500`** | `0` | `0` | `5.23 s` |
| **3** | `1,500` | `1` | `500` | `500` | **`500`** | **`1,500`** | **`1,500`** | `0` | `0` | `4.90 s` |
| **4** | `1,500` | `1` | `500` | `500` | **`500`** | **`1,500`** | **`1,500`** | `0` | `0` | `4.93 s` |
| **5** | `1,500` | `1` | `500` | `500` | **`500`** | **`1,500`** | **`1,500`** | `0` | `0` | `5.13 s` |

**Result:** **5/5 passed** — every event stored once (`1,500 / 1,500` distinct), exact `500` re-delivered rows skipped by `ON CONFLICT DO NOTHING` in each run, `0` pending, and empty dead-letter stream.

---

## 5. Light-Traffic Latency Test (`~10 logs/sec` for `60 s`, `1` Worker)

Run with [`scripts/test-step2-latency.ts`](../scripts/test-step2-latency.ts) and [`scripts/measure-light-latency.ts`](../scripts/measure-light-latency.ts) (`pnpm test:phase3:latency`) inside the `replay` container on `logpulse_logpulse-net` (`1` worker). A single probe sends `1` HTTP `POST /api/v1/ingest` log every `100 ms` (`600` logs over `59.90 s` = `10.02 logs/s`) and polls Postgres every `5 ms` on the same monotonic clock (`performance.now()`) to measure elapsed time from HTTP `202` accept until the row is visible in `logs_normalized`.

| Config | Sent / Stored (`Pending`) | Achieved Rate | `min` | **`p50`** | **`p95`** | **`p99`** | `max` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **(b)** Control (`values`, batch `500`, `block=2000`, no accumulator) | `600 / 600` (`0`) | `10.02 logs/s` | `2.40 ms` | **`6.57 ms`** | **`17.03 ms`** | **`23.41 ms`** | `89.67 ms` |
| **(c)** Accumulator + `UNNEST` (`500` / `100 ms`, `block=100`) | `600 / 600` (`0`) | `10.02 logs/s` | `2.09 ms` | **`103.54 ms`** | **`108.86 ms`** | **`111.19 ms`** | `112.43 ms` |

* **Takeaway:** Without the accumulator (`(b)`), `XREADGROUP` immediately flushes each arriving `1`-row log in `6.57 ms` (`p50`) / `23.41 ms` (`p99`). With the accumulator (`(c)`), light arrivals wait for the `100 ms` flush timer before commit, bounding end-to-end visibility to **`103.54 ms` (`p50`) / `108.86 ms` (`p95`) / `111.19 ms` (`p99`)**.

---

## 6. Reproduction Steps

```powershell
# 1. Unit tests & builds
pnpm -r run typecheck; pnpm -r run build
pnpm --filter @logpulse/ingest-api test; pnpm --filter @logpulse/parser-workers test

# 2. Rebuild container images
docker compose --profile tools build parser-worker replay

# 3. Reliability & light-traffic latency tests
pnpm test:phase3:kill
pnpm test:phase3:pg
pnpm test:phase3:fault
pnpm test:phase3:latency

# 4. 5-round interleaved benchmark (45 sub-runs, log_checkpoints=on)
pnpm bench:phase3:step2
```
