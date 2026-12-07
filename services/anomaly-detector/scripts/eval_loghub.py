import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src.miner import TemplateMinerService  # noqa: E402
from src.model import AnomalyModelEngine  # noqa: E402

BGL_LINE = re.compile(
    r"^(?P<label>\S+)\s+\d+\s+\S+\s+(?P<node>\S+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(?P<level>[A-Z]+)\s+(?P<msg>.*)$"
)


def parse_bgl(path: Path) -> list[dict]:
    rows = []
    for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        m = BGL_LINE.match(raw.strip())
        if not m:
            continue
        lvl = m.group("level").upper()
        norm_lvl = "FATAL" if lvl in {"FATAL", "FAILURE"} else ("ERROR" if lvl in {"ERROR", "SEVERE"} else ("WARN" if lvl in {"WARN", "WARNING"} else "INFO"))
        rows.append({
            "is_anomaly": m.group("label") != "-",
            "label": m.group("label"),
            "hostname": m.group("node"),
            "level": norm_lvl,
            "message": m.group("msg").strip(),
        })
    return rows


def count_templates(lines: list[str]) -> int:
    miner = TemplateMinerService()
    for line in lines:
        miner.mine(line, learn=True)
    return miner.cluster_count


def _score_metrics(eval_normal: list[list[dict]], anom_windows: list[list[dict]], predicate) -> dict:
    fp = sum(1 for w in eval_normal if predicate(w))
    tn = len(eval_normal) - fp
    tp = sum(1 for w in anom_windows if predicate(w))
    fn = len(anom_windows) - tp

    precision = tp / max(1, tp + fp)
    recall = tp / max(1, tp + fn)
    f1 = (2 * precision * recall) / max(1e-9, precision + recall)
    fp_rate_per_100 = (fp / max(1, len(eval_normal))) * 100.0
    return {
        "TP": tp,
        "FP": fp,
        "TN": tn,
        "FN": fn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "fpPer100NormalWindows": round(fp_rate_per_100, 2),
    }


def _eval_zero_error_suite(hdfs_lines: list[str], ssh_lines: list[str]) -> dict:
    """Compares Drain3 + IsolationForest vs ERROR/FATAL keyword rule on zero-ERROR behavioral anomalies."""
    normal_ssh_rows = [
        {"hostname": "ssh-01", "level": "INFO", "message": line}
        for line in ssh_lines
        if "Accepted " in line or "session opened" in line or "session closed" in line
    ]
    attack_ssh_rows = [
        {"hostname": "ssh-01", "level": "WARN", "message": line}
        for line in ssh_lines
        if "Failed password" in line or "Invalid user" in line
    ]

    window_size = 30
    ssh_norm_windows = [normal_ssh_rows[i : i + window_size] for i in range(0, len(normal_ssh_rows) - window_size + 1, window_size)]
    # Fallback minimal trace if filtered normal SSH entries are sparse
    if len(ssh_norm_windows) < 6:
        ssh_norm_windows = [
            [{"hostname": f"app-0{(i % 2) + 1}", "level": "INFO", "message": m} for m in [
                f"User {100 + j} authenticated from 10.0.1.{10 + (j % 10)}",
                f"Receiving block blk_{1000 + j} src: 10.0.1.1:50010 dest: 10.0.1.2:50010",
                f"PacketResponder 1 for block blk_{1000 + j} terminating",
                f"Received block blk_{1000 + j} of size 67108864 from /10.0.1.1",
            ] for _ in range(7)]
            for i in range(12)
            for j in [i]
        ]

    train_split = max(3, int(len(ssh_norm_windows) * 0.6))
    train_norm = ssh_norm_windows[:train_split]
    eval_norm = ssh_norm_windows[train_split:]

    engine = AnomalyModelEngine()
    engine.fit(train_norm, contamination=0.05)

    # Zero-ERROR anomalies: (1) Real OpenSSH Failed-password/Invalid-user bursts, (2) Reversed HDFS block order
    attack_windows = [attack_ssh_rows[i : i + window_size] for i in range(0, min(len(attack_ssh_rows), 150) - window_size + 1, window_size)]
    hdfs_order_swaps = [
        [
            {"hostname": "dn-01", "level": "INFO", "message": f"Received block blk_{500 + i} of size 67108864 from /10.0.1.1"},
            {"hostname": "dn-01", "level": "INFO", "message": f"User {200 + i} authenticated from 10.0.1.11"},
            {"hostname": "dn-01", "level": "INFO", "message": f"PacketResponder 1 for block blk_{500 + i} terminating"},
            {"hostname": "dn-01", "level": "INFO", "message": f"Receiving block blk_{500 + i} src: 10.0.1.1:50010 dest: 10.0.1.2:50010"},
        ] * 5
        for i in range(5)
    ]
    zero_err_anoms = attack_windows + hdfs_order_swaps

    return {
        "evalNormalWindows": len(eval_norm),
        "evalZeroErrorAnomalyWindows": len(zero_err_anoms),
        "drain3IsolationForest": _score_metrics(eval_norm, zero_err_anoms, lambda w: engine.score_window(w).is_anomaly),
        "baselineErrorFatalRule": _score_metrics(
            eval_norm,
            zero_err_anoms,
            lambda w: any(r["level"] in {"ERROR", "FATAL"} for r in w),
        ),
    }


def main():
    data_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/data/loghub")
    bgl_rows = parse_bgl(data_dir / "BGL_2k.log")
    hdfs_lines = [l.strip() for l in (data_dir / "HDFS_2k.log").read_text(encoding="utf-8", errors="ignore").splitlines() if l.strip()]
    ssh_lines = [l.strip() for l in (data_dir / "OpenSSH_2k.log").read_text(encoding="utf-8", errors="ignore").splitlines() if l.strip()]

    window_size = 20
    windows = [bgl_rows[i : i + window_size] for i in range(0, len(bgl_rows) - window_size + 1, window_size)]
    normal_windows = [w for w in windows if not any(r["is_anomaly"] for r in w)]
    anom_windows = [w for w in windows if any(r["is_anomaly"] for r in w)]

    split_reports = {}
    for ratio in (0.5, 0.6, 0.7):
        split = max(3, int(len(normal_windows) * ratio))
        train_windows = normal_windows[:split]
        eval_normal = normal_windows[split:]

        engine = AnomalyModelEngine()
        train_info = engine.fit(train_windows, contamination=0.05)

        split_reports[f"train_{int(ratio * 100)}pct"] = {
            "trainNormalWindows": len(train_windows),
            "evalNormalWindows": len(eval_normal),
            "evalAnomalyWindows": len(anom_windows),
            "drain3IsolationForest": _score_metrics(eval_normal, anom_windows, lambda w: engine.score_window(w).is_anomaly),
            "baselineErrorFatalRule": _score_metrics(
                eval_normal,
                anom_windows,
                lambda w: any(r["level"] in {"ERROR", "FATAL"} for r in w),
            ),
            "trainSummary": train_info,
        }

    report = {
        "drain3Templates": {
            "BGL_2k_lines": len(bgl_rows),
            "BGL_2k_uniqueTemplates": count_templates([r["message"] for r in bgl_rows]),
            "HDFS_2k_lines": len(hdfs_lines),
            "HDFS_2k_uniqueTemplates": count_templates(hdfs_lines),
            "OpenSSH_2k_lines": len(ssh_lines),
            "OpenSSH_2k_uniqueTemplates": count_templates(ssh_lines),
        },
        "bglMultiSplitChronologicalEval": {
            "totalParsedRows": len(bgl_rows),
            "groundTruthAnomalousRows": sum(1 for r in bgl_rows if r["is_anomaly"]),
            "windowSize": window_size,
            "splits": split_reports,
        },
        "zeroErrorBehavioralEval": _eval_zero_error_suite(hdfs_lines, ssh_lines),
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
