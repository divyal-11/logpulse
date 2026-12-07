from collections import Counter
from dataclasses import dataclass, field
import math
import re
from typing import Any


@dataclass(frozen=True)
class MitreCorrelation:
    technique: str
    hypothesis: str
    mitigations: list[str]
    confidence: str = "MEDIUM"
    matched_indicators: list[str] = field(default_factory=list)
    abstained: bool = False
    retrieved_candidates: list[dict[str, Any]] = field(default_factory=list)
    ambiguity_reasons: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class MitreTechniqueDoc:
    technique: str
    tactic: str
    description: str
    indicators: tuple[str, ...]
    hypothesis: str
    mitigations: tuple[str, ...]


MITRE_KB: tuple[MitreTechniqueDoc, ...] = (
    MitreTechniqueDoc(
        technique="T1003 - OS Credential Dumping",
        tactic="Credential Access",
        description="Adversaries attempt to dump credentials from /etc/shadow, /etc/passwd, SAM, LSASS memory, or secret token stores.",
        indicators=("shadow", "/etc/passwd", "token exfiltration", "credential", "secret dump"),
        hypothesis="Suspicious credential or shadow-file probe burst targeting sensitive host auth artifacts.",
        mitigations=(
            "Isolate affected host/pod network egress and revoke active session tokens.",
            "Audit read access and FIM alerts on /etc/shadow, service credentials, and secret mounts.",
            "Block source IP/identity and rotate potentially exposed signing keys.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1110 - Brute Force",
        tactic="Credential Access",
        description="Repeated failed password logins, invalid user enumeration, sshd auth bursts, or automated credential guessing attempts.",
        indicators=("failed password", "invalid user", "sshd", "brute", "unauthorized login"),
        hypothesis="Repeated authentication failures indicative of automated credential guessing or SSH brute forcing.",
        mitigations=(
            "Rate-limit or block offending client IPs at edge WAF / security group.",
            "Enforce key-based SSH / MFA and lock targeted service accounts temporarily.",
            "Correlate source IPs against successful auth events in logs_normalized.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1048 - Exfiltration Over Alternative Protocol",
        tactic="Exfiltration",
        description="High-volume bulk table dump, unauthorized export slice, select * query spike, or anomalous outbound data transfer.",
        indicators=("bulk table dump", "data exfiltration", "export slice", "select *"),
        hypothesis="Anomalous high-volume data export pattern suggesting unauthorized bulk extraction.",
        mitigations=(
            "Revoke database/API token scopes used by the anomalous exporter process.",
            "Inspect outbound transfer logs and enforce row/rate quotas on read endpoints.",
            "Preserve raw audit logs in MinIO cold archive for forensic timeline review.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1068 - Exploitation for Privilege Escalation",
        tactic="Privilege Escalation",
        description="Unexpected sudo execution, privilege escalation exploit attempt, setuid abuse, or unauthorized root shell spawn.",
        indicators=("sudo", "privilege", "escalation", "root shell"),
        hypothesis="Unexpected privilege escalation attempt or abnormal sudo execution pattern.",
        mitigations=(
            "Terminate suspect process/container and inspect sudoers / RBAC role bindings.",
            "Patch vulnerable binary/kernel image and redeploy from verified immutable digest.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1499 - Endpoint Denial of Service",
        tactic="Impact",
        description="HTTP 5xx flood, upstream timeout saturation, connection refused storm, SQL pool exhaustion, panic, or service crash loop.",
        indicators=("http 5", "timeout", "connection refused", "sql", "panic", "crash"),
        hypothesis="Service degradation or error flood saturating downstream endpoints or worker pools.",
        mitigations=(
            "Inspect upstream callers and enable edge rate limiting / circuit breakers.",
            "Verify database/dependency pool health and scale worker replicas if backlog persists.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1059 - Command and Scripting Interpreter",
        tactic="Execution",
        description="Abuse of bash, sh, powershell, curl-to-pipe, encoded shell payloads, or reverse shell command execution.",
        indicators=("curl | bash", "/bin/sh", "powershell -enc", "reverse shell", "base64 -d"),
        hypothesis="Suspicious shell or scripting interpreter execution pattern detected in application host logs.",
        mitigations=(
            "Capture running process tree and inspect container/host command audit logs.",
            "Block outbound C2/payload download hosts and enforce read-only container filesystems.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1078 - Valid Accounts",
        tactic="Defense Evasion / Initial Access",
        description="Impossible travel login, unusual off-hours service token reuse, or anomalous session establishment with valid credentials.",
        indicators=("impossible travel", "unusual geolocation", "service account login", "token reuse"),
        hypothesis="Suspicious activity using potentially compromised valid service or user credentials.",
        mitigations=(
            "Revoke active OAuth/JWT sessions and enforce step-up authentication.",
            "Compare login source IPs and ASN against historical baseline telemetry.",
        ),
    ),
    MitreTechniqueDoc(
        technique="T1071 - Application Layer Protocol",
        tactic="Command and Control",
        description="Behavioral sequence drift or anomalous HTTP/application message ordering across known templates without known IOC strings.",
        indicators=(),
        hypothesis="Low-confidence behavioral anomaly: sequence or distribution shift without known IOC keyword matches.",
        mitigations=(
            "Review cited log sequences in the Command Center around detected_at.",
            "Compare anomalous service transitions against normal baseline Drain3 templates.",
            "Confirm whether a recent deployment or config rollout altered request flow.",
        ),
    ),
)

ALLOWED_MITRE_TECHNIQUES: set[str] = {doc.technique for doc in MITRE_KB}

_BENIGN_QUALIFIERS: tuple[str, ...] = (
    "test mode",
    "test harness",
    "dry-run",
    "dry run",
    "pen-test",
    "pentest",
    "healthcheck",
    "synthetic check",
    "verified ok",
    "planned maintenance",
    "disabled in",
    "simulation only",
)


def _tokenize(text: str) -> list[str]:
    words = re.findall(r"[a-z0-9_./:-]{2,}", text.lower())
    bigrams = [f"{a}_{b}" for a, b in zip(words, words[1:])]
    return words + bigrams


def _build_tfidf_index() -> tuple[list[Counter[str]], dict[str, float]]:
    docs_tokens = [_tokenize(f"{d.technique} {d.tactic} {d.description} {' '.join(d.indicators)}") for d in MITRE_KB]
    n_docs = len(docs_tokens)
    df: Counter[str] = Counter()
    for toks in docs_tokens:
        df.update(set(toks))
    idf = {tok: math.log((1.0 + n_docs) / (1.0 + freq)) + 1.0 for tok, freq in df.items()}
    vectors: list[Counter[str]] = []
    for toks in docs_tokens:
        tf = Counter(toks)
        vectors.append(Counter({t: cnt * idf.get(t, 1.0) for t, cnt in tf.items()}))
    return vectors, idf


_KB_VECTORS, _KB_IDF = _build_tfidf_index()


def _cosine_sim(v1: Counter[str], v2: Counter[str]) -> float:
    dot = sum(w * v2.get(t, 0.0) for t, w in v1.items())
    if dot <= 0.0:
        return 0.0
    n1 = math.sqrt(sum(w * w for w in v1.values()))
    n2 = math.sqrt(sum(w * w for w in v2.values()))
    return dot / max(1e-9, n1 * n2)


def retrieve_mitre_candidates(query_text: str, top_k: int = 3) -> list[dict[str, Any]]:
    """Retrieves top-K MITRE ATT&CK profiles using TF-IDF cosine similarity + indicator hits."""
    q_tf = Counter(_tokenize(query_text))
    q_vec = Counter({t: cnt * _KB_IDF.get(t, 1.0) for t, cnt in q_tf.items()})
    lower_q = query_text.lower()

    scored: list[dict[str, Any]] = []
    for doc, doc_vec in zip(MITRE_KB, _KB_VECTORS):
        matched = [kw for kw in doc.indicators if kw in lower_q]
        sim = _cosine_sim(q_vec, doc_vec)
        scored.append(
            {
                "technique": doc.technique,
                "tactic": doc.tactic,
                "similarity": round(sim, 4),
                "matched_indicators": matched,
                "description": doc.description,
            }
        )
    scored.sort(key=lambda item: (len(item["matched_indicators"]), item["similarity"]), reverse=True)
    return scored[:top_k]


def correlate_mitre_attack(
    messages: list[str],
    patterns: list[str],
    title: str,
    evidence_count: int | None = None,
    baseline_template_hits: int = 0,
) -> MitreCorrelation:
    """RAG + ambiguity-aware MITRE ATT&CK attribution with explicit confidence & abstention."""
    count = evidence_count if evidence_count is not None else len(messages)
    if count <= 0:
        return MitreCorrelation(
            technique="UNMAPPED - Insufficient Evidence",
            hypothesis="INCONCLUSIVE / INSUFFICIENT EVIDENCE: Zero surrounding diagnostic log records were found for attribution.",
            mitigations=[
                "Widen the read-only lookback window in logs_normalized before confirming an incident.",
                "Verify cited_log_ids exist in PostgreSQL or inspect MinIO compressed archive batches.",
            ],
            confidence="LOW",
            matched_indicators=[],
            abstained=True,
            retrieved_candidates=[],
            ambiguity_reasons=["empty_evidence"],
        )

    corpus = " ".join([title, *patterns, *messages]).lower()
    body_corpus = " ".join([*patterns, *messages]).lower()
    rag_top3 = retrieve_mitre_candidates(corpus, top_k=3)

    # Guard against misleading benign/test context keywords in log payloads.
    benign_hits = [q for q in _BENIGN_QUALIFIERS if q in body_corpus]
    if benign_hits:
        return MitreCorrelation(
            technique="UNMAPPED - Insufficient Evidence",
            hypothesis=(
                f"INCONCLUSIVE / AMBIGUOUS EVIDENCE: Observed logs contain benign/test qualifiers ({', '.join(benign_hits[:2])}) "
                "conflicting with potential attack indicators; abstaining from high-confidence attribution."
            ),
            mitigations=[
                "Confirm with the service owner whether this event originated from a scheduled test harness or dry-run.",
                "Inspect surrounding non-synthetic host logs before escalating.",
            ],
            confidence="LOW",
            matched_indicators=[],
            abstained=True,
            retrieved_candidates=rag_top3,
            ambiguity_reasons=[f"benign_qualifier:{benign_hits[0]}"],
        )

    rule_matches = [(doc, [kw for kw in doc.indicators if kw in corpus]) for doc in MITRE_KB if doc.indicators]
    active_matches = [(doc, hits) for doc, hits in rule_matches if hits]

    # Conflicting multi-technique signals in sparse/ambiguous windows -> abstain cleanly.
    if len(active_matches) >= 2:
        active_matches.sort(key=lambda pair: len(pair[1]), reverse=True)
        top_hits = len(active_matches[0][1])
        second_hits = len(active_matches[1][1])
        if (top_hits - second_hits <= 1 and count < 6) or count < 3:
            conflict_names = f"{active_matches[0][0].technique} vs {active_matches[1][0].technique}"
            return MitreCorrelation(
                technique="UNMAPPED - Insufficient Evidence",
                hypothesis=(
                    f"INCONCLUSIVE / CONFLICTING EVIDENCE: Sparse logs matched competing techniques equally "
                    f"({conflict_names}); abstaining rather than guessing root cause."
                ),
                mitigations=[
                    "Collect a broader time slice around detected_at to disambiguate root cause.",
                    "Escalate to human on-call review before containment.",
                ],
                confidence="LOW",
                matched_indicators=active_matches[0][1] + active_matches[1][1],
                abstained=True,
                retrieved_candidates=rag_top3,
                ambiguity_reasons=["conflicting_techniques"],
            )

    if active_matches:
        active_matches.sort(key=lambda pair: len(pair[1]), reverse=True)
        best_doc, matched = active_matches[0]

        # If baseline SQL tool confirms this exact template frequently appeared in clean normal traffic,
        # avoid asserting a HIGH-confidence attack without corroborating evidence.
        if baseline_template_hits >= 10 and len(matched) <= 1:
            return MitreCorrelation(
                technique="UNMAPPED - Insufficient Evidence",
                hypothesis=(
                    f"INCONCLUSIVE / HIGH BASELINE PREVALENCE: Candidate pattern appeared {baseline_template_hits} times "
                    "in prior baseline traffic; single-keyword match is insufficient to confirm an attack."
                ),
                mitigations=[
                    "Compare baseline vs incident frequency in the Command Center before taking action.",
                    "Verify whether traffic spike reflects benign load rather than compromise.",
                ],
                confidence="LOW",
                matched_indicators=matched,
                abstained=True,
                retrieved_candidates=rag_top3,
                ambiguity_reasons=[f"baseline_prevalence:{baseline_template_hits}"],
            )

        confidence = "HIGH" if (count >= 5 or len(matched) >= 2) and baseline_template_hits == 0 else "MEDIUM"
        return MitreCorrelation(
            technique=best_doc.technique,
            hypothesis=best_doc.hypothesis,
            mitigations=list(best_doc.mitigations),
            confidence=confidence,
            matched_indicators=matched,
            abstained=False,
            retrieved_candidates=rag_top3,
            ambiguity_reasons=[],
        )

    if count < 3:
        return MitreCorrelation(
            technique="UNMAPPED - Insufficient Evidence",
            hypothesis="INCONCLUSIVE: Sparse surrounding logs matched no known MITRE indicator; insufficient evidence for attribution.",
            mitigations=[
                "Collect additional surrounding context before escalating or applying automated containment.",
                "Inspect raw stream events around detected_at in the Command Center.",
            ],
            confidence="LOW",
            matched_indicators=[],
            abstained=True,
            retrieved_candidates=rag_top3,
            ambiguity_reasons=["sparse_unmatched_evidence"],
        )

    fallback_doc = MITRE_KB[-1]
    return MitreCorrelation(
        technique=fallback_doc.technique,
        hypothesis=fallback_doc.hypothesis,
        mitigations=list(fallback_doc.mitigations),
        confidence="LOW",
        matched_indicators=[],
        abstained=False,
        retrieved_candidates=rag_top3,
        ambiguity_reasons=["no_specific_ioc_match"],
    )
