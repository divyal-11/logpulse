import asyncio
import logging

from .config import TriageConfig
from .graph import TriageWorkflow
from .repository import IncidentRepository

logger = logging.getLogger("logpulse.triage.loop")


class TriageLoop:
    """Polls incident_reports for TRIAGING incidents and advances them through LangGraph to AWAITING_APPROVAL."""

    def __init__(self, cfg: TriageConfig, repo: IncidentRepository, workflow: TriageWorkflow) -> None:
        self._cfg = cfg
        self._repo = repo
        self._workflow = workflow
        self._running = False
        self._task: asyncio.Task[None] | None = None

    def step_once(self) -> int:
        pending = self._repo.fetch_pending_triaging()
        processed = 0
        for incident in pending:
            self._workflow.run_triage(incident)
            processed += 1
            logger.info("Triaged incident %s -> AWAITING_APPROVAL", incident["id"])
        return processed

    async def start(self) -> None:
        self._running = True

        async def _run() -> None:
            while self._running:
                try:
                    await asyncio.to_thread(self.step_once)
                except Exception as exc:  # pragma: no cover - runtime safety
                    logger.error("Triage loop error: %s", exc)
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
