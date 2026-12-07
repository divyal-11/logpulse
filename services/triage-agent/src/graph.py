from collections import Counter
from datetime import datetime, timezone
from typing import Any, TypedDict

from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph

from .mitre import correlate_mitre_attack
from .repository import IncidentRepository
from .sql_sandbox import ReadOnlySqlSandbox


class TriageGraphState(TypedDict, total=False):
    incident_id: str
    title: str
    severity: str
    anomaly_timestamp: str
    anomaly_score: float
    cited_log_ids: list[str]
    surrounding_logs: list[dict[str, Any]]
    service_name: str
    detected_patterns: list[str]
    level_counts: dict[str, int]
    affected_hosts: list[str]
    mitre_attack_technique: str
    triage_confidence: str
    abstained: bool
    evidence_indicators: list[str]
    root_cause_summary: str
    proposed_mitigation: list[str]
    status: str
    human_decision: str
    approved_by: str
    analyst_notes: str
    final_postmortem: str


class TriageWorkflow:
    """Compiled LangGraph state machine with PostgreSQL RO diagnostics and HITL breakpoint."""

    def __init__(
        self,
        sandbox: ReadOnlySqlSandbox,
        repo: IncidentRepository,
        surrounding_minutes: int = 10,
    ) -> None:
        self._sandbox = sandbox
        self._repo = repo
        self._surrounding_minutes = surrounding_minutes
        self._checkpointer = MemorySaver()
        self.graph = self._build_graph()

    def _build_graph(self):
        builder = StateGraph(TriageGraphState)
        builder.add_node("gather_evidence", self._gather_evidence)
        builder.add_node("analyze_patterns", self._analyze_patterns)
        builder.add_node("correlate_mitre", self._correlate_mitre)
        builder.add_node("stage_for_review", self._stage_for_review)
        builder.add_node("finalize_decision", self._finalize_decision)

        builder.add_edge(START, "gather_evidence")
        builder.add_edge("gather_evidence", "analyze_patterns")
        builder.add_edge("analyze_patterns", "correlate_mitre")
        builder.add_edge("correlate_mitre", "stage_for_review")
        builder.add_edge("stage_for_review", "finalize_decision")
        builder.add_edge("finalize_decision", END)

        return builder.compile(
            checkpointer=self._checkpointer,
            interrupt_before=["finalize_decision"],
        )

    def _gather_evidence(self, state: TriageGraphState) -> dict[str, Any]:
        ts_raw = state.get("anomaly_timestamp")
        try:
            detected_at = datetime.fromisoformat(str(ts_raw).replace("Z", "+00:00"))
        except Exception:
            detected_at = datetime.now(timezone.utc)

        logs = self._sandbox.fetch_surrounding_logs(
            cited_log_ids=list(state.get("cited_log_ids") or []),
            detected_at=detected_at,
            window_minutes=self._surrounding_minutes,
        )
        cited = list(state.get("cited_log_ids") or [])
        if not cited and logs:
            cited = [str(r["id"]) for r in logs[:25]]

        service_name = state.get("service_name") or (str(logs[0]["service_name"]) if logs else "unknown-service")
        return {"surrounding_logs": logs, "cited_log_ids": cited, "service_name": service_name}

    def _analyze_patterns(self, state: TriageGraphState) -> dict[str, Any]:
        logs = state.get("surrounding_logs") or []
        templates = [str(r.get("event_template") or r.get("message") or "") for r in logs]
        top_patterns = [tpl for tpl, _ in Counter(templates).most_common(5) if tpl]
        levels = dict(Counter(str(r.get("level") or "INFO") for r in logs))
        hosts = sorted({str(r.get("hostname") or "unknown-host") for r in logs})
        return {"detected_patterns": top_patterns, "level_counts": levels, "affected_hosts": hosts}

    def _correlate_mitre(self, state: TriageGraphState) -> dict[str, Any]:
        logs = state.get("surrounding_logs") or []
        messages = [str(r.get("message") or "") for r in logs]
        patterns = list(state.get("detected_patterns") or [])
        title = str(state.get("title") or "")
        service = str(state.get("service_name") or "unknown-service")
        hosts = ", ".join(state.get("affected_hosts") or ["unknown-host"])
        levels = state.get("level_counts") or {}

        corr = correlate_mitre_attack(
            messages=messages,
            patterns=patterns,
            title=title,
            evidence_count=len(logs),
        )
        indicators_str = ", ".join(corr.matched_indicators) if corr.matched_indicators else "none"
        verdict = "ABSTAINED" if corr.abstained else "CORRELATED"
        summary = (
            f"[{verdict} | Confidence: {corr.confidence}] {corr.hypothesis} "
            f"Observed evidence: service={service}; hosts=[{hosts}]; "
            f"evidence_logs={len(logs)}; cited_ids={len(state.get('cited_log_ids') or [])}; "
            f"levels={levels}; indicators=[{indicators_str}]; "
            f"top_pattern=\"{patterns[0] if patterns else 'n/a'}\"."
        )
        return {
            "mitre_attack_technique": corr.technique,
            "triage_confidence": corr.confidence,
            "abstained": corr.abstained,
            "evidence_indicators": corr.matched_indicators,
            "proposed_mitigation": corr.mitigations,
            "root_cause_summary": summary,
        }

    def _stage_for_review(self, state: TriageGraphState) -> dict[str, Any]:
        self._repo.save_triage_draft(
            incident_id=str(state["incident_id"]),
            root_cause_summary=str(state.get("root_cause_summary") or ""),
            mitre_attack_technique=str(state.get("mitre_attack_technique") or ""),
            mitigation_steps=list(state.get("proposed_mitigation") or []),
            cited_log_ids=list(state.get("cited_log_ids") or []),
        )
        return {"status": "AWAITING_APPROVAL"}

    def _finalize_decision(self, state: TriageGraphState) -> dict[str, Any]:
        decision = str(state.get("human_decision") or "APPROVE").upper()
        final_status = "APPROVED" if decision == "APPROVE" else "DISMISSED"
        analyst = str(state.get("approved_by") or "soc-analyst")
        notes = str(state.get("analyst_notes") or "").strip()
        summary = str(state.get("root_cause_summary") or "")
        if notes:
            summary = f"{summary} Analyst note ({analyst}): {notes}"

        self._repo.finalize_decision(
            incident_id=str(state["incident_id"]),
            final_status=final_status,
            approved_by=analyst,
            root_cause_summary=summary,
        )
        return {"status": final_status, "final_postmortem": summary}

    def run_triage(self, incident: dict[str, Any]) -> dict[str, Any]:
        detected_at = incident.get("detected_at")
        ts_str = detected_at.isoformat() if isinstance(detected_at, datetime) else str(detected_at or "")
        initial: TriageGraphState = {
            "incident_id": str(incident["id"]),
            "title": str(incident["title"]),
            "severity": str(incident["severity"]),
            "anomaly_timestamp": ts_str,
            "anomaly_score": float(incident["anomaly_score"]),
            "cited_log_ids": list(incident.get("cited_log_ids") or []),
            "status": str(incident.get("status") or "TRIAGING"),
        }
        config = {"configurable": {"thread_id": str(incident["id"])}}
        return self.graph.invoke(initial, config=config)

    def submit_review(
        self,
        incident_id: str,
        decision: str,
        analyst: str,
        notes: str = "",
    ) -> dict[str, Any]:
        normalized = decision.upper()
        if normalized not in {"APPROVE", "DISMISS"}:
            raise ValueError("Decision must be APPROVE or DISMISS")

        config = {"configurable": {"thread_id": incident_id}}
        snapshot = self.graph.get_state(config)
        if snapshot and "finalize_decision" in (snapshot.next or ()):
            self.graph.update_state(
                config,
                {
                    "human_decision": normalized,
                    "approved_by": analyst,
                    "analyst_notes": notes,
                },
            )
            return self.graph.invoke(None, config=config)

        # Fallback if container restarted after staging AWAITING_APPROVAL in Postgres
        existing = self._repo.fetch_by_id(incident_id)
        if not existing:
            raise KeyError(f"Incident {incident_id} not found")
        final_status = "APPROVED" if normalized == "APPROVE" else "DISMISSED"
        summary = str(existing.get("root_cause_summary") or "")
        if notes.strip():
            summary = f"{summary} Analyst note ({analyst}): {notes.strip()}"
        updated = self._repo.finalize_decision(incident_id, final_status, analyst, summary)
        return updated or {}
