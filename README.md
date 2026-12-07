# LogPulse

**Distributed Log Pre-Processing, Stream Anomaly Detection & Autonomous Incident Triage Platform**

LogPulse ingests heterogeneous system logs over HTTP into **Redis Streams**, normalizes and micro-batches them into **partitioned PostgreSQL** (Hot Tier) while archiving compressed `.jsonl.gz` chunks to **MinIO / S3** (Cold Tier), detects multivariate & sequence-order anomalies with **Drain3 + Isolation Forest**, runs a read-only **LangGraph** incident triage agent with MITRE ATT&CK mapping and human-in-the-loop approval, and streams telemetry into a **Next.js 15 Command Center**.

---

## Architecture

```
                         ┌──────────────────────────────────────────────────────┐
                         │                POST /api/v1/ingest                   │
                         │  Fastify API · Rate Limiter · Dual-Group Backpressure│
                         └──────────────────────────┬───────────────────────────┘
                                                    │ XADD stream:logs:raw
                                                    ▼
                                      ┌───────────────────────────┐
                                      │      Redis 7 Streams      │
                                      └───────┬───────────┬───────┘
                          group:parsers       │           │       group:archiver
                  ┌───────────────────────────┘           └──────────────────────────┐
                  ▼                                                                  ▼
   ┌─────────────────────────────┐                                    ┌─────────────────────────────┐
   │    services/parser-workers  │                                    │      services/archiver      │
   │  JSON · Syslog (5424/3164)  │                                    │  1 MiB / 5m Gzip Chunks     │
   │  HDFS · Nginx · BGL         │                                    │  Deterministic S3 Keys      │
   │  500/100ms Accumulator      │                                    │  Ack After PutObject Only   │
   │  UNNEST Insert + 3-Strike   │                                    └──────────────┬──────────────┘
   └──────────────┬──────────────┘                                                   ▼
                  │                                                       MinIO / S3 Cold Vault
                  ▼                                                      (logpulse-cold-archive)
   ┌─────────────────────────────┐
   │  PostgreSQL 16 Partitioned  │◄────── SELECT-only Sandbox (`logpulse_agent_readonly`, 2s cap)
   │  logs_normalized · incidents│                                                   ▲
   └──────┬──────────────────────┘                                                   │
          │ Arrival-Ordered Keyset Cursor                              ┌─────────────┴─────────────┐
          ▼                                                            │   services/triage-agent   │
   ┌─────────────────────────────┐                                     │ LangGraph StateGraph HITL │
   │  services/anomaly-detector  │─── inserts TRIAGING incidents ─────►│ MITRE ATT&CK Correlation  │
   │ Drain3 + IsolationForest    │                                     │ Approve / Dismiss Gate    │
   └─────────────────────────────┘                                     └─────────────▲─────────────┘
                                                                                     │
                                                                       ┌─────────────┴─────────────┐
                                                                       │  apps/web (Next.js 15)    │
                                                                       │ Virtualized Stream + UI   │
                                                                       └───────────────────────────┘
```

---

## Key Capabilities & Tech Stack

* **Ingestion, Backpressure & Safe Stream Retention ([`apps/ingest-api`](apps/ingest-api), [`services/archiver`](services/archiver)):** Async HTTP `202` gateway with Redis rate limiting, dual-group `503 Retry-After` backpressure checking the **highest** lag across `group:parsers` and `group:archiver`, and clean `503` handling on Redis `noeviction` `OOM` errors; `XADD` never runs blind `MAXLEN`, while `archiver` executes watermark-safe `XTRIM MINID ~` strictly below the slowest consumer group.
* **Crash-Resilient Parsers & Micro-Batch Storage ([`services/parser-workers`](services/parser-workers)):** Normalizes JSON, RFC 5424 & RFC 3164 Syslog/OpenSSH, HDFS, Nginx/Apache, and BlueGene/L (BGL) logs; `500`-row / `100 ms` `BatchAccumulator` paired with 12-array PostgreSQL `UNNEST` inserts providing **at-least-once delivery with idempotent writes** (`ON CONFLICT DO NOTHING`); binary batch splitting on bad rows; `XAUTOCLAIM` idle recovery; transient outage backoff; 3-strike dead-letter stream (`stream:logs:dead-letter`).
* **S3 Cold Archive ([`services/archiver`](services/archiver)):** Independent `group:archiver` consumer writing gzipped JSONL chunks to MinIO (`YYYY/MM/DD/HH/<firstStreamId>_<lastStreamId>.jsonl.gz`), overwriting identically on matching retries (`id`-keyed deduplication if boundaries split).
* **ML Anomaly Engine ([`services/anomaly-detector`](services/anomaly-detector)):** Python FastAPI service extracting `Drain3` templates and 9 multivariate features scored by `IsolationForest`, gated by a **contiguous Redis PEL analytical watermark (`XINFO GROUPS` + `XPENDING`)** and strict `(s_ms, s_seq, id)` ordering so delayed workers cannot break sequence detection.
* **Autonomous Triage Agent ([`services/triage-agent`](services/triage-agent)):** `LangGraph` workflow with multi-tool read-only SQL investigation (`fetch_surrounding_logs`, `fetch_service_baseline_stats`, `fetch_template_prevalence` over `logpulse_agent_readonly`), TF-IDF cosine MITRE ATT&CK RAG (`8`-technique KB), optional Gemini/OpenAI/Ollama structured synthesis with citation hallucination verification, prompt-injection sanitization, explicit `HIGH`/`MEDIUM`/`LOW` confidence & abstention (`UNMAPPED - Insufficient Evidence`), and human `APPROVE`/`DISMISS` gating.
* **Command Center UI ([`apps/web`](apps/web)):** Next.js 15, React 19, Tailwind CSS, Recharts dual-axis telemetry chart, `@tanstack/react-virtual` log explorer, Drain3 template toggle, raw event inspector, and 5-step LangGraph HITL triage panel.

---

## Quick Start (Full Stack)

```powershell
# 1. Start all 9 services (Postgres, Redis, MinIO, Ingest API, Workers, Archiver, ML, Triage, Web)
docker compose up -d --build

# 2. Seed sample multi-format traffic + an active incident ready for HITL review
pnpm demo:seed

# Or stream all 6,000 real public LogHub logs (HDFS_2k, OpenSSH_2k, BGL_2k)
pnpm replay:loghub
```

Once running:
* **Web Command Center:** `http://localhost:3000`
* **MinIO Console:** `http://localhost:9001` (`minioadmin` / `minioadmin`)
* **Ingest API / ML / Triage Health & Docs:** `http://localhost:4000/health`, `http://localhost:8000/docs`, `http://localhost:8001/docs`

---

## Measured Verification & Benchmarks

All tests ran against live Docker containers on the Compose bridge network unless noted otherwise.

| Area | Measured Result | Reference |
| :--- | :--- | :--- |
| **Drain Throughput (200k logs, 5 rounds)** | Accumulator + `UNNEST` (`500`/`100ms`): **`18,240` logs/s** median at `2` workers (`10,952–19,548`), **`22,474`** median at `4` workers (`8,969–24,624`) | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md) |
| **Light-Traffic Latency (`10 logs/s`, 60s)** | `p50 = 103.54 ms`, `p99 = 111.19 ms` with accumulator vs `6.57 ms` / `23.41 ms` direct | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md) |
| **Worker Crash & Postgres Outage** | `5/5` hard kills (`15,000/15,000` stored once); `5/5` post-insert/pre-`XACK` fault hooks (`500` skipped via `ON CONFLICT DO NOTHING`); **`150.9 s`** Postgres outage (`1,350/1,350` stored, `0` DLQ) | [`docs/PHASE3_STEP2.md`](docs/PHASE3_STEP2.md) |
| **MinIO Cold Archive & Redis AOF Crash** | Mid-chunk crash, post-upload/pre-`XACK`, MinIO outage (`1,000/1,000` archived, `0` missing/dup); `SIGKILL` Redis restart recovered **`500/500`** entries from AOF into Postgres + MinIO | [`docs/PHASE3_STEP3.md`](docs/PHASE3_STEP3.md) |
| **ML Anomaly Detection & LogHub** | Multi-split `BGL_2k`: **`Precision = 0.7931–0.8846`**, `Recall = 0.8214`, `F1 = 0.8070–0.8519` (`13.64–20.69` vs `25.00–27.59` FPs/100 for `ERROR/FATAL` baseline); zero-`ERROR` suite: **`F1 = 1.000`** vs `0.000` baseline | [`docs/PHASE4_RESULTS.md`](docs/PHASE4_RESULTS.md) |
| **LangGraph Triage, RAG & Evals** | RO sandbox (`SQLSTATE 42501`); E2E to `AWAITING_APPROVAL` in **`1,731 ms`**; `eval_agent`: `6/6` MITRE top-1 (`1.000`), `8/8` abstention (`1.000`), `0` false high-conf, prompt-injection & citation hallucination guards passed (`7/7` `pytest`) | [`docs/PHASE5_RESULTS.md`](docs/PHASE5_RESULTS.md) |
| **Command Center Integration** | `GET /` `200 OK`, `5/5` services healthy, filtered cited logs (`25`) and live `POST /api/incidents/[id]/review` -> `APPROVED` | [`docs/PHASE6_RESULTS.md`](docs/PHASE6_RESULTS.md) |

For a plain-English walkthrough of the full system, see [`LOGPULSE_EXPLAINED_FOR_HUMANS.md`](LOGPULSE_EXPLAINED_FOR_HUMANS.md).

---

## Project Structure

```
logpulse/
├── apps/
│   ├── ingest-api/          # Fastify ingestion gateway + rate limit + dual-group backpressure
│   └── web/                 # Next.js 15 Command Center UI & read-only/proxy API routes
├── services/
│   ├── parser-workers/      # Multi-format parsers, BatchAccumulator, UNNEST sink, Janitor recovery
│   ├── archiver/            # group:archiver gzip JSONL MinIO/S3 cold-tier service
│   ├── anomaly-detector/    # Python Drain3 + IsolationForest training, polling & scoring service
│   └── triage-agent/        # LangGraph HITL agent, MITRE mapper & read-only SQL sandbox
├── packages/
│   ├── schema/              # Shared Zod schemas & Redis key definitions
│   └── database/            # Drizzle ORM schema, admin & read-only connection pools
├── data/loghub/             # Public LogHub 2k datasets (HDFS, OpenSSH, BGL)
├── docs/                    # Measured phase test reports (PHASE2..PHASE6)
├── docker/postgres/init/    # Partitioned Postgres schema & read-only AI sandbox role SQL
├── scripts/                 # Replay simulators, failure injection & benchmark runners
└── docker-compose.yml       # Full 9-service stack definition
```

---

## Test Suites

```powershell
# TypeScript builds, typechecks & Vitest suites
pnpm -r run build; pnpm -r run typecheck
pnpm --filter @logpulse/ingest-api test
pnpm --filter @logpulse/parser-workers test
pnpm --filter @logpulse/archiver test

# Python pytest & AI/ML evaluation suites inside containers
docker compose run --rm --no-deps anomaly-detector pytest -v -s
docker compose run --rm --no-deps -v "${PWD}/data/loghub:/data/loghub:ro" anomaly-detector python scripts/eval_loghub.py /data/loghub
docker compose run --rm --no-deps triage-agent pytest -v
docker compose run --rm --no-deps triage-agent python scripts/eval_agent.py

# End-to-end live pipeline suites
pnpm test:phase3:kill; pnpm test:phase3:pg; pnpm test:phase3:fault; pnpm test:phase3:archiver; pnpm test:phase3:redis
pnpm test:phase4:anomaly; pnpm test:phase5:triage; pnpm test:phase6:web
```

---

## License

MIT
