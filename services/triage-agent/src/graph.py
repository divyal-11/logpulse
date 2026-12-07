from collections import Counter
from datetime import datetime, timezone
from typing import Any, TypedDict

from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph

from .llm_reasoner import LlmTriageReasoner, detect_prompt_injection, sanitize_untrusted_log
from .mitre import ALLOWED_MITRE_TECHNIQUES, correlate_mitre_attack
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
    baseline_stats: dict[str, Any]
    template_prevalence: dict[str, int]
    tool_trace: list[dict[str, Any]]
    prompt_injection_detected: bool
    reasoning_mode: str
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
    """Compiled LangGraph state machine with multi-tool RO SQL diagnostics, RAG/LLM synthesis & HITL breakpoint."""

    def __init__(
        self,
        sandbox: ReadOnlySqlSandbox,
        repo: IncidentRepository,
        surrounding_minutes: int = 10,
        reasoner: LlmTriageReasoner | None = None,
    ) -> None:
        self._sandbox = sandbox
        self._repo = repo
        self._surrounding_minutes = surrounding_minutes
        self._reasoner = reasoner or LlmTriageReasoner(provider="deterministic")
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

        baseline_stats: dict[str, Any] = {"baseline_logs": 0, "baseline_errors": 0, "baseline_hosts": 0, "baseline_templates": 0}
        if hasattr(self._sandbox, "fetch_service_baseline_stats") and service_name != "unknown-service":
            try:
                baseline_stats = self._sandbox.fetch_service_baseline_stats(
                    service_name=service_name,
                    detected_at=detected_at,
                    window_minutes=self._surrounding_minutes,
                )
            except Exception:
                pass

        trace = list(state.get("tool_trace") or [])
        trace.append({"tool": "fetch_surrounding_logs", "rows": len(logs)})
        trace.append({"tool": "fetch_service_baseline_stats", "baseline_logs": baseline_stats.get("baseline_logs", 0)})
        return {
            "surrounding_logs": logs,
            "cited_log_ids": cited,
            "service_name": service_name,
            "baseline_stats": baseline_stats,
            "tool_trace": trace,
        }

    def _analyze_patterns(self, state: TriageGraphState) -> dict[str, Any]:
        logs = state.get("surrounding_logs") or []
        templates = [str(r.get("event_template") or r.get("message") or "") for r in logs]
        top_patterns = [tpl for tpl, _ in Counter(templates).most_common(5) if tpl]
        levels = dict(Counter(str(r.get("level") or "INFO") for r in logs))
        hosts = sorted({str(r.get("hostname") or "unknown-host") for r in logs})

        raw_messages = [str(r.get("message") or "") for r in logs]
        inj_detected = detect_prompt_injection(raw_messages)

        ts_raw = state.get("anomaly_timestamp")
        try:
            detected_at = datetime.fromisoformat(str(ts_raw).replace("Z", "+00:00"))
        except Exception:
            detected_at = datetime.now(timezone.utc)

        prevalence: dict[str, int] = {}
        service_name = str(state.get("service_name") or "unknown-service")
        if hasattr(self._sandbox, "fetch_template_prevalence") and top_patterns and service_name != "unknown-service":
            try:
                prevalence = self._sandbox.fetch_template_prevalence(top_patterns, service_name, detected_at)
            except Exception:
                prevalence = {}

        trace = list(state.get("tool_trace") or [])
        trace.append({"tool": "fetch_template_prevalence", "matched_baseline_templates": len(prevalence)})
        return {
            "detected_patterns": top_patterns,
            "level_counts": levels,
            "affected_hosts": hosts,
            "template_prevalence": prevalence,
            "prompt_injection_detected": inj_detected,
            "tool_trace": trace,
        }

    def _correlate_mitre(self, state: TriageGraphState) -> dict[str, Any]:
        logs = state.get("surrounding_logs") or []
        messages = [sanitize_untrusted_log(str(r.get("message") or "")) for r in logs]
        patterns = list(state.get("detected_patterns") or [])
        title = str(state.get("title") or "")
        service = str(state.get("service_name") or "unknown-service")
        hosts = ", ".join(state.get("affected_hosts") or ["unknown-host"])
        levels = state.get("level_counts") or {}
        baseline_stats = state.get("baseline_stats") or {}
        prevalence = state.get("template_prevalence") or {}
        max_prevalence = max(prevalence.values(), default=0)

        corr = correlate_mitre_attack(
            messages=messages,
            patterns=patterns,
            title=title,
            evidence_count=len(logs),
            baseline_template_hits=max_prevalence,
        )

        # Optional LLM structured synthesis guarded by citation-grounding verification
        technique = corr.technique
        confidence = corr.confidence
        abstained = corr.abstained
        hypothesis = corr.hypothesis
        mitigations = list(corr.mitigations)
        reasoning_mode = "hybrid_rag_deterministic"

        if not corr.abstained and self._reasoner.is_llm_enabled and logs:
            llm_out, llm_status = self._reasoner.synthesize(
                title=title,
                service=service,
                logs=logs,
                rag_candidates=corr.retrieved_candidates,
                baseline_stats=baseline_stats,
                allowed_techniques=ALLOWED_MITRE_TECHNIQUES,
            )
            reasoning_mode = llm_status
            if llm_out is not None:
                technique = llm_out.technique
                confidence = llm_out.confidence
                abstained = llm_out.abstain
                hypothesis = llm_out.hypothesis
                if llm_out.mitigations:
                    mitigations = llm_out.mitigations

        indicators_str = ", ".join(corr.matched_indicators) if corr.matched_indicators else "none"
        verdict = "ABSTAINED" if abstained else "CORRELATED"
        inj_note = " injection_directives_sanitized=true;" if state.get("prompt_injection_detected") else ""
        tool_names = [t.get("tool", "sql") for t in (state.get("tool_trace") or [])]
        summary = (
            f"[{verdict} | Confidence: {confidence} | Mode: {reasoning_mode}] {hypothesis} "
            f"Observed evidence: service={service}; hosts=[{hosts}]; "
            f"evidence_logs={len(logs)}; cited_ids={len(state.get('cited_log_ids') or [])}; "
            f"baseline_logs={baseline_stats.get('baseline_logs', 0)}; levels={levels}; "
            f"indicators=[{indicators_str}]; tools={tool_names};{inj_note} "
            f"top_pattern=\"{sanitize_untrusted_log(patterns[0], 140) if patterns else 'n/a'}\"."
        )
        return {
            "mitre_attack_technique": technique,
            "triage_confidence": confidence,
            "abstained": abstained,
            "evidence_indicators": corr.matched_indicators,
            "reasoning_mode": reasoning_mode,
            "proposed_mitigation": mitigations,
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
