import os
from pathlib import Path
import sys

# Ensure tests run cleanly without requiring live Postgres or background polling loop
os.environ["ANOMALY_ENABLE_LOOP"] = "false"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402
from src.miner import TemplateMinerService  # noqa: E402
from src.model import AnomalyModelEngine  # noqa: E402
import main as app_module  # noqa: E402


def _normal_window(offset: int = 0) -> list[dict]:
    msgs = [
        f"User {100 + offset} authenticated from 10.0.1.{10 + (offset % 20)}",
        f"Loaded catalog page {1 + (offset % 5)} in 12 ms",
        f"Added item {500 + offset} to cart session {900 + offset}",
        f"Verified stock inventory for sku {30 + (offset % 4)}",
        f"Payment authorized amount 42 ms tx {8000 + offset}",
        f"Order confirmation sent for order {4000 + offset}",
    ]
    return [
        {"message": m, "level": "INFO", "hostname": f"web-0{(idx % 2) + 1}"}
        for idx, m in enumerate(msgs)
    ]


def test_drain3_template_masking():
    miner = TemplateMinerService()
    k1, t1 = miner.mine("Receiving block blk_-1608999 src: 10.250.19.102:54106 dest: 10.250.19.102:50010")
    k2, t2 = miner.mine("Receiving block blk_9991112 src: 192.168.1.50:9000 dest: 10.0.0.1:80")
    assert k1 == k2
    assert t1 == t2
    assert "<BLK>" in t1 and "<IP>" in t1


def test_normal_vs_silent_zero_error_anomaly(tmp_path: Path):
    engine = AnomalyModelEngine()
    summary = engine.fit([_normal_window(i) for i in range(12)], contamination=0.05)
    assert summary["windows_trained"] == 12
    assert summary["unique_templates"] >= 5

    model_file = tmp_path / "iforest.joblib"
    engine.save(str(model_file))
    reloaded = AnomalyModelEngine.load(str(model_file))
    assert reloaded is not None and reloaded.is_trained

    normal_res = reloaded.score_window(_normal_window(99))
    assert normal_res.is_anomaly is False

    # Silent zero-ERROR anomaly: 60 repetitive / unseen INFO logs mimicking a stealth probe loop
    silent_anomaly = [
        {
            "message": f"Unexpected admin token probe attempt target /etc/shadow shard {i}",
            "level": "INFO",
            "hostname": "web-01",
        }
        for i in range(60)
    ]
    anom_res = reloaded.score_window(silent_anomaly)
    assert anom_res.features["error_fatal_ratio"] == 0.0
    assert anom_res.is_anomaly is True
    assert anom_res.anomaly_score > normal_res.anomaly_score
    assert anom_res.severity in {"MEDIUM", "HIGH", "CRITICAL"}


def test_fastapi_train_score_and_health(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(app_module.cfg, "model_path", str(tmp_path / "api_iforest.joblib"))
    app_module.engine_ref["engine"] = AnomalyModelEngine()

    client = TestClient(app_module.app)
    assert client.get("/health").json()["model_loaded"] is False

    train_resp = client.post("/train", json={"windows": [_normal_window(i) for i in range(10)]})
    assert train_resp.status_code == 200
    assert train_resp.json()["model_loaded"] is True
    assert client.get("/health").json()["model_loaded"] is True

    norm_resp = client.post("/score", json={"session_id": "s-norm", "logs": _normal_window(42)})
    assert norm_resp.status_code == 200
    assert norm_resp.json()["is_anomaly"] is False

    bad_resp = client.post(
        "/score",
        json={
            "session_id": "s-silent-anom",
            "logs": [
                {"message": f"Unauthorized bulk table dump export slice {i}", "level": "INFO", "hostname": "db-09"}
                for i in range(45)
            ],
        },
    )
    assert bad_resp.status_code == 200
    body = bad_resp.json()
    assert body["is_anomaly"] is True
    assert body["features"]["error_fatal_ratio"] == 0.0


def test_precision_recall_across_normal_and_mixed_anomalies():
    engine = AnomalyModelEngine()
    engine.fit([_normal_window(i) for i in range(20)], contamination=0.05)

    normal_eval = [_normal_window(100 + i) for i in range(20)]

    # 3 distinct realistic anomaly modes (5 windows each = 15 anomaly windows):
    # (1) Pure order reversal / skipped workflow step using KNOWN templates only (zero unseen templates, zero ERRORs)
    order_anomalies = [
        [
            {"message": f"Order confirmation sent for order {4000 + i}", "level": "INFO", "hostname": "web-01"},
            {"message": f"User {100 + i} authenticated from 10.0.1.11", "level": "INFO", "hostname": "web-01"},
            {"message": f"Order confirmation sent for order {4001 + i}", "level": "INFO", "hostname": "web-01"},
            {"message": f"Added item {500 + i} to cart session {900 + i}", "level": "INFO", "hostname": "web-01"},
            {"message": f"Payment authorized amount 42 ms tx {8000 + i}", "level": "INFO", "hostname": "web-01"},
            {"message": f"Loaded catalog page 1 in 12 ms", "level": "INFO", "hostname": "web-01"},
        ]
        for i in range(5)
    ]
    # (2) Brute-force / repetitive retry burst (all INFO/WARN)
    burst_anomalies = [
        [
            {"message": f"Failed password for invalid user admin from 192.168.1.{10 + (j % 3)} port {40000 + j} ssh2", "level": "WARN", "hostname": "ssh-01"}
            for j in range(30)
        ]
        for _ in range(5)
    ]
    # (3) DB error flood
    error_anomalies = [
        [
            {"message": f"Loaded catalog page {j % 3} in 12 ms", "level": "ERROR", "hostname": "web-01"}
            for j in range(12)
        ]
        for _ in range(5)
    ]

    all_anomalies = order_anomalies + burst_anomalies + error_anomalies
    fp = sum(1 for w in normal_eval if engine.score_window(w).is_anomaly)
    tp = sum(1 for w in all_anomalies if engine.score_window(w).is_anomaly)
    fn = len(all_anomalies) - tp

    precision = tp / max(1, tp + fp)
    recall = tp / max(1, tp + fn)
    f1 = (2 * precision * recall) / max(1e-9, precision + recall)

    assert fp <= 1
    assert recall >= 0.90
    assert f1 >= 0.90
    print(f"[Eval] normal={len(normal_eval)} anomalies={len(all_anomalies)} TP={tp} FP={fp} FN={fn} precision={precision:.3f} recall={recall:.3f} f1={f1:.3f}")

