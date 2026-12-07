from drain3 import TemplateMiner
from drain3.masking import MaskingInstruction
from drain3.template_miner_config import TemplateMinerConfig


def _create_drain_config() -> TemplateMinerConfig:
    cfg = TemplateMinerConfig()
    cfg.drain_depth = 4
    cfg.drain_sim_th = 0.4
    cfg.drain_max_children = 100
    cfg.drain_max_clusters = 1024
    cfg.masking_instructions = [
        MaskingInstruction(r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b", "<IP>"),
        MaskingInstruction(r"\bblk_-?\d+\b", "<BLK>"),
        MaskingInstruction(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}\b", "<UUID>"),
        MaskingInstruction(r"\b\d+\b", "<NUM>"),
    ]
    return cfg


class TemplateMinerService:
    """Wraps Drain3 log template extraction so dynamic variables collapse into stable event signatures."""

    def __init__(self) -> None:
        self._miner = TemplateMiner(config=_create_drain_config())

    def mine(self, message: str, learn: bool = True) -> tuple[str, str]:
        text = message.strip() or "<EMPTY>"
        if learn:
            result = self._miner.add_log_message(text)
            return f"E{result['cluster_id']}", result["template_mined"]

        cluster = self._miner.match(text)
        if cluster is not None:
            return f"E{cluster.cluster_id}", cluster.get_template()
        return "E_UNSEEN", text

    def mine_many(self, messages: list[str], learn: bool = True) -> list[tuple[str, str]]:
        return [self.mine(m, learn=learn) for m in messages]

    @property
    def cluster_count(self) -> int:
        return len(self._miner.drain.clusters)
