import type { HubDataset } from "@serai/core/hook";

/**
 * Approval counts in UserPromptSubmit are actionable operator guidance. Ten minutes
 * keeps them within two normal daemon refresh intervals while tolerating a brief
 * laptop sleep or delayed tick; older local snapshots are presentation-unsafe.
 */
export const APPROVAL_MIRROR_FRESHNESS_BOUND_MS = 10 * 60 * 1000;

export function isApprovalMirrorFresh(
  syncedAt: string | undefined,
  nowMs = Date.now()
): boolean {
  if (!syncedAt) return false;
  const syncedAtMs = Date.parse(syncedAt);
  if (!Number.isFinite(syncedAtMs)) return false;
  return nowMs - syncedAtMs <= APPROVAL_MIRROR_FRESHNESS_BOUND_MS;
}

/**
 * Suppress only approval rows from an old mirror before core computes prompt
 * staleness. Other mirror-backed signals, including delegate questions, retain
 * their existing behavior and the hook never performs a live read.
 */
export function datasetWithTrustworthyMirrorApprovals(
  dataset: HubDataset,
  syncedAt: string | undefined,
  nowMs = Date.now()
): HubDataset {
  if (isApprovalMirrorFresh(syncedAt, nowMs) || dataset.approvals.length === 0) return dataset;
  return { ...dataset, approvals: [] };
}

/**
 * When the approval rows in a mirror snapshot were last read from the hub. A snapshot published
 * by a refresh that did not read approvals carries them forward and stamps the facet with the
 * earlier read time, so the publication header alone overstates their freshness. The older of
 * the two is returned: a marker that claims to be newer than the snapshot it sits in (a clock
 * step between publications) can only make carried rows look fresher than they are. A marker
 * that is not a timestamp is returned as-is so the freshness check fails closed on it.
 */
export function mirrorApprovalsReadAt(
  syncedAt: string,
  staleFacets: readonly { facet: string; since: string }[] | undefined
): string {
  const since = staleFacets?.find(({ facet }) => facet === "approvals")?.since;
  if (since === undefined) return syncedAt;
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return since;
  return sinceMs < Date.parse(syncedAt) ? since : syncedAt;
}
