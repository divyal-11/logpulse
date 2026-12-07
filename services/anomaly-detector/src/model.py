from collections import Counter
from dataclasses import dataclass
import os
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from sklearn.ensemble import IsolationForest
from sklearn.preprocessing import StandardScaler

from .features import FEATURE_NAMES, extract_window_features
from .miner import TemplateMinerService


@dataclass
class WindowScoreResult:
    is_anomaly: bool
    anomaly_score: float
    decision_score: float
    severity: str
    features: dict[str, float]
    detected_patterns: list[str]
    mined_templates: list[str]


def _classify_severity(anomaly_score: float, is_anomaly: bool) -> str:
    if not is_anomaly:
        return "LOW"
    if anomaly_score >= 0.75:
        return "CRITICAL"
    if anomaly_score >= 0.62:
        return "HIGH"
    return "MEDIUM"


class AnomalyModelEngine:
    """Drain3 + IsolationForest multivariate anomaly scoring engine."""

    def __init__(self) -> None:
        self.miner = TemplateMinerService()
        self.scaler: StandardScaler | None = None
        self.forest: IsolationForest | None = None
        self.known_templates: set[str] = set()
        self.known_bigrams: set[tuple[str, str]] = set()
        self.windows_trained = 0

    @property
    def is_trained(self) -> bool:
        return self.forest is not None and self.scaler is not None

    def fit(self, windows: list[list[dict[str, Any]]], contamination: float = 0.05) -> dict[str, Any]:
        valid_windows = [w for w in windows if len(w) > 0]
        if len(valid_windows) < 3:
            raise ValueError("Need at least 3 non-empty windows to fit IsolationForest")

        self.miner = TemplateMinerService()
        mined_per_window: list[list[str]] = []
        template_counts: Counter[str] = Counter()
        bigram_counts: Counter[tuple[str, str]] = Counter()

        for window in valid_windows:
            keys = [self.miner.mine(str(row.get("message", "")), learn=True)[0] for row in window]
            mined_per_window.append(keys)
            template_counts.update(set(keys))
            bigram_counts.update(set(zip(keys, keys[1:])))

        # Leave-one-window-out baseline during fit gives IsolationForest non-degenerate variance on novelty metrics.
        rows = []
        for idx, window in enumerate(valid_windows):
            keys = mined_per_window[idx]
            w_templates = set(keys)
            w_bigrams = set(zip(keys, keys[1:]))
            loo_templates = {t for t, c in template_counts.items() if c - (1 if t in w_templates else 0) > 0}
            loo_bigrams = {b for b, c in bigram_counts.items() if c - (1 if b in w_bigrams else 0) > 0}
            vec, _ = extract_window_features(
                template_keys=keys,
                levels=[str(r.get("level", "INFO")) for r in window],
                hostnames=[str(r.get("hostname", "unknown-host")) for r in window],
                known_templates=loo_templates,
                known_bigrams=loo_bigrams,
            )
            rows.append(vec[0])

        X = np.vstack(rows)
        self.scaler = StandardScaler()
        X_scaled = self.scaler.fit_transform(X)
        self.forest = IsolationForest(
            n_estimators=100,
            contamination=contamination,
            random_state=42,
        )
        self.forest.fit(X_scaled)
        self.known_templates = set(template_counts.keys())
        self.known_bigrams = set(bigram_counts.keys())
        self.windows_trained = len(valid_windows)

        return {
            "windows_trained": self.windows_trained,
            "unique_templates": self.miner.cluster_count,
            "known_bigrams": len(self.known_bigrams),
            "feature_count": len(FEATURE_NAMES),
        }

    def score_window(self, logs: list[dict[str, Any]]) -> WindowScoreResult:
        if not self.is_trained or self.forest is None or self.scaler is None:
            raise RuntimeError("Anomaly model is not trained yet")

        mined = self.miner.mine_many([str(r.get("message", "")) for r in logs], learn=False)
        template_keys = [k for k, _ in mined]
        template_strs = [t for _, t in mined]

        return self._score_keys(
            template_keys=template_keys,
            template_strs=template_strs,
            levels=[str(r.get("level", "INFO")) for r in logs],
            hostnames=[str(r.get("hostname", "unknown-host")) for r in logs],
        )

    def score_templates(
        self,
        event_templates: list[str],
        levels: list[str] | None = None,
        hostnames: list[str] | None = None,
    ) -> WindowScoreResult:
        if not self.is_trained:
            raise RuntimeError("Anomaly model is not trained yet")
        mined = self.miner.mine_many(event_templates, learn=False)
        return self._score_keys(
            template_keys=[k for k, _ in mined],
            template_strs=[t for _, t in mined],
            levels=levels or ["INFO"] * len(event_templates),
            hostnames=hostnames or ["unknown-host"] * len(event_templates),
        )

    def _score_keys(
        self,
        template_keys: list[str],
        template_strs: list[str],
        levels: list[str],
        hostnames: list[str],
    ) -> WindowScoreResult:
        assert self.scaler is not None and self.forest is not None
        vec, feats = extract_window_features(
            template_keys=template_keys,
            levels=levels,
            hostnames=hostnames,
            known_templates=self.known_templates,
            known_bigrams=self.known_bigrams,
        )
        X_scaled = self.scaler.transform(vec)
        decision = float(self.forest.decision_function(X_scaled)[0])
        pred = int(self.forest.predict(X_scaled)[0])
        raw_norm = max(0.0, min(1.0, 0.45 - decision))

        # Avoid naive unseen-template triggers on benign INFO drift; target structural/severity signals instead.
        known_order_swap = feats["unseen_template_ratio"] == 0.0 and feats["seq_bigram_novelty"] >= 0.50
        single_host_burst = (
            feats["distinct_hosts"] <= 1.0
            and feats["total_logs"] >= 25.0
            and feats["burst_repeat_ratio"] >= 0.80
            and (feats["unseen_template_ratio"] >= 0.50 or feats["warn_ratio"] >= 0.50)
        )
        severity_spike = feats["error_fatal_ratio"] >= 0.15

        signal_floor = 0.0
        if known_order_swap:
            signal_floor = max(signal_floor, 0.62)
        if single_host_burst:
            signal_floor = max(signal_floor, 0.72)
        if severity_spike:
            signal_floor = max(signal_floor, min(0.95, 0.58 + 0.35 * feats["error_fatal_ratio"]))

        anomaly_score = min(1.0, max(raw_norm, signal_floor))
        is_anomaly = pred == -1 or known_order_swap or single_host_burst or severity_spike or anomaly_score >= 0.55

        patterns = [t for t, _ in Counter(template_strs).most_common(5)]
        return WindowScoreResult(
            is_anomaly=is_anomaly,
            anomaly_score=round(anomaly_score, 4),
            decision_score=round(decision, 4),
            severity=_classify_severity(anomaly_score, is_anomaly),
            features=feats,
            detected_patterns=patterns,
            mined_templates=template_strs,
        )

    def save(self, path: str) -> None:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = f"{path}.tmp"
        joblib.dump(self, tmp_path)
        os.replace(tmp_path, path)

    @classmethod
    def load(cls, path: str) -> "AnomalyModelEngine | None":
        if not Path(path).exists():
            return None
        loaded = joblib.load(path)
        return loaded if isinstance(loaded, cls) else None
