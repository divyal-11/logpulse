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


def main():
    data_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/data/loghub")
    bgl_rows = parse_bgl(data_dir / "BGL_2k.log")
    hdfs_lines = [l.strip() for l in (data_dir / "HDFS_2k.log").read_text(encoding="utf-8", errors="ignore").splitlines() if l.strip()]
    ssh_lines = [l.strip() for l in (data_dir / "OpenSSH_2k.log").read_text(encoding="utf-8", errors="ignore").splitlines() if l.strip()]

    window_size = 20
    windows = [bgl_rows[i : i + window_size] for i in range(0, len(bgl_rows) - window_size + 1, window_size)]
    normal_windows = [w for w in windows if not any(r["is_anomaly"] for r in w)]
    anom_windows = [w for w in windows if any(r["is_anomaly"] for r in w)]

    split = max(3, int(len(normal_windows) * 0.6))
    train_windows = normal_windows[:split]
    eval_normal = normal_windows[split:]

    engine = AnomalyModelEngine()
    train_info = engine.fit(train_windows, contamination=0.05)

    fp = sum(1 for w in eval_normal if engine.score_window(w).is_anomaly)
    tn = len(eval_normal) - fp
    tp = sum(1 for w in anom_windows if engine.score_window(w).is_anomaly)
    fn = len(anom_windows) - tp

    precision = tp / max(1, tp + fp)
    recall = tp / max(1, tp + fn)
    f1 = (2 * precision * recall) / max(1e-9, precision + recall)

    report = {
        "drain3Templates": {
            "BGL_2k_lines": len(bgl_rows),
            "BGL_2k_uniqueTemplates": count_templates([r["message"] for r in bgl_rows]),
            "HDFS_2k_lines": len(hdfs_lines),
            "HDFS_2k_uniqueTemplates": count_templates(hdfs_lines),
            "OpenSSH_2k_lines": len(ssh_lines),
            "OpenSSH_2k_uniqueTemplates": count_templates(ssh_lines),
        },
        "bglLabeledEval": {
            "totalParsedRows": len(bgl_rows),
            "groundTruthAnomalousRows": sum(1 for r in bgl_rows if r["is_anomaly"]),
            "windowSize": window_size,
            "trainNormalWindows": len(train_windows),
            "evalNormalWindows": len(eval_normal),
            "evalAnomalyWindows": len(anom_windows),
            "TP": tp,
            "FP": fp,
            "TN": tn,
            "FN": fn,
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
            "trainSummary": train_info,
        },
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
