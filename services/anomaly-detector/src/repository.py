from datetime import datetime, timedelta, timezone
from typing import Any

import psycopg2
import psycopg2.extras


def _parse_stream_id(event_id: str | None) -> tuple[int, int]:
    if not event_id or "-" not in event_id:
        return (0, 0)
    parts = event_id.split("-", 1)
    if parts[0].isdigit() and parts[1].isdigit():
        return (int(parts[0]), int(parts[1]))
    return (0, 0)


class AnomalyRepository:
    """PostgreSQL data access for fetching log windows, backfilling templates, and writing incidents."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url

    def _connect(self):
        return psycopg2.connect(self._database_url)

    def fetch_recent_logs(self, minutes: int = 30, limit: int = 20_000) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc) - timedelta(minutes=minutes)
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(
                """
                SELECT id::text AS id, event_id, timestamp, ingested_at, service_name, hostname, level, message, event_template
                FROM logs_normalized
                WHERE ingested_at >= %s
                ORDER BY
                  CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 1)::bigint ELSE 0 END ASC,
                  CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 2)::bigint ELSE 0 END ASC,
                  id ASC
                LIMIT %s
                """,
                (since, limit),
            )
            return [dict(r) for r in cur.fetchall()]

    def fetch_logs_after_cursor(
        self,
        since_ingested_at: datetime,
        last_event_id: str,
        last_id: str,
        settle_delay_sec: float = 0.5,
        watermark_event_id: str | None = None,
        watermark_inclusive: bool = True,
        limit: int = 5_000,
    ) -> list[dict[str, Any]]:
        c_ms, c_seq = _parse_stream_id(last_event_id)
        with self._connect() as conn, conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            if watermark_event_id:
                w_ms, w_seq = _parse_stream_id(watermark_event_id)
                seq_cmp = "s_seq <= %s" if watermark_inclusive else "s_seq < %s"
                cur.execute(
                    f"""
                    WITH ordered AS (
                      SELECT
                        id::text AS id, event_id, timestamp, ingested_at, service_name, hostname, level, message, event_template,
                        CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 1)::bigint ELSE 0 END AS s_ms,
                        CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 2)::bigint ELSE 0 END AS s_seq
                      FROM logs_normalized
                      WHERE ingested_at >= %s
                    )
                    SELECT id, event_id, timestamp, ingested_at, service_name, hostname, level, message, event_template
                    FROM ordered
                    WHERE (s_ms > %s OR (s_ms = %s AND (s_seq > %s OR (s_seq = %s AND id > %s))))
                      AND (s_ms < %s OR (s_ms = %s AND {seq_cmp}))
                    ORDER BY s_ms ASC, s_seq ASC, id ASC
                    LIMIT %s
                    """,
                    (since_ingested_at, c_ms, c_ms, c_seq, c_seq, last_id, w_ms, w_ms, w_seq, limit),
                )
            else:
                cur.execute(
                    """
                    WITH ordered AS (
                      SELECT
                        id::text AS id, event_id, timestamp, ingested_at, service_name, hostname, level, message, event_template,
                        CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 1)::bigint ELSE 0 END AS s_ms,
                        CASE WHEN event_id ~ '^[0-9]+-[0-9]+$' THEN split_part(event_id, '-', 2)::bigint ELSE 0 END AS s_seq
                      FROM logs_normalized
                      WHERE ingested_at >= %s
                        AND ingested_at <= NOW() - make_interval(secs => %s)
                    )
                    SELECT id, event_id, timestamp, ingested_at, service_name, hostname, level, message, event_template
                    FROM ordered
                    WHERE (s_ms > %s OR (s_ms = %s AND (s_seq > %s OR (s_seq = %s AND id > %s))))
                    ORDER BY s_ms ASC, s_seq ASC, id ASC
                    LIMIT %s
                    """,
                    (since_ingested_at, max(0.0, settle_delay_sec), c_ms, c_ms, c_seq, c_seq, last_id, limit),
                )
            return [dict(r) for r in cur.fetchall()]

    def backfill_event_templates(self, rows: list[tuple[str, str, datetime]]) -> None:
        if not rows:
            return
        with self._connect() as conn, conn.cursor() as cur:
            psycopg2.extras.execute_batch(
                cur,
                """
                UPDATE logs_normalized
                SET event_template = %s
                WHERE id = %s::uuid AND timestamp = %s AND event_template IS NULL
                """,
                rows,
                page_size=200,
            )

    def create_incident_if_new(
        self,
        title: str,
        severity: str,
        anomaly_score: float,
        root_cause_summary: str,
        cited_log_ids: list[str],
        cooldown_sec: int = 30,
    ) -> str | None:
        since = datetime.now(timezone.utc) - timedelta(seconds=cooldown_sec)
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT id::text FROM incident_reports
                WHERE title = %s AND detected_at >= %s AND status IN ('TRIAGING', 'AWAITING_APPROVAL')
                LIMIT 1
                """,
                (title, since),
            )
            if cur.fetchone() is not None:
                return None

            cur.execute(
                """
                INSERT INTO incident_reports (title, severity, status, anomaly_score, root_cause_summary, cited_log_ids)
                VALUES (%s, %s, 'TRIAGING', %s, %s, %s::uuid[])
                RETURNING id::text
                """,
                (title, severity, anomaly_score, root_cause_summary, cited_log_ids[:25]),
            )
            row = cur.fetchone()
            return row[0] if row else None
