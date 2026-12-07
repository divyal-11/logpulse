# Phase 3 Step 1 — Investigation & Interleaved Insert Strategy Benchmark

Measured on **2026-12-07** against **PostgreSQL 16 Alpine** (`logpulse-postgres`) with default durability settings untouched (`synchronous_commit = on`, `fsync = on`).

> **Docker Desktop on Windows Caveat:**  
> PostgreSQL ran inside Docker Desktop (WSL2 virtualized disk) on Windows 11. Absolute `rows/sec` and `ms/statement` numbers are environment-specific; the relative comparisons across strategies, batch sizes, and network paths are what matter.

---

## Part 1: Root-Cause Investigation of the Step 1 `~48ms` Anomaly

The initial host-run Step 1 benchmark showed an unexpected latency jump from `1.18–1.37 ms/stmt` at `batch=1` to `~48 ms/stmt` at `batch=100`, followed by a drop to `~22.8 ms/stmt` for `UNNEST` at `batch=500`. We ran three targeted diagnostics without modifying durability settings:

### 1.1 Server vs. Client Time (500-Row `UNNEST` vs. `VALUES`)
Executed inside `logpulse-postgres` over the local unix socket (`psql \timing on`, rolled-back transactions):

| Query (500 Rows) | `EXPLAIN` Planning Time | `EXPLAIN` Execution Time | `psql` Unix-Socket Total | Host Node `pg` Median |
| :--- | :---: | :---: | :---: | :---: |
| **`UNNEST`** | `1.861 ms` | `12.905 ms` | `21.067 ms` | `21.408 ms` |
| **`VALUES`** | `1.602 ms` | `11.372 ms` | `19.971 ms` | `68.413 ms` |

*Postgres itself plans and executes 500 rows in ~13–15 ms (and `psql` over unix socket completes in ~20–21 ms).*

### 1.2 Statement Size Sweep & Network Path Comparison (30 Repetitions Each)
Ran the exact same sweep (`1, 5, 10, 20, 50, 100, 200, 500` rows) from:
1. **Windows Host** (`localhost:5432`, through Docker Desktop Windows-to-WSL2 port forwarder — [`scripts/diagnose-step1.ts`](../scripts/diagnose-step1.ts))
2. **Compose Container** (`node:22-alpine` directly on `logpulse_logpulse-net` talking to `postgres:5432`)

| Rows | Wire Payload (`UNNEST` / `VALUES`) | Host `UNNEST` Median (ms) | Host `VALUES` Median (ms) | Container `UNNEST` Median (ms) | Container `VALUES` Median (ms) |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `1` | `692 B` / `570 B` | `1.415` | `1.232` | `1.239` | `1.102` |
| `5` | `1,940 B` / `2,086 B` | `1.587` | `1.389` | `1.427` | `1.261` |
| `10` | `3,510 B` / `4,012 B` | `1.754` | `1.690` | `1.610` | `1.496` |
| `20` | `6,701 B` / `7,993 B` | `2.138` | `2.247` | `2.021` | `1.974` |
| **`50`** | **`16,274 B` / `19,936 B`** | **`47.994`** *(jump)* | **`47.851`** *(jump)* | **`3.189`** | **`3.440`** |
| **`100`** | **`32,329 B` / `40,142 B`** | **`47.959`** *(jump)* | **`47.916`** *(jump)* | **`5.169`** | **`5.629`** |
| `200` | `64,939 B` / `81,852 B` | `51.995` *(min `11.451`)* | `11.510` | `8.948` | `10.066` |
| `500` | `162,439 B` / `206,652 B` | `21.408` | `68.413` | `22.595` | `24.075` |

### 1.3 Proven Cause
* The `~48 ms` stall at `50` and `100` rows (`~16–40 KB` payloads) occurs **exclusively on the Windows host port-forward path (`localhost:5432`)** and **disappears completely on the Compose bridge network (`postgres:5432`)**, where latency scales linearly (`1.24 → 1.43 → 1.61 → 2.02 → 3.19 → 5.17 → 8.95 → 22.60 ms`).
* *(Hypothesis for the exact mechanism: TCP Delayed ACK / socket-buffer interaction inside Docker Desktop's Windows-to-WSL2 port forwarder when wire frames sit between ~16 KB and ~65 KB; not directly packet-captured.)*

---

## Part 2: Redone Interleaved Insert Strategy Benchmark

To eliminate host port-forward distortion, sequential drift, and small-run GIN caching bias:
* **Where:** Executed inside `node:22-alpine` on `logpulse_logpulse-net` against `postgres:5432` ([`scripts/benchmark-insert-strategies.ts`](../scripts/benchmark-insert-strategies.ts)).
* **Method:** Discarded warm-up across all 24 configs, truncated tables, then ran **5 shuffled round-robin rounds** interleaving all strategies, batch sizes, and GIN variants (`logs_normalized` vs. identical partitioned twin `logs_normalized_nogin` without `idx_logs_attributes_gin`).
* **Sizing:** `20,000` rows/round × `5` rounds = **`100,000` rows per batched config** (accumulating `600,000+` rows per table across rounds so GIN `fastupdate` pending-list flushes are included); `2s/round` × `5` rounds (`~5.7k–30k` rows) for single-row / per-statement configs.

### 2.1 Measured Results — With GIN Index (`idx_logs_attributes_gin` Enabled)

| Strategy | Batch Size | Total Rows | Rows/sec (`min` / **`median`** / `max`) | ms/Statement (`min` / **`median`** / `max`) |
| :--- | :---: | :---: | :---: | :---: |
| `row_by_row` | `1` | `6,246` | `1` / **`912`** / `1,002` | `0.998` / **`1.096`** / `1,405.389` |
| `row_by_row` | `100` | `22,000` | `1,416` / **`2,304`** / `2,447` | `0.409` / **`0.434`** / `0.706` |
| `row_by_row` | `500` | `25,500` | `2,351` / **`2,442`** / `2,523` | `0.396` / **`0.409`** / `0.425` |
| `row_by_row` | `1000` | `23,000` | `490` / **`2,417`** / `2,510` | `0.398` / **`0.414`** / `2.042` |
| `multi_row_values` | `1` | `8,768` | `606` / **`902`** / `1,011` | `0.989` / **`1.109`** / `1.649` |
| `multi_row_values` | `100` | `100,000` | `10,473` / **`13,647`** / `15,810` | `6.325` / **`7.327`** / `9.548` |
| `multi_row_values` | `500` | `100,000` | `7,141` / **`14,059`** / `18,796` | `26.601` / **`35.564`** / `70.018` |
| `multi_row_values` | `1000` | `100,000` | `6,913` / **`14,679`** / `18,685` | `53.518` / **`68.125`** / `144.655` |
| `unnest` | `1` | `5,705` | `235` / **`600`** / `876` | `1.141` / **`1.667`** / `4.256` |
| `unnest` | `100` | `100,000` | `6,680` / **`16,465`** / `16,631` | `6.013` / **`6.073`** / `14.971` |
| **`unnest`** | **`500`** | **`100,000`** | `18,664` / **`20,276`** / `21,232` | `23.550` / **`24.659`** / `26.790` |
| `unnest` | `1000` | `100,000` | `9,428` / **`20,408`** / `22,572` | `44.303` / **`49.001`** / `106.066` |

### 2.2 Measured Results — Without GIN Index (`idx_logs_attributes_gin` Omitted)

| Strategy | Batch Size | Total Rows | Rows/sec (`min` / **`median`** / `max`) | ms/Statement (`min` / **`median`** / `max`) |
| :--- | :---: | :---: | :---: | :---: |
| `row_by_row` | `1` | `7,295` | `237` / **`987`** / `1,045` | `0.957` / **`1.013`** / `4.218` |
| `row_by_row` | `100` | `25,800` | `2,243` / **`2,566`** / `2,779` | `0.360` / **`0.390`** / `0.446` |
| `row_by_row` | `500` | `28,000` | `2,066` / **`2,756`** / `2,835` | `0.353` / **`0.363`** / `0.484` |
| `row_by_row` | `1000` | `30,000` | `2,585` / **`2,736`** / `2,819` | `0.355` / **`0.366`** / `0.387` |
| `multi_row_values` | `1` | `6,706` | `246` / **`704`** / `1,052` | `0.951` / **`1.421`** / `4.060` |
| `multi_row_values` | `100` | `100,000` | `8,481` / **`12,257`** / `16,979` | `5.890` / **`8.158`** / `11.791` |
| `multi_row_values` | `500` | `100,000` | `11,419` / **`20,520`** / `21,898` | `22.833` / **`24.366`** / `43.786` |
| `multi_row_values` | `1000` | `100,000` | `20,331` / **`20,450`** / `22,188` | `45.069` / **`48.901`** / `49.185` |
| `unnest` | `1` | `8,869` | `853` / **`890`** / `916` | `1.092` / **`1.124`** / `1.173` |
| `unnest` | `100` | `100,000` | `10,762` / **`19,312`** / `20,753` | `4.819` / **`5.178`** / `9.292` |
| `unnest` | `500` | `100,000` | `10,332` / **`20,316`** / `24,044` | `20.795` / **`24.611`** / `48.393` |
| `unnest` | `1000` | `100,000` | `12,704` / **`23,816`** / `25,351` | `39.447` / **`41.988`** / `78.717` |

---

## 3. Selection for Step 2

* **Selected Strategy:** **`UNNEST` at Batch Size `500`** (`20,276 rows/sec` median, `24.659 ms/stmt` with GIN enabled).
* **Assessment & Design Rationale:**
  1. **`UNNEST` is as fast or faster than `VALUES`, with an uncertain margin:** With GIN enabled, `UNNEST` measured higher medians (`16,465` vs `13,647` at 100; `20,276` vs `14,059` at 500; `20,408` vs `14,679` at 1000). Without GIN, results at `500` were essentially a tie (`20,316` vs `20,520 rows/sec`).
  2. **GIN write overhead is inconclusive across these runs:** With `UNNEST` at `500`, median throughput with GIN (`20,276 rows/sec`) and without GIN (`20,316 rows/sec`) was within run-to-round variance, and some configs showed overlapping `min/max` ranges. We keep `idx_logs_attributes_gin` enabled for JSONB querying.
  3. **Why `UNNEST` at `500` is chosen on engineering grounds:**
     * **Fixed 12 array parameters** (`$1..$12`) regardless of batch size, avoiding PostgreSQL's `65,535` bind-parameter ceiling and large SQL statement parsing overhead (`multi_row_values` binds `6,000` parameters at `500` and `12,000` at `1000`).
     * **2× lower per-statement latency than `1000`** (`24.659 ms` vs `49.001 ms`) for virtually identical throughput (`20,276` vs `20,408 rows/sec`) and tighter variance (`18,664–21,232 rows/sec`).
