from contextlib import asynccontextmanager
import os
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from src.config import load_config
from src.graph import TriageWorkflow
from src.llm_reasoner import LlmTriageReasoner
from src.repository import IncidentRepository
from src.sql_sandbox import ReadOnlySqlSandbox
from src.triage_loop import TriageLoop

cfg = load_config()
repo = IncidentRepository(cfg.database_url)
sandbox = ReadOnlySqlSandbox(cfg.database_ro_url)
reasoner = LlmTriageReasoner(
    provider=cfg.llm_provider,
    model=cfg.llm_model,
    openai_api_key=cfg.openai_api_key,
    gemini_api_key=cfg.gemini_api_key,
    ollama_base_url=cfg.ollama_base_url,
)
workflow = TriageWorkflow(
    sandbox=sandbox,
    repo=repo,
    surrounding_minutes=cfg.surrounding_minutes,
    reasoner=reasoner,
)
loop = TriageLoop(cfg=cfg, repo=repo, workflow=workflow)


@asynccontextmanager
async def lifespan(_: FastAPI):
    if cfg.enable_loop:
        await loop.start()
    yield
    await loop.stop()


app = FastAPI(title="LogPulse Incident Triage Agent", version="0.2.0", lifespan=lifespan)


class ReviewRequest(BaseModel):
    decision: Literal["APPROVE", "DISMISS"]
    analyst: str = "soc-analyst"
    notes: str = ""


@app.get("/health")
def health_check():
    ro_ok = sandbox.health_check()
    return {
        "status": "healthy",
        "service": "triage-agent",
        "graph_ready": workflow.graph is not None,
        "readonly_db": "connected" if ro_ok else "disconnected",
    }


@app.get("/incidents")
def list_incidents(status: str | None = None, limit: int = 50):
    return {"incidents": repo.list_incidents(status=status, limit=limit)}


@app.get("/incidents/{incident_id}")
def get_incident(incident_id: str):
    row = repo.fetch_by_id(incident_id)
    if not row:
        raise HTTPException(status_code=404, detail="Incident not found")
    return row


@app.post("/incidents/{incident_id}/triage")
def trigger_triage(incident_id: str):
    incident = repo.fetch_by_id(incident_id)
    if not incident:
        raise HTTPException(status_code=404, detail="Incident not found")
    workflow.run_triage(incident)
    return repo.fetch_by_id(incident_id)


@app.post("/incidents/{incident_id}/review")
def review_incident(incident_id: str, req: ReviewRequest):
    incident = repo.fetch_by_id(incident_id)
    if not incident:
        raise HTTPException(status_code=404, detail="Incident not found")
    workflow.submit_review(
        incident_id=incident_id,
        decision=req.decision,
        analyst=req.analyst,
        notes=req.notes,
    )
    return repo.fetch_by_id(incident_id)


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("TRIAGE_AGENT_PORT", str(cfg.port)))
    uvicorn.run(app, host="0.0.0.0", port=port)
