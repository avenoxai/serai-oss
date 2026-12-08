import { parseStrictIsoTimestamp } from "./cli-validators.js";
import { isAbsolute, normalize } from "node:path";

// Pure owner-claim validation and status. Kept free of fleet-supervisor so the doctor census,
// which is on the hub boot graph, can report lease state without linking fleet manifests.

/** Declared coordination metadata, never repository ancestry proof or authority. */
export interface FleetOwnerWorktree {
  worktreePath: string;
  baseCommit: string;
  headCommit: string;
}
export interface FleetOwnerClaim {
  sessionId: string;
  generation: string;
  renewedAt: string;
  ttlMinutes: number;
  worktrees: FleetOwnerWorktree[];
}

function instant(value: unknown): bigint {
  if (typeof value !== "string") throw new Error("fleet owner claim requires a zoned ISO timestamp");
  return parseStrictIsoTimestamp(value, "fleet owner claim timestamp").epochNanos;
}

function session(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("fleet owner claim requires a session owner");
  return value.trim();
}
export function normalizeFleetOwnerClaim(value: unknown): FleetOwnerClaim {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid fleet owner claim");
  const claim = value as FleetOwnerClaim;
  const sessionId = session(claim.sessionId);
  if (typeof claim.generation !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claim.generation)) {
    throw new Error("fleet owner claim generation must be a UUID");
  }
  instant(claim.renewedAt);
  if (typeof claim.ttlMinutes !== "number" || !Number.isFinite(claim.ttlMinutes) || claim.ttlMinutes < 1 || claim.ttlMinutes > 60) {
    throw new Error("fleet owner claim requires an explicit TTL from 1 to 60 minutes");
  }
  if (!Array.isArray(claim.worktrees) || claim.worktrees.length === 0) throw new Error("fleet owner claim requires declared worktrees");
  const paths = new Set<string>();
  const worktrees = claim.worktrees.map((tree) => {
    if (!tree || typeof tree.worktreePath !== "string" || !isAbsolute(tree.worktreePath)) throw new Error("claimed worktree must be an absolute path");
    const worktreePath = normalize(tree.worktreePath);
    if (paths.has(worktreePath)) throw new Error("duplicate claimed worktree");
    paths.add(worktreePath);
    for (const sha of [tree.baseCommit, tree.headCommit]) {
      if (typeof sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) throw new Error("claimed base/head commit must be a full SHA");
    }
    return { worktreePath, baseCommit: tree.baseCommit.toLowerCase(), headCommit: tree.headCommit.toLowerCase() };
  });
  return { sessionId, generation: claim.generation, renewedAt: claim.renewedAt, ttlMinutes: claim.ttlMinutes, worktrees };
}

export function fleetOwnerClaimStatus(manifest: { ownerClaim?: FleetOwnerClaim; lanes: ReadonlyArray<{ worktreePath: string }> }, now = new Date().toISOString()) {
  const nowNanos = instant(now);
  const claim = manifest.ownerClaim === undefined ? undefined : normalizeFleetOwnerClaim(manifest.ownerClaim);
  const age = claim ? nowNanos - instant(claim.renewedAt) : undefined;
  // Preserve fractional-minute TTLs down to the shared timestamp parser's nanosecond
  // resolution. Rounding upward never establishes expiry before the declared TTL.
  const ttlNanos = claim ? BigInt(Math.ceil(claim.ttlMinutes * 60_000_000_000)) : undefined;
  const clockRollback = age !== undefined && age < 0n;
  const fresh = claim !== undefined && !clockRollback && age! < ttlNanos!;
  // "Not fresh" alone is not evidence that automatic process cleanup is safe.
  const expiryEstablished = claim !== undefined && !clockRollback && age! >= ttlNanos!;
  const covered = new Set(claim?.worktrees.map((tree) => tree.worktreePath) ?? []);
  return {
    state: !claim ? "unclaimed" as const : clockRollback ? "claimed-clock-uncertain" as const : fresh ? "claimed-fresh" as const : "claimed-expired" as const,
    claim: claim ?? null,
    clockRollback,
    expiryEstablished,
    uncoveredWorktrees: [...new Set(manifest.lanes.map((lane) => normalize(lane.worktreePath)))].filter((path) => !covered.has(path))
  };
}

/** Shared with the lease mutations in fleet-owner-lease.ts, which must parse claims the same way. */
export { instant as fleetOwnerClaimInstant, session as fleetOwnerClaimSession };
