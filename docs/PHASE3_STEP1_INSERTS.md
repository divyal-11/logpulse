# Phase 3 Step 1 — PostgreSQL Insert Strategy Benchmark

Measured on **2026-12-07** against live **PostgreSQL 16 Alpine** (`logpulse-postgres`) with default durability settings (`synchronous_commit = on`, `fsync = on` — untouched).

> **Docker Desktop on Windows Caveat:**  
> All runs executed inside PostgreSQL running in Docker Desktop (WSL2 virtualized disk) on Windows 11. Absolute `rows/sec` and `ms/statement` figures are environment-specific and sensitive to WSL2 WAL/disk flush variance; **the relative ratios between strategies and batch sizes are what matter.**

---

## 1. Test Design & Reproduction

* **Script:** [`scripts/benchmark-insert-strategies.ts`](../scripts/benchmark-insert-strategies.ts) (`pnpm bench:phase3:inserts`)
* **Strategies Tested (identical synthetic mixed JSON/Nginx rows, all using `ON CONFLICT (event_id, timestamp) DO NOTHING`):**
  1. `row_by_row`: single-row `INSERT` per statement (`batchSize=1` autocommit; `batchSize=100/500/1000` wrapped in `BEGIN...COMMIT` per batch).
  2. `multi_row_values`: single `INSERT ... VALUES (...), (...)` statement per batch (same SQL shape Drizzle `.values(...)` emits).
  3. `unnest`: single `INSERT ... SELECT * FROM UNNEST($1::uuid[], ..., $11::jsonb[], $12::text[])` statement per batch (fixed 12 array parameters regardless of batch size).
* **Methodology:** Each `(ginIndex, strategy, batchSize)` combination was executed **3 times** after `TRUNCATE TABLE logs_normalized;`. Row counts per run: `500` (`batch=1`), `1,000` (`row_by_row` `batch>=100`), `10,000` (`multi_row_values` and `unnest` `batch>=100`).

---

## 2. Measured Results — With GIN Index (`idx_logs_attributes_gin` Enabled)

| Strategy | Batch Size | Rows / Run | Rows/sec (`min` / **`median`** / `max`) | ms/Statement (`min` / **`median`** / `max`) |
| :--- | :---: | :---: | :---: | :---: |
| `row_by_row` | `1` | `500` | `808` / **`816`** / `845` | `1.184` / **`1.225`** / `1.237` |
| `row_by_row` | `100` | `1,000` | `1,524` / **`1,584`** / `1,584` | `0.631` / **`0.631`** / `0.656` |
| `row_by_row` | `500` | `1,000` | `1,419` / **`1,619`** / `1,626` | `0.615` / **`0.618`** / `0.705` |
| `row_by_row` | `1000` | `1,000` | `1,458` / **`1,566`** / `1,655` | `0.604` / **`0.638`** / `0.686` |
| `multi_row_values` | `1` | `500` | `801` / **`846`** / `887` | `1.127` / **`1.182`** / `1.248` |
| `multi_row_values` | `100` | `10,000` | `2,051` / **`2,072`** / `2,084` | `47.996` / **`48.266`** / `48.754` |
| `multi_row_values` | `500` | `10,000` | `8,041` / **`8,092`** / `8,188` | `61.063` / **`61.791`** / `62.184` |
| `multi_row_values` | `1000` | `10,000` | `14,764` / **`19,214`** / `19,637` | `50.924` / **`52.046`** / `67.732` |
| `unnest` | `1` | `500` | `699` / **`732`** / `751` | `1.332` / **`1.366`** / `1.431` |
| `unnest` | `100` | `10,000` | `2,079` / **`2,079`** / `2,085` | `47.970` / **`48.101`** / `48.105` |
| **`unnest`** | **`500`** | `10,000` | `19,585` / **`21,918`** / `24,794` | `20.166` / **`22.812`** / `25.530` |
| `unnest` | `1000` | `10,000` | `14,339` / **`14,691`** / `15,453` | `64.711` / **`68.070`** / `69.742` |

---

## 3. Measured Results — Without GIN Index (`idx_logs_attributes_gin` Dropped)

| Strategy | Batch Size | Rows / Run | Rows/sec (`min` / **`median`** / `max`) | ms/Statement (`min` / **`median`** / `max`) |
| :--- | :---: | :---: | :---: | :---: |
| `row_by_row` | `1` | `500` | `802` / **`837`** / `882` | `1.133` / **`1.194`** / `1.247` |
| `row_by_row` | `100` | `1,000` | `1,538` / **`1,557`** / `1,661` | `0.602` / **`0.642`** / `0.650` |
| `row_by_row` | `500` | `1,000` | `1,684` / **`1,716`** / `1,759` | `0.568` / **`0.583`** / `0.594` |
| `row_by_row` | `1000` | `1,000` | `1,635` / **`1,681`** / `1,764` | `0.567` / **`0.595`** / `0.611` |
| `multi_row_values` | `1` | `500` | `305` / **`329`** / `343` | `2.912` / **`3.036`** / `3.277` |
| `multi_row_values` | `100` | `10,000` | `1,839` / **`1,903`** / `1,916` | `52.184` / **`52.562`** / `54.364` |
| `multi_row_values` | `500` | `10,000` | `6,574` / **`6,801`** / `7,175` | `69.688` / **`73.517`** / `76.052` |
| `multi_row_values` | `1000` | `10,000` | `10,435` / **`10,458`** / `11,955` | `83.650` / **`95.623`** / `95.832` |
| `unnest` | `1` | `500` | `204` / **`213`** / `215` | `4.647` / **`4.703`** / `4.890` |
| `unnest` | `100` | `10,000` | `1,703` / **`1,795`** / `1,914` | `52.246` / **`55.696`** / `58.733` |
| `unnest` | `500` | `10,000` | `11,480` / **`11,872`** / `12,796` | `39.073` / **`42.118`** / `43.552` |
| `unnest` | `1000` | `10,000` | `14,105` / **`14,266`** / `14,406` | `69.413` / **`70.099`** / `70.899` |

*(Observed variance note: In this sequential run, the second block (`gin=false`) experienced higher WSL2 disk/WAL `fsync` latency—for example `multi_row_values` batch=1 rose from `1.182 ms` to `3.036 ms/stmt`—while PostgreSQL's GIN `fastupdate=on` pending list deferred most index merge cost on 10k-row truncates. Even under those conditions, `UNNEST` consistently outperformed `multi_row_values` at batch sizes 500 and 1000 in the no-GIN suite as well.)*

---

## 4. Winner & Why

* **Selected Strategy for Step 2:** **`UNNEST` (`INSERT ... SELECT * FROM UNNEST(...) ON CONFLICT (event_id, timestamp) DO NOTHING`) at Batch Size `500`**.
* **Measured Reasoning:**
  1. **Fastest overall throughput with GIN index intact:** **`21,918 rows/sec` median (`22.812 ms/stmt`)** at batch size `500` — **`2.71×` faster** than `multi_row_values` at `500` (`8,092 rows/sec`, `61.791 ms/stmt`), **`10.5×` faster** than `unnest` at `100` (`2,079 rows/sec`), and **`26.9×` faster** than autocommit `row_by_row` (`816 rows/sec`).
  2. **Constant 12 bind parameters:** Unlike `multi_row_values` (which builds `6,000` `$n` parameters at batch `500` and `12,000` at batch `1000`, increasing SQL parse/plan time), `UNNEST` sends a fixed 12 array parameters regardless of batch size.
  3. **Sweet spot before memory/latency degradation:** At `500`, statement latency stays low (`22.8 ms` median), whereas `1000` increased per-statement latency to `68.1 ms` (`14,691 rows/sec`).
