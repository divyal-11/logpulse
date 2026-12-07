import asyncio
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import logging
import math
from typing import Any

from .config import DetectorConfig
from .model import AnomalyModelEngine
from .repository import AnomalyRepository

logger = logging.getLogger("logpulse.anomaly.loop")


def partition_into_windows(logs: list[dict[str, Any]], window_sec: int, min_logs: int) -> tuple[list[list[dict[str, Any]]], list[dict[str, Any]]]:
    buckets: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    for row in logs:
        ts = row.get("ingested_at") or row.get("timestamp")
        epoch = ts.timestamp() if isinstance(ts, datetime) else datetime.now(timezone.utc).timestamp()
        service = str(row.get("service_name", "unknown"))
        buckets[(service, int(math.floor(epoch / max(1, window_sec))))].append(row)

    ready: list[list[dict[str, Any]]] = []
    carryover: list[dict[str, Any]] = []
    for rows in buckets.values():
        if len(rows) >= min_logs:
            ready.append(rows)
        else:
            carryover.extend(rows)
    return ready, carryover


def partition_for_training(
    logs: list[dict[str, Any]],
    window_sec: int,
    min_logs: int,
    target_windows: int = 8,
) -> list[list[dict[str, Any]]]:
    ready, _ = partition_into_windows(logs, window_sec, min_logs)
    if len(ready) >= target_windows:
        return ready

    # Fallback when fast replay ingests all baseline logs inside 1-2 time buckets.
    by_service: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in logs:
        by_service[str(row.get("service_name", "unknown"))].append(row)

    chunks: list[list[dict[str, Any]]] = []
    for service_rows in by_service.values():
        step = max(min_logs, len(service_rows) // max(target_windows, 1))
        for i in range(0, len(service_rows), step):
            piece = service_rows[i : i + step]
            if len(piece) >= min_logs:
                chunks.append(piece)
    return chunks if len(chunks) >= 3 else ready


class DetectorLoop:
    """Background polling loop that auto-bootstraps baseline training and emits incident reports on anomalies."""

    def __init__(
        self,
        cfg: DetectorConfig,
        repo: AnomalyRepository,
        engine_ref: dict[str, AnomalyModelEngine],
        watermark_provider: Any | None = None,
    ) -> None:
        self._cfg = cfg
        self._repo = repo
        self._engine_ref = engine_ref
        self._watermark_provider = watermark_provider
        self._running = False
        self._task: asyncio.Task[None] | None = None
        self._cursor_ts = datetime.now(timezone.utc)
        self._cursor_event_id = "0-0"
        self._cursor_id = ""
        self._bootstrap_logs: list[dict[str, Any]] = []
        self._pending_logs: list[dict[str, Any]] = []

    def reset_cursor(self, since: datetime | None = None) -> None:
        self._cursor_ts = since or datetime.now(timezone.utc)
        self._cursor_event_id = "0-0"
        self._cursor_id = ""
        self._bootstrap_logs.clear()
        self._pending_logs.clear()

    def step_once(self) -> int:
        watermark = self._watermark_provider.get_watermark() if self._watermark_provider else None
        wm_id, wm_inclusive = watermark if watermark is not None else (None, True)
        rows = self._repo.fetch_logs_after_cursor(
            self._cursor_ts,
            self._cursor_event_id,
            self._cursor_id,
            settle_delay_sec=self._cfg.settle_delay_sec,
            watermark_event_id=wm_id,
            watermark_inclusive=wm_inclusive,
        )
        if not rows:
            return 0

        # Advance scan floor with a 30s safety lookback so concurrent workers finishing slightly out of order
        # are still ordered deterministically by Redis Stream ID (s_ms, s_seq, id).
        newest_ingested = max(r["ingested_at"] for r in rows)
        safe_floor = newest_ingested - timedelta(seconds=30)
        if safe_floor > self._cursor_ts:
            self._cursor_ts = safe_floor
        self._cursor_event_id = str(rows[-1].get("event_id") or "0-0")
        self._cursor_id = rows[-1]["id"]
        engine = self._engine_ref["engine"]

        if not engine.is_trained:
            self._bootstrap_logs.extend(rows)
            windows = partition_for_training(
                self._bootstrap_logs,
                self._cfg.window_sec,
                self._cfg.min_window_logs,
                self._cfg.min_train_windows,
            )
            if len(windows) >= self._cfg.min_train_windows:
                summary = engine.fit(windows, contamination=self._cfg.contamination)
                engine.save(self._cfg.model_path)
                self._bootstrap_logs.clear()
                logger.info("Auto-trained IsolationForest baseline: %s", summary)
            return 0

        combined = self._pending_logs + rows
        windows, carryover = partition_into_windows(combined, self._cfg.window_sec, self._cfg.min_window_logs)
        self._pending_logs = carryover[-500:]
        incidents_created = 0

        for window in windows:
            result = engine.score_window(window)
            template_updates = [
                (tpl, str(r["id"]), r["timestamp"])
                for r, tpl in zip(window, result.mined_templates)
                if r.get("event_template") is None
            ]
            self._repo.backfill_event_templates(template_updates)

            if result.is_anomaly:
                service = str(window[0].get("service_name", "unknown"))
                title = f"Sequence/Distribution Anomaly on {service}"
                summary = (
                    f"IsolationForest flagged {len(window)} logs on {service} "
                    f"(score={result.anomaly_score}, severity={result.severity}, "
                    f"burst_repeat={result.features['burst_repeat_ratio']:.2f}, "
                    f"bigram_novelty={result.features['seq_bigram_novelty']:.2f}, "
                    f"unseen_ratio={result.features['unseen_template_ratio']:.2f})."
                )
                incident_id = self._repo.create_incident_if_new(
                    title=title,
                    severity=result.severity,
                    anomaly_score=result.anomaly_score,
                    root_cause_summary=summary,
                    cited_log_ids=[str(r["id"]) for r in window],
                    cooldown_sec=self._cfg.incident_cooldown_sec,
                )
                if incident_id:
                    incidents_created += 1
                    logger.warning("Created incident %s (%s)", incident_id, title)
        return incidents_created

    async def start(self) -> None:
        self._running = True

        async def _run() -> None:
            while self._running:
                try:
                    await asyncio.to_thread(self.step_once)
                except Exception as exc:  # pragma: no cover - runtime safety
                    logger.error("Detector loop error: %s", exc)
                await asyncio.sleep(self._cfg.poll_interval_sec)

        self._task = asyncio.create_task(_run())

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
