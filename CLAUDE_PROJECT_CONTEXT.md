# LogPulse — Complete Project Context & Architecture Briefing

> **Purpose of this document:**  
> This file is the primary context and operating manual for any AI assistant (Claude, Antigravity, etc.) or developer collaborating on **LogPulse**. It details the origin, problem statement, architectural decisions, current implementation state, conventions, and upcoming roadmap phases.

---

## 1. Problem Statement & Selection Rationale

### 1.1 Selected Problem Statement
* **Reference Problem Statements:** **SIH26156 (NTRO)** & **SIH26157 (SOC Assessment)**
* **Title:** *Universal Log Pre-processing, Stream Anomaly Detection & Autonomous Incident Triage Platform*
* **Domain:** Enterprise Telemetry, Distributed Systems, Cyber Defense / SOC Operations, Applied Machine Learning & Agentic AI.

### 1.2 Why We Chose This Project
Modern enterprises operate complex distributed infrastructures (Kubernetes clusters, microservices, Linux servers, distributed storage like HDFS, databases, and network firewalls). These environments emit gigabytes to terabytes of raw logs every hour. 

We chose this problem because it targets **three severe, real-world engineering bottlenecks** that crash production systems and leave security teams blind:

1. **Format Fragmentation & Vendor Lock-in:**
   * A single security incident or system outage leaves breadcrumbs across incompatible formats (Linux RFC 5424 Syslog, Apache/Nginx web traffic, HDFS cluster events, and arbitrary JSON payloads).
   * Security Operations Centers (SOCs) and Site Reliability Engineers (SREs) struggle to correlate events because custom regex parsers break whenever a vendor changes an output schema.
2. **Database Write Saturation (The Ingestion Bottleneck):**
   * During traffic spikes or cascading outages, servers emit 10,000–50,000+ logs/second.
   * Writing logs directly to an RDBMS creates connection pool exhaustion, buffer lockups, disk IOPS saturation, and HTTP 504 gateway timeouts—meaning the monitoring tool itself crashes the platform.
3. **Alert Fatigue & Silent Failures:**
   * Traditional monitoring uses naive keyword matching (`grep "ERROR"` or threshold triggers like `"error count > 10"`).
   * This creates thousands of false positives while completely missing stealth cyberattacks and distributed system deadlocks that produce **zero error keywords**—manifesting only as abnormal sequence flows or unexpected drops in volume.

---

## 2. The LogPulse Solution Topology

```
[ Multi-Vendor Log Stream: Syslog, JSON, HDFS, Nginx ]
                      │
                      ▼ HTTP POST /api/v1/ingest (Batch payloads)
[ Ingestion API Gateway (Node.js/Express) ] ── (Zod validation, Redis token bucket limiter, <5ms 202 response)
                      │
                      ▼ Pipelined XADD (MAXLEN ~ 1,000,000)
[ In-Memory Stream Buffer (Redis 7 Streams) ] ─ (`stream:logs:raw`, PEL tracking, DLQ for poison pills)
                      │
                      ▼ XREADGROUP (group:parsers)
[ Micro-Batch Parser Workers (TypeScript) ] ── (Auto-detection, ECS/OTel normalization)
          │                                │
          ▼ (Flush 500 logs / 100ms)       ▼ (Hourly compressed .jsonl.gz)
[ Hot Tier: PostgreSQL 16 ]             [ Cold Tier: MinIO / S3 ]
  - Range partitioned by Day              - Long-term audit archive
  - GIN indexed attributes JSONB          - Queryable via Athena/DuckDB
  - Sandboxed Read-Only AI Role           - Zero table bloat
          │
          ▼ Windowed Event Count Matrix
[ ML Anomaly Engine (Python / FastAPI) ] ───── (Drain3 template mining + Isolation Forest on LogHub HDFS)
          │
          ▼ Triggers when Anomaly Score < -0.15
[ Autonomous Incident Triage Agent (LangGraph) ]
  1. Parse Alert & Extract Window
  2. Execute Read-Only SQL Diagnostic Queries
  3. Correlate with MITRE ATT&CK Framework
  4. Human-in-the-Loop Checkpoint (UI Approval Gate)
  5. Generate Markdown Forensic Postmortem
          │
          ▼
[ Command Center Dashboard (Next.js 15) ] ───── (TanStack Virtual for 100k+ logs, live charts, triage UI)
```

---

## 3. Technology Stack & Architectural Justifications

| Component | Technology | Why Chosen Over Alternatives |
| :--- | :--- | :--- |
| **Monorepo** | **pnpm Workspaces + TypeScript** | Strict type safety across ingestion, schemas, database, and workers with lightning-fast builds. |
| **Ingestion Buffer** | **Redis 7 Streams** | Sub-millisecond latency (<1ms), consumer groups, PEL crash recovery, and 1/10th the memory overhead of Apache Kafka. |
| **Hot Storage** | **PostgreSQL 16 (Partitioned)** | Native JSONB with GIN indexing, daily range partitioning (`PARTITION BY RANGE (timestamp)`), zero licensing costs, avoiding the 8GB+ idle JVM footprint of Elasticsearch. |
| **Cold Storage** | **MinIO (Local) / AWS S3** | Compressed `.jsonl.gz` historical archives for cheap forensic retention without database table bloat. |
| **ORM / Querying** | **Drizzle ORM + pg** | Zero-overhead, near-raw SQL execution, supporting multi-row unnested batch inserts (`UNNEST(...)`). |
| **ML Engine** | **Python (Scikit-Learn IsolationForest + Drain3)** | Unsupervised tree-based anomaly isolation running in ~4ms/window without requiring heavy GPU infrastructure (achieving ~90% F1-score vs 51% keyword baseline). |
| **AI Incident Agent** | **LangGraph (Python)** | Explicit cyclic state machines, state checkpointing (`MemorySaver`), and native Human-in-the-Loop (`interrupt_before`) review gates. |
| **Frontend** | **Next.js 15 + TanStack Virtual** | Keeps only ~30 DOM nodes rendered while scrolling through 100,000+ log lines. |

---

## 4. Current Implementation State

### Phase 0: Workspace & Docker Foundation (COMPLETED)
- **Monorepo Structure:** Fully configured with `pnpm-workspace.yaml`, `tsconfig.base.json`, `.env.example`, `.env`.
- **Docker Compose:**
  - `postgres:16-alpine`: Runs `docker/postgres/init/01-init.sql`. Creates partitioned table `logs_normalized`, daily partitions, GIN indexes on `attributes`, `incident_reports` table, and sandboxed role `logpulse_agent_readonly` with `statement_timeout = '2000'`.
  - `redis:7-alpine`: Configured via `docker/redis/redis.conf` with AOF persistence, 512MB RAM cap, and `noeviction` policy.
  - `minio/minio`: S3 object storage with auto-provisioning container creating `logpulse-cold-archive`.
- **Core Packages:**
  - `@logpulse/schema`: OpenTelemetry/ECS schemas (`NormalizedLogSchema`, `IngestPayloadSchema`, `IncidentReportSchema`, stream constants).
  - `@logpulse/database`: Drizzle ORM schemas, admin write pool (`db`), and sandboxed read-only pool (`dbReadOnly`).

### Phase 1: High-Speed Ingestion API & Redis Streams Producer (COMPLETED)
- **Modular Ingestion API (`apps/ingest-api/src/`):**
  - `config/env.ts`: Centralized environment configurations.
  - `lib/redis.ts`: Reconnecting `ioredis` client.
  - `services/limiter.service.ts`: Redis atomic sliding-minute token bucket rate limiter (5,000 logs/min per host/token).
  - `services/producer.service.ts`: Pipelined `XADD` inserting batches into `stream:logs:raw` with approximate memory trimming (`MAXLEN ~ 1,000,000`) in **one single network roundtrip**.
  - `middlewares/validate.middleware.ts`: Zod validation middleware rejecting malformed payloads with HTTP 400.
  - `controllers/health.controller.ts` & `routes/health.routes.ts`: `GET /health` with Redis ping check.
  - `controllers/ingest.controller.ts` & `routes/ingest.routes.ts`: `POST /api/v1/ingest` returning `202 Accepted` in `< 5ms`.
  - `app.ts` & `server.ts`: Express application wiring and listener on port 4000.
- **Benchmark Simulator:**
  - `scripts/replay-logs.ts` (runnable via `pnpm replay`): Streams realistic multi-format logs (HDFS, Syslog, Nginx, JSON) into the Ingest API to measure throughput and latency.
- **Web App Scaffolding:**
  - Minimal Next.js 15 setup (`apps/web`) ensuring root `pnpm build` compiles cleanly across all packages.

---

## 5. Next Implementation Roadmap

### Phase 2: TypeScript Worker Pool & Multi-Format Parsing Engine *(NEXT UP)*
- Located in `services/parser-workers/`.
- Consume from `stream:logs:raw` via Redis Consumer Group `group:parsers` using `XREADGROUP`.
- Auto-detect log formats and extract variables into OpenTelemetry/ECS schema:
  - **RFC 5424 Syslog** (priority, facility, timestamp, hostname, app-name, procid, msgid).
  - **JSON structured logs** (parsing arbitrary keys into `attributes JSONB`).
  - **HDFS distributed cluster logs** (date, time, pid, level, component, content).
  - **Nginx/Apache web access logs** (remote IP, method, path, status, bytes, user-agent).
- **Crash Recovery & Dead-Letter Queue (DLQ):**
  - Read with `noack: false` to track messages in the Pending Entries List (PEL).
  - Background janitor running `XAUTOCLAIM` for unacknowledged messages after worker crash.
  - Quarantine poison pills failing >3 retries to `stream:logs:dead-letter` with stack trace.

### Phase 3: Storage Engine & Micro-Batching
- Implement in-memory accumulator: flush every **500 logs OR 100ms**.
- Multi-row unnested `INSERT` into partitioned PostgreSQL (`SELECT * FROM UNNEST(...)`).
- Stream hourly GZIP compressed chunks (`.jsonl.gz`) to MinIO/S3 cold tier.

### Phase 4: Python ML Anomaly Detection Service
- Located in `services/anomaly-detector/` (FastAPI).
- Drain3 prefix tree event template mining on LogHub HDFS benchmark logs.
- Event count feature vector extraction over sliding windows.
- Pre-trained `IsolationForest` scoring anomalies (< -0.15 triggers alert).

### Phase 5: LangGraph Autonomous Incident Triage Agent
- Located in `services/triage-agent/`.
- 5-node cyclic `StateGraph`:
  1. `triage_alert`: Extract anomaly window and affected service.
  2. `fetch_context_logs`: Execute read-only SQL diagnostic queries against `logs_normalized`.
  3. `correlate_threat`: Match patterns against MITRE ATT&CK techniques.
  4. `human_approval_gate`: Enforce pause via `interrupt_before=["human_approval_gate"]`.
  5. `publish_postmortem`: Generate structured Markdown postmortem upon analyst approval.

### Phase 6: Next.js 15 Command Center Dashboard
- Virtualized log table using `@tanstack/react-virtual` (100k+ rows).
- Real-time ingestion velocity and error rate charts.
- Incident review interface with one-click "Approve Mitigation" / "Dismiss".

### Phase 7: Deployment & CI/CD
- GitHub Actions pipeline, Docker containerization, AWS deployment roadmap.

---

## 6. Coding & Engineering Rules for Collaborating Agents

When writing or refactoring code for this project, you **MUST** adhere to the following user rules and engineering guidelines:

1. **Commit Message Rule (CRITICAL):**
   * **DO NOT** use conventional commit prefixes (e.g., `feat:`, `chore:`, `fix:`, `refactor:`, `docs:`).
   * Write plain, descriptive imperative messages, e.g.:
     * `"Implement multi-format parser workers with Redis consumer groups"`
     * `"Add unnested PostgreSQL batch insert and MinIO archiver"`
2. **File Modularity Rule:**
   * **Keep files small and focused (under 35–50 lines per file whenever possible).**
   * Divide concerns cleanly into `config/`, `lib/`, `services/`, `controllers/`, `middlewares/`, and `routes/`.
   * Avoid monolithic single-file implementations.
3. **Database Security & Sandbox Rule:**
   * Ingestion workers and maintenance tasks use `db` (`adminPool`).
   * **All AI agent diagnostic queries MUST connect via `dbReadOnly` (`readOnlyPool`)**, bound to the `logpulse_agent_readonly` role with a 2-second timeout ceiling.
4. **Verification Rule:**
   * After implementing changes, always run:
     ```bash
     pnpm -r run typecheck
     pnpm -r run build
     ```
   * Ensure 0 TypeScript errors before considering a task complete.

---

## 7. Key Project Commands Cheat Sheet

```bash
# Infrastructure
docker compose up -d              # Start PostgreSQL, Redis, and MinIO
docker compose down               # Stop infrastructure containers

# Development
pnpm dev:ingest                   # Start Ingestion API on http://localhost:4000
pnpm dev:workers                  # Start Parser Worker pool
pnpm dev:web                      # Start Next.js 15 Dashboard

# Testing & Verification
pnpm replay                       # Run benchmark log replay simulator
pnpm -r run typecheck             # Typecheck all workspace packages
pnpm -r run build                 # Build all packages and apps
```
