# Phase 5 — Autonomous Incident Triage (`services/triage-agent`)

Measured on **2026-12-07** in containerized Docker Compose (`logpulse-triage-agent` running Python `3.12.16` with `langgraph 1.2.25`, `langchain`, `fastapi`, and `psycopg2`).

---

## 1. Architecture & Security Sandbox

* **Two-Layer Read-Only Diagnostic Sandbox ([`sql_sandbox.py`](../services/triage-agent/src/sql_sandbox.py)):**
  1. *Application SQL Guard:* Rejects stacked statements (`;`), non-`SELECT`/`WITH` statements, and mutation keywords (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `GRANT`, `REVOKE`, `COPY`, `EXECUTE`, `CALL`).
  2. *PostgreSQL Role Sandbox:* Connects via `DATABASE_RO_URL` (`logpulse_agent_readonly` in [`01-init.sql`](../docker/postgres/init/01-init.sql)), enforcing `SELECT`-only table grants and `statement_timeout = '2000'` ms.
* **LangGraph Stateful Workflow with HITL Breakpoint ([`graph.py`](../services/triage-agent/src/graph.py)):**
  * Compiles a `StateGraph` with `MemorySaver` and `interrupt_before=["finalize_decision"]`:
    `gather_evidence` -> `analyze_patterns` -> `correlate_mitre` -> `stage_for_review` *(pauses at `AWAITING_APPROVAL`)* -> `finalize_decision` *(resumes on human `APPROVE`/`DISMISS`)*.
  * Includes a Postgres persistence fallback so human reviews still succeed even if the container restarts while an incident is `AWAITING_APPROVAL`.
* **MITRE ATT&CK Correlation ([`mitre.py`](../services/triage-agent/src/mitre.py)):** Maps detected patterns and log messages deterministically to MITRE ATT&CK techniques (`T1003`, `T1110`, `T1048`, `T1068`, `T1499`, `T1071`) with tailored mitigation steps.
* **Poller & FastAPI Endpoints ([`triage_loop.py`](../services/triage-agent/src/triage_loop.py), [`main.py`](../services/triage-agent/main.py)):**
  * Polls `incident_reports` for `TRIAGING` rows every `TRIAGE_POLL_INTERVAL_SECONDS=2` and advances them to `AWAITING_APPROVAL`.
  * Exposes `GET /health`, `GET /incidents`, `GET /incidents/{id}`, `POST /incidents/{id}/triage`, and `POST /incidents/{id}/review`.

---

## 2. Unit Tests (`pytest`)

Run inside `logpulse-triage-agent` via `docker compose run --rm --no-deps triage-agent pytest -v` ([`test_triage.py`](../services/triage-agent/tests/test_triage.py)):

* **`4/4` passed (`0.59 s`):**
  1. `test_sql_sandbox_blocks_mutations_and_injection`: Verified `SELECT` passes while `DELETE`, `DROP`, `UPDATE`, `INSERT`, and stacked SQL injection are blocked.
  2. `test_mitre_attack_correlation`: Verified credential dump (`T1003`), brute force (`T1110`), and bulk export (`T1048`) mappings.
  3. `test_langgraph_hitl_pause_and_resume`: Verified graph execution pauses cleanly before `finalize_decision` (`status=AWAITING_APPROVAL`) and resumes on `APPROVE` (`status=APPROVED`).
  4. `test_fastapi_triage_and_review_endpoints`: Verified `/health` (`graph_ready: True`), `/incidents/{id}/triage`, and `/incidents/{id}/review` (`DISMISSED`).

---

## 3. Live End-to-End Pipeline & Sandbox Test (`pnpm test:phase5:triage`)

Run with [`scripts/test-phase5-triage.ts`](../scripts/test-phase5-triage.ts) across containerized `ingest-api`, `parser-worker`, `anomaly-detector`, `triage-agent`, `postgres`, and `redis`:

| Step | Check | Measured Result |
| :--- | :--- | :--- |
| **DB Read-Only Sandbox** | Direct queries as `logpulse_agent_readonly` | `SELECT` allowed; `DELETE` rejected (`SQLSTATE 42501`); `INSERT` rejected (`SQLSTATE 42501`) |
| **Health Check** | `GET http://127.0.0.1:8001/health` | `status="healthy"`, `graph_ready=true`, `readonly_db="connected"` |
| **Autonomous Triage Chain** | `180` normal logs -> `/train` -> `80` `INFO` `/etc/shadow` probe logs via `POST /api/v1/ingest` -> `AWAITING_APPROVAL` | End-to-end time to `AWAITING_APPROVAL`: **`1,439 ms`** |
| **LangGraph Draft Output** | Inspect staged `incident_reports` row | `status="AWAITING_APPROVAL"`, `severity="CRITICAL"`, `anomaly_score=0.8`, `mitre_attack_technique="T1003 - OS Credential Dumping"`, `mitigationCount=3`, `citedLogCount=25` |
| **HITL Approval** | `POST /incidents/{id}/review` (`APPROVE`, `analyst="divya-soc"`) | `status="APPROVED"`, `approved_by="divya-soc"`, analyst note appended to `root_cause_summary` |

---

## 4. Reproduction Steps

```powershell
# 1. Build triage-agent container and run pytest unit tests
docker compose build triage-agent
docker compose run --rm --no-deps triage-agent pytest -v

# 2. Run live full-pipeline Phase 5 triage & HITL test
pnpm test:phase5:triage
```
