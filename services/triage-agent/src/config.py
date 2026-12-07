from dataclasses import dataclass
import os
from dotenv import load_dotenv

load_dotenv(dotenv_path="../../.env")


@dataclass
class TriageConfig:
    database_url: str
    database_ro_url: str
    port: int
    poll_interval_sec: float
    enable_loop: bool
    surrounding_minutes: int


def load_config() -> TriageConfig:
    return TriageConfig(
        database_url=os.getenv(
            "DATABASE_URL",
            "postgresql://logpulse_admin:logpulse_secure_password@localhost:5432/logpulse",
        ),
        database_ro_url=os.getenv(
            "DATABASE_RO_URL",
            "postgresql://logpulse_agent_readonly:agent_readonly_pass@localhost:5432/logpulse",
        ),
        port=int(os.getenv("TRIAGE_AGENT_PORT", "8001")),
        poll_interval_sec=float(os.getenv("TRIAGE_POLL_INTERVAL_SECONDS", "2")),
        enable_loop=os.getenv("TRIAGE_ENABLE_LOOP", "true").lower() == "true",
        surrounding_minutes=int(os.getenv("TRIAGE_SURROUNDING_MINUTES", "10")),
    )
