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
