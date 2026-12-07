import logging
from typing import Any

from redis import Redis

logger = logging.getLogger("logpulse.anomaly.watermark")


def compute_contiguous_watermark(
    groups: list[dict[str, Any]],
    pending_info: dict[str, Any] | None,
    parser_group: str,
) -> tuple[str, bool] | None:
    """Computes the highest contiguous committed Redis Stream ID watermark for group:parsers.

    Returns (stream_id, inclusive):
    - If entries remain unacknowledged in the parser PEL (pending > 0), any entry strictly
      before `min` (oldest_pending_id) is guaranteed committed & ACKed in PostgreSQL -> (min_id, False).
    - If PEL is empty (pending == 0) and last-delivered-id is non-zero, all entries up to and
      including last-delivered-id are committed -> (last_delivered_id, True).
    """
    target = next((g for g in groups if str(g.get("name")) == parser_group), None)
    if not target:
        return None

    pending_count = int((pending_info or {}).get("pending") or target.get("pending") or 0)
    oldest_pending = (pending_info or {}).get("min")
    if pending_count > 0 and oldest_pending:
        return (str(oldest_pending), False)

    last_delivered = str(target.get("last-delivered-id") or "0-0")
    if last_delivered and last_delivered != "0-0":
        return (last_delivered, True)
    return None


class RedisWatermarkProvider:
    """Queries Redis XINFO GROUPS + XPENDING to guarantee contiguous event ordering across slow workers."""

    def __init__(self, redis_url: str, stream_key: str, parser_group: str) -> None:
        self._redis_url = redis_url
        self._stream_key = stream_key
        self._parser_group = parser_group
        self._client: Redis | None = None

    def get_watermark(self) -> tuple[str, bool] | None:
        if not self._redis_url:
            return None
        try:
            if self._client is None:
                self._client = Redis.from_url(self._redis_url, decode_responses=True, socket_timeout=1.5)
            groups = self._client.xinfo_groups(self._stream_key)
            pending_info = self._client.xpending(self._stream_key, self._parser_group)
            return compute_contiguous_watermark(groups, pending_info, self._parser_group)
        except Exception as exc:
            logger.debug("Redis watermark lookup skipped (%s); falling back to settle delay.", exc)
            return None
