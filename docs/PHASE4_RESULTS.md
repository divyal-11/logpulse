# Phase 4 — ML Anomaly Detection (`services/anomaly-detector`)

Measured on **2026-12-07** in containerized Docker Compose (`logpulse-anomaly-detector` running Python `3.12.16` with `drain3`, `scikit-learn` `IsolationForest`, `joblib`, and `psycopg2`).

---

## 1. Architecture & Key Engineering Details

* **Drain3 Template Mining ([`miner.py`](../services/anomaly-detector/src/miner.py)):** Masks dynamic IPs (`<IP>`), HDFS block IDs (`<BLK>`), UUIDs (`<UUID>`), and numbers (`<NUM>`) before clustering messages into stable templates (`E1`, `E2`, ...).
* **Multivariate Sequence & Distribution Features ([`features.py`](../services/anomaly-detector/src/features.py)):** Computes `9` features per `(service_name, time_bucket)` window without relying on `"ERROR"` keywords:
  1. `total_logs`
  2. `unique_templates`
  3. `unseen_template_ratio`
  4. `template_entropy`
  5. `error_fatal_ratio`
  6. `warn_ratio`
  7. `distinct_hosts`
  8. `burst_repeat_ratio`
  9. `seq_bigram_novelty`
* **`IsolationForest` Engine ([`model.py`](../services/anomaly-detector/src/model.py)):** Fits `StandardScaler` + `IsolationForest(n_estimators=100)` using leave-one-window-out baseline novelty statistics so sequence/template novelty features participate in tree splits, persists models to the `anomaly_models` Docker volume (`/models/logpulse_iforest.joblib`), and classifies severity (`MEDIUM` / `HIGH` / `CRITICAL`).
* **Arrival-Ordered Cursor ([`repository.py`](../services/anomaly-detector/src/repository.py), [`detector_loop.py`](../services/anomaly-detector/src/detector_loop.py)):** Because `UNNEST` micro-batches share the same `ingested_at`, sorting by UUID `id` scrambled sequence order (`known_bigrams` inflated to `36` out of `36`). Ordering and keyset-cursoring by `(ingested_at, stream_ms, stream_seq, id)` preserves exact Redis Stream arrival order (`known_bigrams = 6`).
* **Endpoints ([`main.py`](../services/anomaly-detector/main.py)):** `GET /health`, `POST /train` (Postgres lookback or JSON windows), and `POST /score`.

---

## 2. Unit & Multi-Scenario Evaluation (`pytest`)

Run inside `logpulse-anomaly-detector` via `docker compose run --rm --no-deps anomaly-detector pytest -v -s` ([`test_detector.py`](../services/anomaly-detector/tests/test_detector.py)):

* **`4/4` passed (`2.35 s`):**
  1. `test_drain3_template_masking`: Verified HDFS messages with distinct block IDs and IP:ports collapse into identical cluster key and `<BLK>` / `<IP>` template.
  2. `test_normal_vs_silent_zero_error_anomaly`: Trained `12` normal `INFO` windows, saved/reloaded via `joblib`, verified normal sequence (`is_anomaly=False`) vs silent zero-`ERROR` `60`-log probe loop (`error_fatal_ratio=0.0`, `is_anomaly=True`).
  3. `test_fastapi_train_score_and_health`: Verified `GET /health` (`model_loaded: False -> True`), `POST /train`, and `POST /score` separation.
  4. `test_precision_recall_across_normal_and_mixed_anomalies`: Evaluated `20` normal windows + `15` anomaly windows across **known-template workflow order swaps (`5`)**, **SSH brute-force loops (`5`)**, and **error floods (`5`)**:
     * **`TP = 15`, `FP = 0`, `FN = 0` -> `precision = 1.000`, `recall = 1.000`, `F1 = 1.000`** on synthetic evaluation traces.

---

## 3. Live Containerized E2E Test (`pnpm test:phase4:anomaly`)

Run with [`scripts/test-phase4-anomaly.ts`](../scripts/test-phase4-anomaly.ts) across containerized `ingest-api`, `parser-worker`, `postgres`, `redis`, and `anomaly-detector`:

| Step | Action | Measured Result |
| :--- | :--- | :--- |
| **Baseline Training** | Ingest `180` normal `INFO` logs (`30 x 6` templates on `checkout-api`), call `POST /train` | `model_loaded: true`, `windows_trained: 8`, `unique_templates: 6`, `known_bigrams: 6`, `feature_count: 9` |
| **Normal Sequence Check** | Score a clean `6`-log `INFO` window via `POST /score` | `is_anomaly: false`, `anomaly_score: 0.45` |
| **Known-Template Order Swap** | Score a `6`-log `INFO` window using only known templates in reversed/skipped order (`0` `ERROR`s, `0` unseen templates) | `is_anomaly: true`, `anomaly_score: 0.73`, `seq_bigram_novelty: 0.8` |
| **Clean Stream Check** | Stream `30` more clean `INFO` logs through live loop (`poll=1s`) | **`0` false positives** (`incident_reports` count = `0`) |
| **Silent Anomaly Injection** | Inject `80` `INFO` unseen probe logs (`0` `"ERROR"`/`"FATAL"` keywords) via `POST /api/v1/ingest` | Detected in **`1,114 ms`** end-to-end (`ingest -> worker -> postgres -> detector`) |
| **Incident Created** | Inspect `incident_reports` and `logs_normalized` in Postgres | `title="Sequence/Distribution Anomaly on checkout-api"`, `severity=CRITICAL`, `status=TRIAGING`, `anomaly_score=0.8`, `cited_count=25`, `110` rows backfilled with `event_template` |

---

## 4. Real Public LogHub Dataset Evaluation (`data/loghub/`)

Downloaded `6,000` real system log lines from [`logpai/loghub`](https://github.com/logpai/loghub) into [`data/loghub/`](../data/loghub): [`HDFS_2k.log`](../data/loghub/HDFS_2k.log) (`2,000` lines), [`OpenSSH_2k.log`](../data/loghub/OpenSSH_2k.log) (`2,000` lines), and labeled supercomputer traces [`BGL_2k.log`](../data/loghub/BGL_2k.log) (`2,000` lines, `143` labeled anomaly lines). Added RFC 3164 BSD syslog support in [`syslog.parser.ts`](../services/parser-workers/src/parsers/syslog.parser.ts) and LogHub BGL parsing in [`bgl.parser.ts`](../services/parser-workers/src/parsers/bgl.parser.ts).

* **Offline Drain3 + Labeled `BGL_2k.log` Benchmark ([`eval_loghub.py`](../services/anomaly-detector/scripts/eval_loghub.py)):**
  * **Drain3 unique templates extracted:** `HDFS_2k` = **`14`** templates; `OpenSSH_2k` = **`17`** templates; `BGL_2k` = **`105`** templates.
  * **Unsupervised `BGL_2k.log` (`20`-log windows):** Trained only on the first `43` clean normal windows (`48` templates, `116` bigrams) with zero anomalies shown; evaluated on `29` held-out clean normal windows and `28` windows containing ground-truth labeled BGL failures:
    * **`TP = 23`, `FN = 5`, `FP = 22`, `TN = 7` -> `Recall = 0.8214` (`82.1%`), `Precision = 0.5111`, `F1 = 0.6301`**
    * *Why `22` false positives on held-out `BGL_2k` normal windows:* Later chronological normal windows introduced `57` new benign hardware/kernel templates (`105` total vs `48` in the early training window), demonstrating real-world concept drift when training strictly on a small early slice.
* **Live 6,000-Log Pipeline Replay (`pnpm replay:loghub`, [`replay-loghub.ts`](../scripts/replay-loghub.ts)):**
  * Replayed all **`6,000` real LogHub entries** (`2,000` HDFS, `2,000` OpenSSH, `2,000` BGL) through `ingest-api -> Redis -> parser-workers -> logs_normalized`:
    * Stored **`6,000 / 6,000`** rows (`2,000 HDFS`, `2,000 RFC5424_SYSLOG`, `2,000 CUSTOM_TEXT`), **`0` dead-lettered**.
    * Baseline trained on `16` clean HDFS+BGL windows (`55` templates, `178` bigrams) and flagged **`Sequence/Distribution Anomaly on loghub-bgl`** (`severity=HIGH`, `anomaly_score=0.653`).

---

## 5. Future Hardening Options (Easy Extensions Later)

1. Per-`service_name` models/scalers so high-volume and low-volume services don't share one `total_logs` distribution.
2. Persistent PostgreSQL cursor checkpoint + overlapping sliding windows across restarts.
3. Adaptive/rolling retraining to handle unseen-template drift across longer multi-week BGL traces.

---

## 6. Reproduction Steps

```powershell
# 1. Build anomaly-detector container and run pytest unit + eval tests
docker compose build anomaly-detector
docker compose run --rm --no-deps anomaly-detector pytest -v -s

# 2. Run live containerized end-to-end Phase 4 test
pnpm test:phase4:anomaly

# 3. Evaluate on real LogHub files in data/loghub/ & replay live
docker compose run --rm --no-deps -v "${PWD}/data/loghub:/data/loghub:ro" anomaly-detector python scripts/eval_loghub.py /data/loghub
pnpm replay:loghub
```
