from collections import Counter
import math
from typing import Iterable

import numpy as np

FEATURE_NAMES = [
    "total_logs",
    "unique_templates",
    "unseen_template_ratio",
    "template_entropy",
    "error_fatal_ratio",
    "warn_ratio",
    "distinct_hosts",
    "burst_repeat_ratio",
    "seq_bigram_novelty",
]


def _shannon_entropy(counts: Iterable[int], total: int) -> float:
    if total <= 0:
        return 0.0
    ent = 0.0
    for c in counts:
        p = c / total
        if p > 0:
            ent -= p * math.log2(p)
    return ent


def extract_window_features(
    template_keys: list[str],
    levels: list[str],
    hostnames: list[str],
    known_templates: set[str],
    known_bigrams: set[tuple[str, str]],
) -> tuple[np.ndarray, dict[str, float]]:
    """Extracts 9 multivariate sequence and distribution features for a log window."""
    total = len(template_keys)
    if total == 0:
        zeros = {name: 0.0 for name in FEATURE_NAMES}
        return np.zeros((1, len(FEATURE_NAMES)), dtype=float), zeros

    counts = Counter(template_keys)
    unique_templates = len(counts)
    unseen_count = sum(1 for k in template_keys if k not in known_templates)
    unseen_ratio = unseen_count / total
    entropy = _shannon_entropy(counts.values(), total)

    norm_levels = [str(lv or "").upper() for lv in levels]
    error_fatal_ratio = sum(1 for lv in norm_levels if lv in {"ERROR", "FATAL"}) / total
    warn_ratio = sum(1 for lv in norm_levels if lv == "WARN") / total
    distinct_hosts = float(len({h or "unknown-host" for h in hostnames}))
    burst_repeat_ratio = max(counts.values()) / total

    bigrams = list(zip(template_keys, template_keys[1:]))
    if bigrams and known_bigrams:
        novel_bigrams = sum(1 for bg in bigrams if bg not in known_bigrams)
        seq_bigram_novelty = novel_bigrams / len(bigrams)
    else:
        seq_bigram_novelty = 0.0

    values = {
        "total_logs": float(total),
        "unique_templates": float(unique_templates),
        "unseen_template_ratio": float(unseen_ratio),
        "template_entropy": float(entropy),
        "error_fatal_ratio": float(error_fatal_ratio),
        "warn_ratio": float(warn_ratio),
        "distinct_hosts": distinct_hosts,
        "burst_repeat_ratio": float(burst_repeat_ratio),
        "seq_bigram_novelty": float(seq_bigram_novelty),
    }
    vec = np.array([[values[name] for name in FEATURE_NAMES]], dtype=float)
    return vec, values
