from dataclasses import dataclass


@dataclass(frozen=True)
class MitreCorrelation:
    technique: str
    hypothesis: str
    mitigations: list[str]


_RULES: list[tuple[tuple[str, ...], MitreCorrelation]] = [
    (
        ("shadow", "/etc/passwd", "token exfiltration", "credential", "secret dump"),
        MitreCorrelation(
            technique="T1003 - OS Credential Dumping",
            hypothesis="Suspicious credential or shadow-file probe burst targeting sensitive host auth artifacts.",
            mitigations=[
                "Isolate affected host/pod network egress and revoke active session tokens.",
                "Audit read access and FIM alerts on /etc/shadow, service credentials, and secret mounts.",
                "Block source IP/identity and rotate potentially exposed signing keys.",
            ],
        ),
    ),
    (
        ("failed password", "invalid user", "sshd", "brute", "unauthorized login"),
        MitreCorrelation(
            technique="T1110 - Brute Force",
            hypothesis="Repeated authentication failures indicative of automated credential guessing or SSH brute forcing.",
            mitigations=[
                "Rate-limit or block offending client IPs at edge WAF / security group.",
                "Enforce key-based SSH / MFA and lock targeted service accounts temporarily.",
                "Correlate source IPs against successful auth events in logs_normalized.",
            ],
        ),
    ),
    (
        ("bulk table dump", "exfiltration", "export slice", "select *"),
        MitreCorrelation(
            technique="T1048 - Exfiltration Over Alternative Protocol",
            hypothesis="Anomalous high-volume data export pattern suggesting unauthorized bulk extraction.",
            mitigations=[
                "Revoke database/API token scopes used by the anomalous exporter process.",
                "Inspect outbound transfer logs and enforce row/rate quotas on read endpoints.",
                "Preserve raw audit logs in MinIO cold archive for forensic timeline review.",
            ],
        ),
    ),
    (
        ("sudo", "privilege", "escalation", "root shell"),
        MitreCorrelation(
            technique="T1068 - Exploitation for Privilege Escalation",
            hypothesis="Unexpected privilege escalation attempt or abnormal sudo execution pattern.",
            mitigations=[
                "Terminate suspect process/container and inspect sudoers / RBAC role bindings.",
                "Patch vulnerable binary/kernel image and redeploy from verified immutable digest.",
            ],
        ),
    ),
    (
        ("http 5", "timeout", "connection refused", "sql", "panic", "crash"),
        MitreCorrelation(
            technique="T1499 - Endpoint Denial of Service",
            hypothesis="Service degradation or error flood saturating downstream endpoints or worker pools.",
            mitigations=[
                "Inspect upstream callers and enable edge rate limiting / circuit breakers.",
                "Verify database/dependency pool health and scale worker replicas if backlog persists.",
            ],
        ),
    ),
]


def correlate_mitre_attack(messages: list[str], patterns: list[str], title: str) -> MitreCorrelation:
    """Maps detected log messages and Drain3 templates to MITRE ATT&CK techniques and remediation steps."""
    corpus = " ".join([title, *patterns, *messages]).lower()
    for keywords, correlation in _RULES:
        if any(kw in corpus for kw in keywords):
            return correlation

    return MitreCorrelation(
        technique="T1071 - Application Layer Protocol",
        hypothesis="Sequence order or traffic distribution anomaly detected across normal application log templates.",
        mitigations=[
            "Review cited log sequences in the Command Center around detected_at.",
            "Compare anomalous service transitions against normal baseline Drain3 templates.",
            "Confirm whether a recent deployment or config rollout altered request flow.",
        ],
    )
