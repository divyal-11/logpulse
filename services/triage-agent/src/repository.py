from typing import Any

import psycopg2
import psycopg2.extras


class IncidentRepository:
    """Admin persistence strictly for updating incident_reports workflow status and triage outputs."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url

    def _connect(self):
        return psycopg2.connect(self._database_url)

    def fetch_pending_triaging(self, limit: int = 10) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                SELECT id::text AS id, title, severity, status, detected_at, anomaly_score,
                       root_cause_summary, mitre_attack_technique, mitigation_steps,
                       cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at, created_at
                FROM incident_reports
                WHERE status = 'TRIAGING'
                ORDER BY detected_at ASC
                LIMIT %s
                """,
                (limit,),
            )
            return [dict(r) for r in cur.fetchall()]

    def fetch_by_id(self, incident_id: str) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                SELECT id::text AS id, title, severity, status, detected_at, anomaly_score,
                       root_cause_summary, mitre_attack_technique, mitigation_steps,
                       cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at, created_at
                FROM incident_reports
                WHERE id = %s::uuid
                """,
                (incident_id,),
            )
            row = cur.fetchone()
            return dict(row) if row else None

    def list_incidents(self, status: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            if status:
                cur.execute(
                    """
                    SELECT id::text AS id, title, severity, status, detected_at, anomaly_score,
                           root_cause_summary, mitre_attack_technique, mitigation_steps,
                           cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at, created_at
                    FROM incident_reports
                    WHERE status = %s
                    ORDER BY detected_at DESC
                    LIMIT %s
                    """,
                    (status, limit),
                )
            else:
                cur.execute(
                    """
                    SELECT id::text AS id, title, severity, status, detected_at, anomaly_score,
                           root_cause_summary, mitre_attack_technique, mitigation_steps,
                           cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at, created_at
                    FROM incident_reports
                    ORDER BY detected_at DESC
                    LIMIT %s
                    """,
                    (limit,),
                )
            return [dict(r) for r in cur.fetchall()]

    def save_triage_draft(
        self,
        incident_id: str,
        root_cause_summary: str,
        mitre_attack_technique: str,
        mitigation_steps: list[str],
        cited_log_ids: list[str],
    ) -> None:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                UPDATE incident_reports
                SET status = 'AWAITING_APPROVAL',
                    root_cause_summary = %s,
                    mitre_attack_technique = %s,
                    mitigation_steps = %s,
                    cited_log_ids = %s::uuid[]
                WHERE id = %s::uuid
                """,
                (root_cause_summary, mitre_attack_technique, mitigation_steps, cited_log_ids, incident_id),
            )

    def finalize_decision(
        self,
        incident_id: str,
        final_status: str,
        approved_by: str,
        root_cause_summary: str | None = None,
    ) -> dict[str, Any] | None:
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                UPDATE incident_reports
                SET status = %s,
                    approved_by = %s,
                    approved_at = NOW(),
                    root_cause_summary = COALESCE(%s, root_cause_summary)
                WHERE id = %s::uuid
                RETURNING id::text AS id, title, severity, status, detected_at, anomaly_score,
                          root_cause_summary, mitre_attack_technique, mitigation_steps,
                          cited_log_ids::text[] AS cited_log_ids, approved_by, approved_at, created_at
                """,
                (final_status, approved_by, root_cause_summary, incident_id),
            )
            row = cur.fetchone()
            return dict(row) if row else None
