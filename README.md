# LogPulse

**Decoupled log ingestion pipeline, Drain3 + Isolation Forest detector, and read-only LangGraph incident triage workbench.**

LogPulse collects mixed-format application and system logs over HTTP, buffers them in Redis Streams, batches normalized records into PostgreSQL while archiving compressed raw chunks to MinIO/S3, scores behavioral windows for anomalies, and stages incident reports for human review in a Next.js dashboard. It was inspired by problem statement `SIH26156` (a hackathon prompt I used for ideas; I did not compete).

> **Built with AI assistance:** The codebase was written with AI coding tools. I designed the failure tests and benchmarks and reviewed the results.

### Highlights

- Survives worker crashes, a 150.9 s PostgreSQL outage, a MinIO outage, and a Redis `SIGKILL` restart with zero lost or duplicated logs.
- Micro-batching with PostgreSQL `UNNEST` gives roughly 2x median drain throughput over 50-row `VALUES` inserts across 1, 2, and 4 workers.
- Dual-consumer 503 backpressure, `MULTI/EXEC` atomic batch ingestion on OOM, and slowest-group `XTRIM MINID` prevent partial writes and slow-reader data loss.
- Anomaly detector evaluated honestly against an `error_fatal_ratio > 0` keyword baseline on `BGL_2k` (`28` anomalous windows) plus regression tests for triage abstention.

---

## Architecture

```mermaid
flowchart LR
  C[Clients] -->|POST /api/v1/ingest| API[Ingest API: Validate, Rate Limit, 503 Backpressure]
  API -->|MULTI/EXEC XADD| RS[(Redis Streams)]
  RS -->|group:parsers| PW[Parser Workers: Accumulator + UNNEST Sink]
  PW -->|ON CONFLICT DO NOTHING| PG[(PostgreSQL Partitioned)]
  RS -->|group:archiver| AR[Archiver: Gzip Chunks]
  AR -->|PutObject + XACK| S3[(MinIO / S3)]
  PG -->|Read Committed Logs| AD[Anomaly Detector: Drain3 + Isolation Forest]
  RS -.->|XPENDING Watermark| AD
  AD -->|Insert TRIAGING| INC[(incident_reports)]
  INC --> TG[LangGraph Triage: Read-Only DB Role + HITL Gate]
  PG -.->|SELECT only| TG
  TG -->|Approve / Dismiss| WEB[Next.js Dashboard]
```

Clients send batches of raw log strings to the Express Ingest API, which checks backlog and rate limits before accepting them with HTTP 202. Instead of writing straight to PostgreSQL, the API writes atomically into Redis Streams so request latency stays decoupled from database spikes. Two independent consumer groups read the same stream: parser workers normalize mixed formats and micro-batch into PostgreSQL, while the archiver uploads `.jsonl.gz` batches to MinIO. The Python anomaly detector queries Redis `XPENDING` for the parser watermark and reads committed records from PostgreSQL strictly behind it so delayed workers do not break sequence order. When suspicious windows appear in `incident_reports`, the LangGraph triage service investigates through a `SELECT`-only PostgreSQL role, maps patterns to MITRE techniques, and waits for a human to approve or dismiss each incident in the Next.js dashboard.

---

## Failure Tests

| Fault Injected | Observed Result | Source |
| :--- | :--- | :--- |
| Worker killed mid-batch (5 runs) | `docker kill` with 500 pending; all 15,000 / 15,000 stored, 0 lost, 0 duplicates | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md#41-hard-kill-recovery-5-runs) |
| Worker killed between insert & ack (5 runs) | Exit code 1 pre-`XACK` (500 rows in DB); exact 500 skipped by `ON CONFLICT`, 1,500 / 1,500 distinct | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md#43-post-insert--pre-xack-fault-recovery--on-conflict-do-nothing-skip-check-5-runs) |
| Postgres down 150.9 s | Container stopped mid-stream; 1,350 / 1,350 stored after restart, 0 DLQ, max `XPENDING` deliveries 2 | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md#42-150-second-postgres-outage-test-containerized) |
| MinIO down (`docker stop`) | `group:parsers` drained (0/0), `group:archiver` paused (206 pending, 794 lag), API hit 503, 1,000 / 1,000 archived after restart | [`docs/PHASE3_STEP3.md`](docs/PHASE3_STEP3.md#3-containerized-live-verification-pnpm-testphase3archiver-pnpm-testphase3redis-pnpm-testphase3oom) |
| Redis killed (`SIGKILL`) | 500 buffered logs waited 1.5 s; recovered 500 / 500 on AOF restart into both Postgres and MinIO | [`docs/PHASE3_STEP3.md`](docs/PHASE3_STEP3.md#3-containerized-live-verification-pnpm-testphase3archiver-pnpm-testphase3redis-pnpm-testphase3oom) |
| Redis out of memory (`MULTI/EXEC`) | `maxmemory` set to 1374928 B; 400-log batch rejected 503 `Retry-After: 5` with `XLEN = 0`; retry yielded 400 rows, 0 dups | [`docs/PHASE3_STEP3.md`](docs/PHASE3_STEP3.md#3-containerized-live-verification-pnpm-testphase3archiver-pnpm-testphase3redis-pnpm-testphase3oom) |

---

## Key Design Decisions

- **Redis Streams instead of Kafka:** Keeps local Docker setup lightweight with built-in consumer groups and `XPENDING`/`XAUTOCLAIM` recovery. This gives up multi-broker horizontal partitioning, topic compaction, and broker replication.
- **Unique `event_id` + `ON CONFLICT DO NOTHING`:** Assigning deterministic stream-derived IDs lets PostgreSQL silently skip re-delivered rows on conflict (`ON CONFLICT (event_id, timestamp) DO NOTHING`), providing at-least-once delivery with idempotent writes instead of expensive two-phase commits.
- **Ack only after the data is stored:** Workers call `XACK` only after PostgreSQL commits `UNNEST` inserts. A worker killed mid-batch leaves entries pending in Redis so a janitor can reclaim them instead of losing logs.
- **Dead letter after 3 permanent failures:** Malformed inputs and persistent SQL data errors increment `dataFailures` and quarantine into `stream:logs:dead-letter` after 3 attempts. Transient DB outages (`ECONNREFUSED`) pause with exponential backoff and never increment permanent failure counts.
- **Backpressure with 503 + `Retry-After`:** Before rate limiting callers, the Ingest API checks `max(lag + pending)` across both `group:parsers` and `group:archiver`. Passing `STREAM_MAX_BACKLOG` (200000) returns 503 with `Retry-After: 5` so callers back off without burning quota.
- **All-or-nothing batch writes (`MULTI/EXEC`):** Wrapping batch `XADD` calls inside `redis.multi()` prevents partial batch ingestion when Redis hits `noeviction` memory limits (`OOM` / `EXECABORT`), returning 503 with zero partial stream writes.
- **`UNNEST` micro-batching trade-off:** Buffering up to 500 rows or 100 ms per `UNNEST` insert gave median throughput 1.5–2.3x the old 50-row default across 1/2/4 workers (ratios vary widely by round; at 4 workers it was slower than the 500-row control in 2 of 5 rounds), plus about 100 ms (103.54 ms p50) extra visibility delay on quiet traffic.
- **Separate archiver consumer group:** Running `group:archiver` independently isolates cold S3 uploads from hot SQL queries and acks only after `PutObjectCommand` finishes, while `ArchiverJanitorService` trims `stream:logs:raw` via `XTRIM MINID` only below the slowest group.

---

## Results

**Measured on a laptop with Docker Desktop on Windows; absolute numbers are environment-specific, the before/after ratios are what matter.**  
*(Early host-side runs through Docker Desktop's Windows-to-WSL2 port forward suffered a ~48 ms stall on 16–65 KB Postgres payloads and were discarded; tables below come from in-container runs on the Compose bridge network. Details in [`docs/`](docs).)*

### Drain Throughput (200,000 Logs, 5 Interleaved Rounds, `log_checkpoints = on`)

| Workers | Config | Min / Med / Max (logs/s) | Paired `(c)/(b)` Min / Med / Max | Paired `(c)/(a)` Min / Med / Max |
| :---: | :--- | :---: | :---: | :---: |
| 1 | (a) `values` batch 50 | 4,704 / 4,765 / 6,310 | — | — |
| 1 | (b) Control `values` batch 500 | 4,210 / 6,197 / 7,397 | — | — |
| 1 | (c) Accumulator + `UNNEST` (500 / 100 ms) | 5,799 / 10,948 / 12,868 | 0.78x / 1.76x / 2.60x | 0.92x / 2.24x / 2.70x |
| 2 | (a) `values` batch 50 | 4,436 / 7,818 / 8,380 | — | — |
| 2 | (b) Control `values` batch 500 | 5,599 / 7,603 / 10,758 | — | — |
| 2 | (c) Accumulator + `UNNEST` (500 / 100 ms) | 10,952 / 18,240 / 19,548 | 1.07x / 2.27x / 3.49x | 1.40x / 2.33x / 4.41x |
| 4 | (a) `values` batch 50 | 10,998 / 11,520 / 15,838 | — | — |
| 4 | (b) Control `values` batch 500 | 13,503 / 14,745 / 17,472 | — | — |
| 4 | (c) Accumulator + `UNNEST` (500 / 100 ms) | 8,969 / 22,474 / 24,624 | 0.62x / 1.62x / 1.66x | 0.82x / 1.55x / 2.15x |

### Light-Traffic Visibility Latency (600 Logs, 10.02 logs/s, 1 Worker)

| Config | Stored (Pending) | Min | p50 | p95 | p99 | Max |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| (b) Direct `values` (batch 500, no accumulator) | 600 / 600 (0) | 2.40 ms | 6.57 ms | 17.03 ms | 23.41 ms | 89.67 ms |
| (c) Accumulator + `UNNEST` (500 / 100 ms) | 600 / 600 (0) | 2.09 ms | 103.54 ms | 108.86 ms | 111.19 ms | 112.43 ms |

On chronological `BGL_2k` splits (50/50, 60/40, 70/30 across 20-log windows with 28 anomalous windows), `Drain3 + IsolationForest` reached Precision 0.7931–0.8846, Recall 0.8214, F1 0.8070–0.8519, and 13.64–20.69 false positives per 100 normal windows, vs the `error_fatal_ratio > 0` keyword baseline at Precision 0.7568–0.8235, Recall 1.0000, F1 0.8615–0.9032, and 25.00–27.59 false positives per 100 normal windows (full confusion matrices in [`docs/PHASE4_RESULTS.md`](docs/PHASE4_RESULTS.md#4-real-public-loghub-dataset-evaluation-dataloghub)).

---

## What the Anomaly and Triage Results Do and Don't Show

On `BGL_2k` (28 anomalous windows), the simple `error_fatal_ratio > 0` keyword baseline achieves the higher F1 across all three splits (0.8615–0.9032 vs 0.8070–0.8519), likely because labeled BGL failures emit `ERROR`/`FATAL` levels. The `Drain3 + IsolationForest` model's advantage is higher precision (0.7931–0.8846) and fewer false positives per 100 normal windows (13.64–20.69 vs 25.00–27.59) at lower recall (0.8214). Model thresholds were tuned on this same `BGL_2k` sample, so the `BGL_2k` metrics are not out-of-sample generalization; the synthetic suite (`TP = 15`, `FP = 0`, `FN = 0`) and the zero-`ERROR` `OpenSSH_2k`/sequence-swap benchmark (`TP = 10`, `FP = 0`, `FN = 0`) are sanity tests, not accuracy measures. See [`docs/PHASE4_RESULTS.md`](docs/PHASE4_RESULTS.md).

The LangGraph triage workflow defaults to a deterministic pipeline (`hybrid_rag_deterministic` offline mode with TF-IDF cosine lookup over 8 MITRE techniques and abstention rules). Its 6/6 attack and 8/8 empty/ambiguous offline scenarios are regression tests written alongside the technique list, not a general reasoning benchmark. On a separate blind-labeled evaluation of 20 real LogHub/adversarial/sparse incidents (`qwen2.5:1.5b`, 3 repeats, CPU Ollama with 120s eval transport timeout), the grounding/schema verifier rejected 8/57 invalid guarded calls (`0/60` leaked outside-KB techniques vs `7/60` plus 1 schema failure unguarded), while overall parent-or-none majority accuracy stayed low (`5/20` deterministic, `4/20` guarded LLM, `7/20` unguarded LLM) due to missing KB techniques (`T1087.001`), non-abstaining `T1071` fallbacks, and domain-spoofed log text; see [`docs/TRIAGE_LLM_EVAL.md`](docs/TRIAGE_LLM_EVAL.md). Because `MemorySaver` is **not durable across container restarts**, `submit_review` inspects Postgres via `fetch_by_id` when in-memory graph state is missing, appends analyst notes directly to `root_cause_summary`, and persists `APPROVED`/`DISMISSED` in `incident_reports` without replaying graph nodes. See [`docs/PHASE5_RESULTS.md`](docs/PHASE5_RESULTS.md).

---

## Known Limitations

- Single Redis node (~1 s data-loss window on host power loss with AOF `appendfsync everysec`).
- Rate limiting trusts a client-supplied header (`x-forwarded-for`) for identity.
- No authentication on the Next.js (15.1.0) dashboard or the incident review endpoint yet.
- Archived objects are small (~100 KB compressed) because chunks cap at 1 MiB, and no standalone deduplicating reader is shipped yet.
- Small ML evaluation sample (36, 29, and 22 held-out normal windows plus 28 anomalous windows across `BGL_2k` splits).
- 4-worker `UNNEST` throughput is bimodal (8,969–24,624 logs/s across rounds) and unexplained.
- Backpressure limit (200000) counts stream entries rather than Redis memory bytes.
- All benchmarks ran only on a single Windows laptop (16.0 GB RAM) under Docker Desktop.
- Not deployed to the cloud yet (remove this line once it is).

---

## How to Run

**Prerequisites:** Docker Desktop (29.4.0), Node.js (v24.16.0 host / v22.23.5 container), pnpm (11.13.1). *(Windows PowerShell uses `;` instead of `&&` and `${PWD}` instead of `$(pwd)`.)*

```powershell
# 1. Start all 9 containers & seed sample logs + an open incident (dashboard: http://localhost:3000)
docker compose up -d --build
pnpm demo:seed

# 2. Run unit builds, typechecks, and Vitest suites
pnpm -r run build; pnpm -r run typecheck
pnpm --filter @logpulse/ingest-api test; pnpm --filter @logpulse/parser-workers test; pnpm --filter @logpulse/archiver test

# 3. Run Python pytest & evaluation scripts in containers
docker compose run --rm --no-deps anomaly-detector pytest -v -s
docker compose run --rm --no-deps -v "${PWD}/data/loghub:/data/loghub:ro" anomaly-detector python scripts/eval_loghub.py /data/loghub
docker compose run --rm --no-deps triage-agent pytest -v
docker compose run --rm --no-deps triage-agent python scripts/eval_agent.py

# 4. Run live containerized fault & E2E tests
pnpm test:phase3:kill; pnpm test:phase3:pg; pnpm test:phase3:fault; pnpm test:phase3:archiver; pnpm test:phase3:redis; pnpm test:phase3:oom
pnpm test:phase4:anomaly; pnpm test:phase5:triage; pnpm test:phase6:web
```

---

## Repo Layout

```text
apps/ingest-api/          Express HTTP 202 ingestion gateway, rate limiter, backpressure, MULTI/EXEC producer
apps/web/                 Next.js 15.1.0 dashboard, read-only overview/log APIs, and HITL review proxy
services/parser-workers/  Multi-format log parsers, BatchAccumulator, UNNEST sink, XAUTOCLAIM janitor, DLQ
services/archiver/        Second consumer group archiving gzipped JSONL chunks to MinIO and running XTRIM MINID
services/anomaly-detector/ Drain3 + IsolationForest scorer, XPENDING watermark poller, LogHub evaluator
services/triage-agent/    LangGraph workflow, SELECT-only Postgres sandbox, TF-IDF MITRE matcher, regression suite
packages/schema/          Shared Zod schemas and Redis stream/group key constants
packages/database/        Drizzle schema and admin/read-only Postgres pools
docker/                   Postgres schema/read-only role SQL and Redis AOF/noeviction configuration
data/loghub/              Public LogHub 2k trace files (HDFS, OpenSSH, BGL)
scripts/                  Fault injection, Redis OOM/AOF crash tests, load replay, and E2E runners
docs/                     Phase test reports (PHASE2..PHASE6) and dashboard screenshots
```

---

## Screenshots

![LogPulse Command Center Telemetry and Log Stream](docs/img/dashboard-overview.png)

![LogPulse LangGraph Incident Triage and Approval Gate](docs/img/dashboard-full.png)
