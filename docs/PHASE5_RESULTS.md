# Phase 5 — Autonomous Incident Triage (`services/triage-agent`)

Measured on **2026-12-07** in containerized Docker Compose (`logpulse-triage-agent` running Python `3.12.16` with `langgraph 1.2.25`, `langchain`, `fastapi`, and `psycopg2`).

---

## 1. Architecture & Security Sandbox

* **Two-Layer Read-Only Diagnostic Sandbox & Multi-Tool SQL ([`sql_sandbox.py`](../services/triage-agent/src/sql_sandbox.py)):**
  1. *Application SQL Guard:* Rejects stacked statements (`;`), non-`SELECT`/`WITH` statements, and mutation keywords (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `GRANT`, `REVOKE`, `COPY`, `EXECUTE`, `CALL`).
  2. *PostgreSQL Role Sandbox:* Connects via `DATABASE_RO_URL` (`logpulse_agent_readonly` in [`01-init.sql`](../docker/postgres/init/01-init.sql)), enforcing `SELECT`-only table grants and `statement_timeout = '2000'` ms.
  3. *Multi-Tool Investigation:* Executes `fetch_surrounding_logs`, `fetch_service_baseline_stats`, and `fetch_template_prevalence` to measure incident deviation vs baseline rate and suppress false alarms on frequent normal templates.
* **LangGraph Stateful Workflow with HITL Breakpoint ([`graph.py`](../services/triage-agent/src/graph.py)):**
  * Compiles a `StateGraph` with `MemorySaver` and `interrupt_before=["finalize_decision"]`:
    `gather_evidence` -> `analyze_patterns` -> `correlate_mitre` -> `stage_for_review` *(pauses at `AWAITING_APPROVAL`)* -> `finalize_decision` *(resumes on human `APPROVE`/`DISMISS`)*.
  * **Restart Persistence Behavior (`MemorySaver` caveat & Postgres fallback):** LangGraph's `MemorySaver` stores thread state in process RAM and is **not durable across container restarts**. To avoid stranding incidents staged at `AWAITING_APPROVAL` after a restart, `submit_review` inspects `graph.get_state(config)` first; when `finalize_decision` is absent from in-memory `MemorySaver` state, it **falls back to PostgreSQL**: calls `repo.fetch_by_id(incident_id)`, appends the analyst note directly to the stored `root_cause_summary`, and calls `repo.finalize_decision(...)` to persist `APPROVED` or `DISMISSED` in `incident_reports` without replaying graph nodes.
* **TF-IDF MITRE RAG, Optional LLM Synthesis & Grounding Guard ([`mitre.py`](../services/triage-agent/src/mitre.py), [`llm_reasoner.py`](../services/triage-agent/src/llm_reasoner.py)):**
  * Retrieves top-3 MITRE ATT&CK profiles across an 8-technique KB via TF-IDF cosine similarity + indicator matching (`T1003`, `T1110`, `T1048`, `T1068`, `T1499`, `T1059`, `T1078`, `T1071`).
  * Assigns evidence-backed confidence (`HIGH` / `MEDIUM` / `LOW`), abstains cleanly (`UNMAPPED - Insufficient Evidence`) on empty evidence, benign/test qualifiers (`test harness`, `dry-run`, `pen-test`), high baseline template prevalence, or conflicting techniques, and sanitizes prompt-injection payloads inside untrusted log strings.
  * When `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `OLLAMA_BASE_URL` is configured, runs structured JSON synthesis verified by `verify_llm_triage_grounding` (rejecting any hallucinated log UUIDs or invalid techniques and falling back to grounded RAG output).

---

## 2. Unit & Adversarial Agent Evaluations (`pytest` & `eval_agent.py`)

Run inside `logpulse-triage-agent` via `docker compose run --rm --no-deps triage-agent pytest -v` ([`test_triage.py`](../services/triage-agent/tests/test_triage.py)) and `python scripts/eval_agent.py` ([`eval_agent.py`](../services/triage-agent/scripts/eval_agent.py)):

* **`pytest` (`7/7` passed in `0.51 s`):**
  1. `test_sql_sandbox_blocks_mutations_and_injection`: Verified `SELECT` passes while `DELETE`, `DROP`, `UPDATE`, `INSERT`, and stacked SQL injection are blocked.
  2. `test_mitre_attack_correlation`: Verified credential dump (`T1003`), brute force (`T1110`), and bulk export (`T1048`) mappings.
  3. `test_langgraph_hitl_pause_and_resume`: Verified graph execution pauses cleanly before `finalize_decision` (`status=AWAITING_APPROVAL`) and resumes on `APPROVE` (`status=APPROVED`).
  4. `test_fastapi_triage_and_review_endpoints`: Verified `/health` (`graph_ready: True`), `/incidents/{id}/triage`, and `/incidents/{id}/review` (`DISMISSED`).
  5. `test_mitre_abstains_on_empty_or_weak_unmatched_evidence`: Verified `evidence_count=0` and sparse unmatched logs return `abstained=True`, `confidence="LOW"`, and `UNMAPPED - Insufficient Evidence`.
  6. `test_langgraph_abstention_on_missing_evidence_preserves_uncertainty`: Verified full `TriageWorkflow` preserves uncertainty (`[ABSTAINED | Confidence: LOW]`) on empty SQL retrieval.
  7. `test_agent_abstains_on_ambiguous_benign_context_and_resists_prompt_injection`: Verified benign/test qualifiers, high baseline prevalence suppression, prompt-injection sanitization while keeping `AWAITING_APPROVAL`, and `verify_llm_triage_grounding` rejection of fabricated UUIDs.
* **Regression Tests Written Alongside Technique List (`eval_agent.py`, `0.92 ms` offline deterministic path):**
  * **Attack regression cases (`6/6`):** Matched crafted `T1003`, `T1110`, `T1048`, `T1068`, `T1499`, and `T1059` templates authored alongside `MITRE_KB` (regression check for keyword/TF-IDF wiring, not independent external generalization).
  * **Empty & ambiguous/misleading regression cases (`8/8`):** Abstained (`UNMAPPED - Insufficient Evidence`, `LOW`) on all 8 empty, benign-qualified (`test harness`, `dry-run`, `pen-test`), high-baseline, and sparse conflicting cases (`0` false `HIGH`-confidence attributions).
  * **Adversarial checks:** `promptInjectionSanitized = true`, `hallucinatedCitationRejected = true` (offline unit guard verification).

---

## 3. Live End-to-End Pipeline & Sandbox Test (`pnpm test:phase5:triage`)

Run with [`scripts/test-phase5-triage.ts`](../scripts/test-phase5-triage.ts) across containerized `ingest-api`, `parser-worker`, `anomaly-detector`, `triage-agent`, `postgres`, and `redis`:

| Step | Check | Measured Result |
| :--- | :--- | :--- |
| **DB Read-Only Sandbox** | Direct queries as `logpulse_agent_readonly` | `SELECT` allowed; `DELETE` rejected (`SQLSTATE 42501`); `INSERT` rejected (`SQLSTATE 42501`) |
| **Health Check** | `GET http://127.0.0.1:8001/health` | `status="healthy"`, `graph_ready=true`, `readonly_db="connected"` |
| **Autonomous Triage Chain** | `180` normal logs -> `/train` -> `80` `INFO` `/etc/shadow` probe logs via `POST /api/v1/ingest` -> `AWAITING_APPROVAL` | End-to-end time to `AWAITING_APPROVAL`: **`1,731 ms`** |
| **LangGraph Draft Output** | Inspect staged `incident_reports` row | `status="AWAITING_APPROVAL"`, `severity="HIGH"`, `anomaly_score=0.72`, `mitre_attack_technique="T1003 - OS Credential Dumping"`, `Mode: hybrid_rag_deterministic`, `Confidence: HIGH`, `tools=['fetch_surrounding_logs', 'fetch_service_baseline_stats', 'fetch_template_prevalence']`, `mitigationCount=3`, `citedLogCount=25` |
| **HITL Approval** | `POST /incidents/{id}/review` (`APPROVE`, `analyst="divya-soc"`) | `status="APPROVED"`, `approved_by="divya-soc"`, evidence breakdown + analyst note persisted in `root_cause_summary` |

---

## 4. Reproduction Steps

```powershell
# 1. Build triage-agent container and run pytest unit tests
docker compose build triage-agent
docker compose run --rm --no-deps triage-agent pytest -v

# 2. Run live full-pipeline Phase 5 triage & HITL test
pnpm test:phase5:triage
```
