from dataclasses import dataclass
import os
from dotenv import load_dotenv

load_dotenv(dotenv_path="../../.env")


@dataclass
class DetectorConfig:
    database_url: str
    model_path: str
    port: int
    poll_interval_sec: float
    window_sec: int
    min_window_logs: int
    min_train_windows: int
    contamination: float
    enable_loop: bool
    incident_cooldown_sec: int
    settle_delay_sec: float


def load_config() -> DetectorConfig:
    return DetectorConfig(
        database_url=os.getenv(
            "DATABASE_URL",
            "postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse",
        ),
        model_path=os.getenv("ANOMALY_MODEL_PATH", "/tmp/logpulse_iforest.joblib"),
        port=int(os.getenv("ANOMALY_DETECTOR_PORT", "8000")),
        poll_interval_sec=float(os.getenv("ANOMALY_POLL_INTERVAL_SECONDS", "5")),
        window_sec=int(os.getenv("ANOMALY_WINDOW_SECONDS", "10")),
        min_window_logs=int(os.getenv("ANOMALY_MIN_WINDOW_LOGS", "5")),
        min_train_windows=int(os.getenv("ANOMALY_MIN_TRAIN_WINDOWS", "8")),
        contamination=float(os.getenv("ANOMALY_CONTAMINATION", "0.05")),
        enable_loop=os.getenv("ANOMALY_ENABLE_LOOP", "true").lower() == "true",
        incident_cooldown_sec=int(os.getenv("ANOMALY_INCIDENT_COOLDOWN_SECONDS", "30")),
        settle_delay_sec=float(os.getenv("ANOMALY_SETTLE_DELAY_SECONDS", "0.5")),
    )
