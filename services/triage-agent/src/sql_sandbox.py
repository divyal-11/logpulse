import re
from datetime import datetime, timedelta, timezone
from typing import Any

import psycopg2
import psycopg2.extras

_FORBIDDEN_SQL = re.compile(
    r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|EXECUTE|CALL)\b",
    re.IGNORECASE,
)


def validate_readonly_sql(sql: str) -> str:
    """Layer-1 SQL guard rejecting non-SELECT statements, stacked queries, and DDL/DML keywords."""
    cleaned = sql.strip()
    if ";" in cleaned.rstrip(";"):
        raise ValueError("Stacked SQL statements are forbidden in diagnostic sandbox")
    normalized = cleaned.rstrip(";").strip()
    if not normalized.upper().startswith(("SELECT", "WITH")):
        raise ValueError("Only SELECT/WITH diagnostic queries are permitted")
    if _FORBIDDEN_SQL.search(normalized):
        raise ValueError("Forbidden DDL/DML keyword detected in diagnostic query")
    return normalized


class ReadOnlySqlSandbox:
    """Diagnostic SQL runner backed by PostgreSQL's logpulse_agent_readonly sandbox role."""

    def __init__(self, database_ro_url: str) -> None:
        self._ro_url = database_ro_url

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        safe_sql = validate_readonly_sql(sql)
        with psycopg2.connect(self._ro_url) as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(safe_sql, params)
            return [dict(r) for r in cur.fetchall()]

    def health_check(self) -> bool:
        try:
            rows = self.query("SELECT 1 AS ok")
            return bool(rows and rows[0].get("ok") == 1)
        except Exception:
            return False

    def fetch_surrounding_logs(
        self,
        cited_log_ids: list[str],
        detected_at: datetime,
        window_minutes: int = 10,
        limit: int = 60,
    ) -> list[dict[str, Any]]:
        if cited_log_ids:
            rows = self.query(
                """
                SELECT id::text AS id, timestamp, service_name, hostname, level, format, event_template, message
                FROM logs_normalized
                WHERE id = ANY(%s::uuid[])
                ORDER BY timestamp ASC
                LIMIT %s
                """,
                (cited_log_ids, limit),
            )
            if rows:
                return rows

        start_ts = detected_at.astimezone(timezone.utc) - timedelta(minutes=window_minutes)
        end_ts = detected_at.astimezone(timezone.utc) + timedelta(minutes=window_minutes)
        return self.query(
            """
            SELECT id::text AS id, timestamp, service_name, hostname, level, format, event_template, message
            FROM logs_normalized
            WHERE ingested_at BETWEEN %s AND %s
            ORDER BY ingested_at DESC
            LIMIT %s
            """,
            (start_ts, end_ts, limit),
        )

    def fetch_service_baseline_stats(
        self,
        service_name: str,
        detected_at: datetime,
        window_minutes: int = 10,
        baseline_minutes: int = 60,
    ) -> dict[str, Any]:
        """Read-only aggregation comparing baseline rate prior to incident against window context."""
        inc_start = detected_at.astimezone(timezone.utc) - timedelta(minutes=window_minutes)
        base_start = detected_at.astimezone(timezone.utc) - timedelta(minutes=baseline_minutes)
        rows = self.query(
            """
            SELECT
              COUNT(*)::int AS baseline_logs,
              COUNT(*) FILTER (WHERE level IN ('ERROR', 'FATAL'))::int AS baseline_errors,
              COUNT(DISTINCT hostname)::int AS baseline_hosts,
              COUNT(DISTINCT event_template)::int AS baseline_templates
            FROM logs_normalized
            WHERE service_name = %s
              AND ingested_at >= %s
              AND ingested_at < %s
            """,
            (service_name, base_start, inc_start),
        )
        return dict(rows[0]) if rows else {"baseline_logs": 0, "baseline_errors": 0, "baseline_hosts": 0, "baseline_templates": 0}

    def fetch_template_prevalence(
        self,
        templates: list[str],
        service_name: str,
        detected_at: datetime,
        baseline_minutes: int = 60,
    ) -> dict[str, int]:
        """Counts how many times suspicious event_templates already appeared in baseline normal traffic."""
        clean_templates = [t for t in templates if t][:10]
        if not clean_templates:
            return {}
        cutoff = detected_at.astimezone(timezone.utc) - timedelta(minutes=5)
        since = detected_at.astimezone(timezone.utc) - timedelta(minutes=baseline_minutes)
        rows = self.query(
            """
            SELECT event_template, COUNT(*)::int AS cnt
            FROM logs_normalized
            WHERE service_name = %s
              AND event_template = ANY(%s)
              AND ingested_at >= %s
              AND ingested_at < %s
            GROUP BY event_template
            """,
            (service_name, clean_templates, since, cutoff),
        )
        return {str(r["event_template"]): int(r["cnt"]) for r in rows if r.get("event_template")}
