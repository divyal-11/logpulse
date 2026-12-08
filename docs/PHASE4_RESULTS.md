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
* **Contiguous Redis PEL Analytical Watermark ([`watermark.py`](../services/anomaly-detector/src/watermark.py), [`repository.py`](../services/anomaly-detector/src/repository.py), [`detector_loop.py`](../services/anomaly-detector/src/detector_loop.py)):** Queries `XINFO GROUPS` + `XPENDING` for `group:parsers`: when entries remain in flight (`pending > 0`), the cursor advances strictly **before** `oldest_pending_id` (`s_ms < w_ms OR (s_ms = w_ms AND s_seq < w_seq)`) so a slow worker cannot cause the detector to skip an earlier uncommitted message; when `pending == 0`, it advances inclusively up to `last-delivered-id` and orders strictly by `(s_ms, s_seq, id)` (with a `0.5 s` settle cutoff fallback when Redis is unavailable).
* **Endpoints ([`main.py`](../services/anomaly-detector/main.py)):** `GET /health`, `POST /train` (Postgres lookback or JSON windows), and `POST /score`.

---

## 2. Unit & Multi-Scenario Sanity Tests (`pytest`)

Run inside `logpulse-anomaly-detector` via `docker compose run --rm --no-deps anomaly-detector pytest -v -s` ([`test_detector.py`](../services/anomaly-detector/tests/test_detector.py)):

* **`5/5` passed (`3.27 s`):**
  1. `test_drain3_template_masking`: Verified HDFS messages with distinct block IDs and IP:ports collapse into identical cluster key and `<BLK>` / `<IP>` template.
  2. `test_normal_vs_silent_zero_error_anomaly`: Trained `12` normal `INFO` windows, saved/reloaded via `joblib`, verified normal sequence (`is_anomaly=False`) vs silent zero-`ERROR` `60`-log probe loop (`error_fatal_ratio=0.0`, `is_anomaly=True`).
  3. `test_fastapi_train_score_and_health`: Verified `GET /health` (`model_loaded: False -> True`), `POST /train`, and `POST /score` separation.
  4. `test_precision_recall_across_normal_and_mixed_anomalies`: Synthetic **sanity test** across `20` normal windows + `15` crafted anomaly windows (**workflow order swaps (`5`)**, **SSH brute-force loops (`5`)**, and **error floods (`5`)**):
     * **`TP = 15`, `FP = 0`, `FN = 0`** (`sanity check` on synthetic fixtures, not real-world accuracy).
  5. `test_detector_loop_cursor_keeps_stream_order_lookback`: Verified `compute_contiguous_watermark` returns `(oldest_pending, False)` while entries remain unacknowledged and `(last_delivered, True)` when PEL is empty, and retains a 30 s `ingested_at` safety lookback.

---

## 3. Live Containerized E2E Test (`pnpm test:phase4:anomaly`)

Run with [`scripts/test-phase4-anomaly.ts`](../scripts/test-phase4-anomaly.ts) across containerized `ingest-api`, `parser-worker`, `postgres`, `redis`, and `anomaly-detector`:

| Step | Action | Measured Result |
| :--- | :--- | :--- |
| **Baseline Training** | Ingest `180` normal `INFO` logs (`30 x 6` templates on `checkout-api`), call `POST /train` | `model_loaded: true`, `windows_trained: 8`, `unique_templates: 6`, `known_bigrams: 6`, `feature_count: 9` |
| **Normal Sequence Check** | Score a clean `6`-log `INFO` window via `POST /score` | `is_anomaly: false`, `anomaly_score: 0.45` |
| **Known-Template Order Swap** | Score a `6`-log `INFO` window using only known templates in reversed/skipped order (`0` `ERROR`s, `0` unseen templates) | `is_anomaly: true`, `anomaly_score: 0.62`, `seq_bigram_novelty: 0.8` |
| **Clean Stream Check** | Stream `30` more clean `INFO` logs through live loop (`poll=1s`) | **`0` false positives** (`incident_reports` count = `0`) |
| **Silent Anomaly Injection** | Inject `80` `INFO` unseen probe logs (`0` `"ERROR"`/`"FATAL"` keywords) via `POST /api/v1/ingest` | Detected in **`1,105 ms`** end-to-end (`ingest -> worker -> postgres -> detector`) |
| **Incident Created** | Inspect `incident_reports` and `logs_normalized` in Postgres | `title="Sequence/Distribution Anomaly on checkout-api"`, `severity=HIGH`, `status=TRIAGING`, `anomaly_score=0.72`, `cited_count=25`, `110` rows backfilled with `event_template` |

---

## 4. Real Public LogHub Dataset Evaluation (`data/loghub/`)

Downloaded `6,000` real system log lines from [`logpai/loghub`](https://github.com/logpai/loghub) into [`data/loghub/`](../data/loghub): [`HDFS_2k.log`](../data/loghub/HDFS_2k.log) (`2,000` lines), [`OpenSSH_2k.log`](../data/loghub/OpenSSH_2k.log) (`2,000` lines), and labeled supercomputer traces [`BGL_2k.log`](../data/loghub/BGL_2k.log) (`2,000` lines, `143` labeled anomaly lines). Added RFC 3164 BSD syslog support in [`syslog.parser.ts`](../services/parser-workers/src/parsers/syslog.parser.ts) and LogHub BGL parsing in [`bgl.parser.ts`](../services/parser-workers/src/parsers/bgl.parser.ts).

* **Multi-Split Chronological Labeled `BGL_2k.log` Benchmark vs Keyword Baseline ([`eval_loghub.py`](../services/anomaly-detector/scripts/eval_loghub.py)):**
  * **Drain3 unique templates extracted:** `HDFS_2k` = **`14`** templates; `OpenSSH_2k` = **`17`** templates; `BGL_2k` = **`105`** templates.
  * **Chronological `BGL_2k.log` (`20`-log windows) across 50% / 60% / 70% training splits** (zero anomalies in training):

    | Split | Detector | TP | FP | TN | FN | Precision | Recall | F1 | FP / 100 Normal |
    | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
    | **50/50** (`36` train / `36` eval norm) | **Drain3 + IsolationForest** | `23` | `6` | `30` | `5` | **`0.7931`** | `0.8214` | `0.8070` | **`16.67`** |
    | **50/50** | `error_fatal_ratio > 0` baseline | `28` | `9` | `27` | `0` | `0.7568` | **`1.0000`** | **`0.8615`** | `25.00` |
    | **60/40** (`43` train / `29` eval norm) | **Drain3 + IsolationForest** | `23` | `6` | `23` | `5` | **`0.7931`** | `0.8214` | `0.8070` | **`20.69`** |
    | **60/40** | `error_fatal_ratio > 0` baseline | `28` | `8` | `21` | `0` | `0.7778` | **`1.0000`** | **`0.8750`** | `27.59` |
    | **70/30** (`50` train / `22` eval norm) | **Drain3 + IsolationForest** | `23` | `3` | `19` | `5` | **`0.8846`** | `0.8214` | `0.8519` | **`13.64`** |
    | **70/30** | `error_fatal_ratio > 0` baseline | `28` | `6` | `16` | `0` | `0.8235` | **`1.0000`** | **`0.9032`** | `27.27` |

* **Zero-`ERROR` Behavioral Sanity Test (`OpenSSH_2k` Failed-Password / Invalid-User Bursts + Reversed `HDFS` Block Sequences):**
  *(Curated behavioral **sanity test**, not a claim of general production accuracy.)*

    | Detector | TP | FP | TN | FN | Precision | Recall | F1 |
    | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
    | **Drain3 + IsolationForest** | `10` | `0` | `5` | `0` | **`1.0000`** | **`1.0000`** | **`1.0000`** |
    | **Simple `error_fatal_ratio > 0` baseline** | `0` | `0` | `5` | `10` | `0.0000` | `0.0000` | `0.0000` |

    * *Interpretation:* On `BGL_2k.log` (`28` anomalous windows), **the simple `error_fatal_ratio > 0` keyword baseline achieves higher `F1` across all three splits (`0.8615–0.9032` vs `0.8070–0.8519`)**, likely because labeled BGL failures emit `ERROR`/`FATAL` levels (`1.0` recall). The `Drain3 + IsolationForest` model's advantage on `BGL_2k` is **higher precision (`0.7931–0.8846` vs `0.7568–0.8235`) and fewer false positives per 100 normal windows (`13.64–20.69` vs `25.00–27.59`) at lower recall (`0.8214`)**. Note that scoring thresholds in `model.py` (`error_fatal_ratio >= 0.15`, `known_order_swap`, `single_host_burst`) were **tuned on this same `BGL_2k` sample**. The zero-`ERROR` sanity test confirms the structural/sequence path triggers on silent anomalies (`10/10`) where `ERROR/FATAL` rules miss `100%` (`0/10`).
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
