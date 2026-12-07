# Phase 6 — Command Center UI (`apps/web`)

Built and verified on **2026-12-07** in containerized Docker Compose (`logpulse-web` on port `3000`) using Next.js `15.1.0`, React `19`, Tailwind CSS, Recharts, `@tanstack/react-virtual`, and Lucide icons.

---

## 1. Visual Design Direction (Option 4 — Precision Ink Dark)

Styled using explicit CSS custom properties in [`globals.css`](../apps/web/src/app/globals.css) paired with `IBM Plex Sans` and `IBM Plex Mono` (`tabular-nums`):
* Matte obsidian/ink canvas (`#090A0C`) with `#111317` surfaces and crisp `1px` `#22262E` hairline borders (no neon glow or frosted glassmorphism).
* Restrained semantic palette: Telemetry Teal (`#14B8A6`) for healthy throughput/Drain3 templates, Signal Amber (`#F59E0B`) for warnings and anomaly score/HITL review gates, and Crimson (`#EF4444`) for `ERROR`/`FATAL`/`CRITICAL` severity.

---

## 2. Implemented Features & Routes

* **Server API Routes (`force-dynamic`):**
  * [`/api/overview`](../apps/web/src/app/api/overview/route.ts): Aggregates `ingest-api`, `anomaly-detector`, `triage-agent`, Redis `XINFO GROUPS` backlog, and read-only `logs_normalized` + `incident_reports` summary/timeline via `readOnlyPool`.
  * [`/api/logs`](../apps/web/src/app/api/logs/route.ts): Filters `logs_normalized` cleanly via parameterized SQL (`service`, `level`, `format`, search `q`, and cited `ids`).
  * [`/api/incidents`](../apps/web/src/app/api/incidents/route.ts) & [`/api/incidents/[id]/review`](../apps/web/src/app/api/incidents/%5Bid%5D/review/route.ts): Lists incidents and forwards analyst `APPROVE` / `DISMISS` decisions directly to `triage-agent`.
  * [`/api/simulate`](../apps/web/src/app/api/simulate/route.ts): Optional UI controls (`Send Normal` / `Inject Probe`) posting mixed-format or probe logs to `ingest-api`.
* **UI Components:**
  * [`TelemetryHeader.tsx`](../apps/web/src/components/TelemetryHeader.tsx): Live service health pills (`5/5`), total logs/lag/open incidents counters, simulation buttons, and `LIVE 3s` polling toggle.
  * [`TelemetryChart.tsx`](../apps/web/src/components/TelemetryChart.tsx): Recharts dual-axis `ComposedChart` stacking normal/warn/error bars with max anomaly score overlay plus Drain3 coverage & PEL counters.
  * [`LogStreamPanel.tsx`](../apps/web/src/components/LogStreamPanel.tsx): `@tanstack/react-virtual` virtualized stream (`36 px` rows), format/level/service/search filters, `Normalized Message` vs `Drain3 Templates` toggle, and expandable forensic JSON/raw inspector.
  * [`IncidentDossierPanel.tsx`](../apps/web/src/components/IncidentDossierPanel.tsx): Incident queue, **5-step horizontal LangGraph HITL progress stepper**, MITRE ATT&CK badge, cited log stream filter button, remediation checklist, and `Approve Incident` / `Dismiss` controls.

---

## 3. Containerized Integration Verification (`pnpm test:phase6:web`)

Run with [`scripts/test-phase6-web.ts`](../scripts/test-phase6-web.ts) against the full 9-container Compose stack:

| Check | Measured Result |
| :--- | :--- |
| **SSR `GET http://127.0.0.1:3000/`** | **`200 OK`** |
| **`GET /api/overview`** | **`5 / 5`** services healthy (`ingest-api`, `redis-streams`, `postgres-hot`, `anomaly-detector`, `triage-agent`), `263` total logs, `1` timeline bucket |
| **`GET /api/logs?format=HDFS`** | Returned **`1`** filtered HDFS block row |
| **`GET /api/logs?ids=...` (Cited logs)** | Returned **`25`** cited UUID log rows matching `cited_log_ids` |
| **`POST /api/incidents/[id]/review`** | Proxied to `triage-agent` and finalized incident **`a7ae25ed-92c3-4ad6-b5ff-99e61937cc85`** -> `status="APPROVED"`, `approved_by="web-qa"` |

*(Live headless Chrome browser inspection could not attach automatically because Chrome remote debugging was not active on the host; opening [http://localhost:3000](http://localhost:3000) shows the live seeded stack directly.)*

---

## 4. Reproduction Steps

```powershell
# 1. Start full stack & seed multi-format logs + open incident
docker compose up -d
pnpm demo:seed

# 2. Run Phase 6 SSR & API integration check
pnpm test:phase6:web
```
