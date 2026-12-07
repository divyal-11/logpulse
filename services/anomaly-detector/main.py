from contextlib import asynccontextmanager
import os
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from src.config import load_config
from src.detector_loop import DetectorLoop, partition_for_training
from src.model import AnomalyModelEngine
from src.repository import AnomalyRepository
from src.watermark import RedisWatermarkProvider

cfg = load_config()
repo = AnomalyRepository(cfg.database_url)
engine_ref: dict[str, AnomalyModelEngine] = {
    "engine": AnomalyModelEngine.load(cfg.model_path) or AnomalyModelEngine()
}
watermark_provider = (
    RedisWatermarkProvider(cfg.redis_url, cfg.redis_stream_raw, cfg.redis_parser_group)
    if cfg.redis_url
    else None
)
loop = DetectorLoop(cfg, repo, engine_ref, watermark_provider=watermark_provider)


@asynccontextmanager
async def lifespan(_: FastAPI):
    if cfg.enable_loop:
        await loop.start()
    yield
    await loop.stop()


app = FastAPI(title="LogPulse Anomaly Detector", version="0.2.0", lifespan=lifespan)


class LogObservation(BaseModel):
    message: str
    level: str = "INFO"
    hostname: str = "unknown-host"


class AnomalyScoreRequest(BaseModel):
    session_id: str
    event_templates: list[str] = []
    logs: list[LogObservation] = []


class TrainRequest(BaseModel):
    lookback_minutes: int = 30
    window_sec: int = 10
    contamination: float = 0.05
    windows: list[list[LogObservation]] | None = None


@app.get("/health")
def health_check():
    engine = engine_ref["engine"]
    return {
        "status": "healthy",
        "service": "anomaly-detector",
        "model_loaded": engine.is_trained,
        "windows_trained": engine.windows_trained,
        "unique_templates": engine.miner.cluster_count if engine.is_trained else 0,
    }


@app.post("/train")
def train_model(req: TrainRequest | None = None):
    payload = req or TrainRequest()
    if payload.windows is not None:
        windows = [[obs.model_dump() for obs in w] for w in payload.windows]
    else:
        raw_logs = repo.fetch_recent_logs(minutes=payload.lookback_minutes)
        windows = partition_for_training(raw_logs, payload.window_sec, cfg.min_window_logs, cfg.min_train_windows)

    if len(windows) < 3:
        raise HTTPException(status_code=400, detail=f"Need at least 3 baseline windows to train (found {len(windows)})")

    new_engine = AnomalyModelEngine()
    summary = new_engine.fit(windows, contamination=payload.contamination)
    new_engine.save(cfg.model_path)
    engine_ref["engine"] = new_engine
    loop.reset_cursor()

    return {"model_loaded": True, **summary}


@app.post("/score")
def score_sequence(req: AnomalyScoreRequest):
    engine = engine_ref["engine"]
    if not engine.is_trained:
        raise HTTPException(status_code=503, detail="Anomaly model not trained yet")

    if req.logs:
        result = engine.score_window([obs.model_dump() for obs in req.logs])
    elif req.event_templates:
        result = engine.score_templates(req.event_templates)
    else:
        raise HTTPException(status_code=400, detail="Provide either logs or event_templates")

    return {
        "session_id": req.session_id,
        "is_anomaly": result.is_anomaly,
        "anomaly_score": result.anomaly_score,
        "decision_score": result.decision_score,
        "severity": result.severity,
        "features": result.features,
        "detected_patterns": result.detected_patterns,
    }


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("ANOMALY_DETECTOR_PORT", str(cfg.port)))
    uvicorn.run(app, host="0.0.0.0", port=port)
