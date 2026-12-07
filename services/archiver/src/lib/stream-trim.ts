import { compareStreamIds } from './stream.js';

export interface GroupWatermarkInput {
  name: string;
  lastDeliveredId: string;
  oldestPendingId: string | null;
}

/**
 * Computes the highest stream ID strictly safe to trim via XTRIM MINID:
 * every required consumer group must exist and have both delivered AND acked all
 * entries up to this ID (min of lastDeliveredId and oldestPendingId per group).
 */
export function computeSafeTrimMinId(
  groups: GroupWatermarkInput[],
  requiredGroups: string[]
): string | null {
  const byName = new Map(groups.map((g) => [g.name, g]));
  let minId: string | null = null;

  for (const name of requiredGroups) {
    const g = byName.get(name);
    if (!g || !g.lastDeliveredId || g.lastDeliveredId === '0-0') {
      return null;
    }
    let groupWatermark = g.lastDeliveredId;
    if (g.oldestPendingId && compareStreamIds(g.oldestPendingId, groupWatermark) < 0) {
      groupWatermark = g.oldestPendingId;
    }
    if (minId === null || compareStreamIds(groupWatermark, minId) < 0) {
      minId = groupWatermark;
    }
  }

  return minId;
}
