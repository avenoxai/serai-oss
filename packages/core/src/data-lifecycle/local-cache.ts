import { randomUUID } from "node:crypto";
import { sha256 } from "../receipt.js";
import {
  assertCurrentLifecyclePolicyIdentity,
  resolveCurrentLifecyclePolicyIdentity,
  type CurrentLifecyclePolicyIdentity
} from "./plan.js";

export const DEFAULT_LOCAL_CACHE_BUDGET_BYTES = 10 * 1024 * 1024 * 1024;
export const DEFAULT_LOCAL_CACHE_HEARTBEAT_GRACE_HOURS = 1;

export const localCacheArtifactKinds = [
  "fleet",
  "worktree",
  "log",
  "snapshot",
  "outbox",
  "archive",
  "dlq",
  "embedding",
  "harness",
  "other"
] as const;

export type LocalCacheArtifactKind = (typeof localCacheArtifactKinds)[number];
export type LocalCacheGuardEvidence = boolean | "unknown";

export interface LocalCacheGuardSnapshot {
  terminal?: LocalCacheGuardEvidence;
  processAbsent?: LocalCacheGuardEvidence;
  noLiveLease?: LocalCacheGuardEvidence;
  noRecentHeartbeat?: LocalCacheGuardEvidence;
  worktreeClean?: LocalCacheGuardEvidence;
  commitsDurable?: LocalCacheGuardEvidence;
  deliveryAcknowledged?: LocalCacheGuardEvidence;
  dlqTerminal?: LocalCacheGuardEvidence;
  rebuildable?: LocalCacheGuardEvidence;
  notCurrentGeneration?: LocalCacheGuardEvidence;
  noHold?: LocalCacheGuardEvidence;
}

export interface LocalCacheArtifact {
  /** Stable host-local identity. Never interpreted as a durable hub resource id. */
  id: string;
  kind: LocalCacheArtifactKind;
  /** Absolute path resolved by the host adapter. */
  path: string;
  bytes: number;
  modifiedAt: string;
  hotWindowHours: number;
  guards: LocalCacheGuardSnapshot;
  metadata?: Record<string, unknown>;
}

export interface LocalCacheSnapshot {
  cacheRoot: string;
  inspectedAt: string;
  totalBytes: number;
  bytesByKind: Record<LocalCacheArtifactKind, number>;
  artifacts: LocalCacheArtifact[];
}

export interface LocalCachePlanItem {
  artifact: LocalCacheArtifact;
  artifactHash: string;
  eligible: boolean;
  ageHours: number | null;
  blockedReasons: string[];
}

export interface LocalCacheLifecyclePlan {
  id: string;
  hash: string;
  /** Optional only because old plan files remain readable for diagnosis. */
  policyVersion?: string;
  /** Optional only because old plan files remain readable for diagnosis. */
  policyHash?: string;
  cacheRoot: string;
  createdAt: string;
  expiresAt: string;
  budgetBytes: number;
  totalBytes: number;
  overBudgetBytes: number;
  bytesByKind: Record<LocalCacheArtifactKind, number>;
  items: LocalCachePlanItem[];
  totals: {
    inspected: number;
    eligible: number;
    eligibleBytes: number;
    blocked: number;
    blockedBytes: number;
    held: number;
  };
}

export type CurrentLocalCacheLifecyclePlan =
  LocalCacheLifecyclePlan & CurrentLifecyclePolicyIdentity;

export interface LocalCacheApplyItem {
  artifactId: string;
  path: string;
  status: "deleted" | "skipped" | "blocked" | "failed";
  bytes: number;
  reason?: string;
}

export interface LocalCacheLifecycleExecution {
  planId: string;
  planHash: string;
  /** Optional only because old execution records remain readable for diagnosis. */
  policyVersion?: string;
  /** Optional only because old execution records remain readable for diagnosis. */
  policyHash?: string;
  startedAt: string;
  completedAt: string;
  items: LocalCacheApplyItem[];
  totals: {
    deleted: number;
    deletedBytes: number;
    skipped: number;
    blocked: number;
    failed: number;
  };
}

export type CurrentLocalCacheLifecycleExecution =
  LocalCacheLifecycleExecution & CurrentLifecyclePolicyIdentity;

export interface LocalCacheLifecycleAdapter {
  inspect(path: string): LocalCacheArtifact | undefined | Promise<LocalCacheArtifact | undefined>;
  remove(path: string): void | Promise<void>;
}

type GuardName = keyof LocalCacheGuardSnapshot;

const guardLabels: Record<GuardName, string> = {
  terminal: "fleet, task, or run is not proven terminal",
  processAbsent: "conductor or worker process is not proven absent",
  noLiveLease: "live lease is present or cannot be ruled out",
  noRecentHeartbeat: "recent heartbeat is present or cannot be ruled out",
  worktreeClean: "worktree cleanliness is not proven",
  commitsDurable: "unpushed or unreferenced commits cannot be ruled out",
  deliveryAcknowledged: "outbox delivery is not acknowledged",
  dlqTerminal: "DLQ or redrive state is not terminal",
  rebuildable: "derived state is not proven rebuildable",
  notCurrentGeneration: "current derived generation is still active",
  noHold: "legal or operator hold is present or cannot be ruled out"
};

const requiredGuards: Record<LocalCacheArtifactKind, readonly GuardName[]> = {
  fleet: [
    "terminal",
    "processAbsent",
    "noLiveLease",
    "noRecentHeartbeat",
    "worktreeClean",
    "commitsDurable",
    "deliveryAcknowledged",
    "dlqTerminal",
    "noHold"
  ],
  worktree: [
    "terminal",
    "processAbsent",
    "noLiveLease",
    "noRecentHeartbeat",
    "worktreeClean",
    "commitsDurable",
    "noHold"
  ],
  log: ["terminal", "processAbsent", "noLiveLease", "noRecentHeartbeat", "noHold"],
  snapshot: ["rebuildable", "notCurrentGeneration", "noHold"],
  outbox: ["deliveryAcknowledged", "noHold"],
  archive: ["deliveryAcknowledged", "noHold"],
  dlq: ["dlqTerminal", "deliveryAcknowledged", "noHold"],
  embedding: ["rebuildable", "notCurrentGeneration", "noHold"],
  harness: ["processAbsent", "noRecentHeartbeat", "noHold"],
  other: ["noHold"]
};

function assertTimestamp(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be an ISO timestamp.`);
  return parsed;
}

/**
 * A fully qualified Win32 path split into its root and plain name segments, or undefined when the
 * spelling does not determine one location on its own.
 *
 * Fully qualified means `C:\dir` or `\\server\share\dir`. Everything the lexical form leaves open is
 * refused, because the lifecycle deletes what a plan names: a drive-relative `C:dir` and a
 * drive-less `\dir` depend on the process's current drive or directory; a device path (`\\?\`,
 * `\\.\`) bypasses Win32 normalization; `.` and `..` segments and names ending in a dot or a space
 * are rewritten by Win32, so two different strings can name one directory; a colon past the drive
 * names an alternate data stream. Only the drive letter is case-folded.
 */
function fullyQualifiedWin32Path(value: string): { root: string; segments: string[] } | undefined {
  const normalized = value.replaceAll("\\", "/");
  if (normalized.includes("\0")) return undefined;
  let root: string;
  let rest: string;
  const unc = /^\/\/([^/]+)\/([^/]+)(?:\/|$)/.exec(normalized);
  if (unc) {
    if ([unc[1]!, unc[2]!].some((name) => name === "?" || /[. ]$/.test(name) || name.includes(":"))) return undefined;
    root = `//${unc[1]}/${unc[2]}`;
    rest = normalized.slice(unc[0].length);
  } else if (/^[A-Za-z]:\//.test(normalized)) {
    root = `${normalized[0]!.toUpperCase()}:`;
    rest = normalized.slice(3);
  } else {
    return undefined;
  }
  const segments = rest.split("/").filter((segment, index, all) => segment !== "" || index < all.length - 1);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || /[. ]$/.test(segment) || segment.includes(":")) {
      return undefined;
    }
  }
  return { root, segments };
}

/**
 * How the cache root is spelled, which decides what an artifact path has to prove.
 *
 * `posix` is the historical rule and is all a non-Windows host ever applies: root and artifact
 * paths start with `/`. A Windows host additionally accepts a fully qualified Win32 root (a UNC
 * root counts however its separators are written, `\\\\server\\share` or `//server/share`), and then
 * every artifact must be a fully qualified path strictly inside that root (same drive or share,
 * the root's segments as an exact prefix), so accepting `C:\...` never widens what a plan can name.
 */
type LocalCacheRootShape =
  | { kind: "posix" }
  | { kind: "win32"; root: string; segments: string[] };

function localCacheRootShape(cacheRoot: string, platform: NodeJS.Platform): LocalCacheRootShape {
  // Windows reads two leading separators, in either spelling, as a UNC root: `//server/share/dir`
  // is the share `\\server\share`, not a slash-rooted path. It takes the Win32 rule there, so it
  // has to be a fully qualified share root and its artifacts have to sit inside it.
  const win32UncSpelling = platform === "win32" && /^[\\/]{2}/.test(cacheRoot);
  if (cacheRoot.startsWith("/") && !win32UncSpelling) return { kind: "posix" };
  const qualified = platform === "win32" ? fullyQualifiedWin32Path(cacheRoot) : undefined;
  if (!qualified) throw new Error("Local cache root must be absolute.");
  return { kind: "win32", ...qualified };
}

function assertArtifactPath(artifact: LocalCacheArtifact, rootShape: LocalCacheRootShape): void {
  if (rootShape.kind === "posix") {
    if (!artifact.path.startsWith("/")) throw new Error(`Local cache artifact ${artifact.id} path must be absolute.`);
    return;
  }
  const qualified = fullyQualifiedWin32Path(artifact.path);
  if (!qualified) throw new Error(`Local cache artifact ${artifact.id} path must be absolute.`);
  if (
    qualified.root !== rootShape.root ||
    qualified.segments.length <= rootShape.segments.length ||
    !rootShape.segments.every((segment, index) => segment === qualified.segments[index])
  ) {
    throw new Error(`Local cache artifact ${artifact.id} path must be inside the cache root.`);
  }
}

function assertArtifact(artifact: LocalCacheArtifact, rootShape: LocalCacheRootShape): void {
  if (!artifact.id.trim()) throw new Error("Local cache artifact id is required.");
  assertArtifactPath(artifact, rootShape);
  if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0) {
    throw new Error(`Local cache artifact ${artifact.id} bytes must be a non-negative safe integer.`);
  }
  if (!Number.isFinite(artifact.hotWindowHours) || artifact.hotWindowHours <= 0) {
    throw new Error(`Local cache artifact ${artifact.id} hotWindowHours must be positive.`);
  }
  assertTimestamp(artifact.modifiedAt, `Local cache artifact ${artifact.id} modifiedAt`);
}

export function localCacheArtifactHash(artifact: LocalCacheArtifact): string {
  return sha256(artifact);
}

export function localCacheGuardBlockReasons(artifact: LocalCacheArtifact): string[] {
  return requiredGuards[artifact.kind]
    .filter((guard) => artifact.guards[guard] !== true)
    .map((guard) => {
      const evidence = artifact.guards[guard];
      return evidence === "unknown" || evidence === undefined
        ? `ambiguous: ${guardLabels[guard]}`
        : guardLabels[guard];
    });
}

function planPayload(plan: Omit<LocalCacheLifecyclePlan, "hash">): unknown {
  return plan;
}

export function buildLocalCacheLifecyclePlan(
  snapshot: LocalCacheSnapshot,
  input: {
    planId?: string;
    createdAt?: string;
    expiresAt?: string;
    expiresInMinutes?: number;
    budgetBytes?: number;
    policyVersion?: string;
    policyHash?: string;
    /** Host whose path rules the snapshot was taken under. Defaults to `process.platform`. */
    platform?: NodeJS.Platform;
  } = {}
): CurrentLocalCacheLifecyclePlan {
  const createdAt = input.createdAt ?? snapshot.inspectedAt;
  const createdMs = assertTimestamp(createdAt, "Local cache plan createdAt");
  const expiresAt = input.expiresAt ??
    new Date(createdMs + (input.expiresInMinutes ?? 15) * 60_000).toISOString();
  const expiresMs = assertTimestamp(expiresAt, "Local cache plan expiresAt");
  if (expiresMs <= createdMs) throw new Error("Local cache plan expiresAt must be later than createdAt.");
  const budgetBytes = input.budgetBytes ?? DEFAULT_LOCAL_CACHE_BUDGET_BYTES;
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) {
    throw new Error("Local cache budgetBytes must be a positive safe integer.");
  }
  const rootShape = localCacheRootShape(snapshot.cacheRoot, input.platform ?? process.platform);

  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const items = snapshot.artifacts.map((artifact): LocalCachePlanItem => {
    assertArtifact(artifact, rootShape);
    if (seenIds.has(artifact.id)) throw new Error(`Duplicate local cache artifact id: ${artifact.id}.`);
    if (seenPaths.has(artifact.path)) throw new Error(`Duplicate local cache artifact path: ${artifact.path}.`);
    seenIds.add(artifact.id);
    seenPaths.add(artifact.path);
    const ageHours = (createdMs - Date.parse(artifact.modifiedAt)) / 3_600_000;
    const blockedReasons = localCacheGuardBlockReasons(artifact);
    const ageEligible = Number.isFinite(ageHours) && ageHours >= artifact.hotWindowHours;
    return {
      artifact,
      artifactHash: localCacheArtifactHash(artifact),
      eligible: ageEligible && blockedReasons.length === 0,
      ageHours: Number.isFinite(ageHours) ? ageHours : null,
      blockedReasons
    };
  });
  const eligible = items.filter((item) => item.eligible);
  const blocked = items.filter((item) =>
    item.ageHours !== null &&
    item.ageHours >= item.artifact.hotWindowHours &&
    item.blockedReasons.length > 0
  );
  const policyIdentity = resolveCurrentLifecyclePolicyIdentity(input, "Local cache lifecycle plan build");
  const withoutHash: Omit<CurrentLocalCacheLifecyclePlan, "hash"> = {
    id: input.planId ?? randomUUID(),
    ...policyIdentity,
    cacheRoot: snapshot.cacheRoot,
    createdAt,
    expiresAt,
    budgetBytes,
    totalBytes: snapshot.totalBytes,
    overBudgetBytes: Math.max(0, snapshot.totalBytes - budgetBytes),
    bytesByKind: snapshot.bytesByKind,
    items,
    totals: {
      inspected: items.length,
      eligible: eligible.length,
      eligibleBytes: eligible.reduce((sum, item) => sum + item.artifact.bytes, 0),
      blocked: blocked.length,
      blockedBytes: blocked.reduce((sum, item) => sum + item.artifact.bytes, 0),
      held: items.length - eligible.length - blocked.length
    }
  };
  return { ...withoutHash, hash: sha256(planPayload(withoutHash)) };
}

export function assertLocalCacheLifecyclePlan(
  plan: LocalCacheLifecyclePlan,
  now = new Date().toISOString()
): asserts plan is CurrentLocalCacheLifecyclePlan {
  const { hash, ...withoutHash } = plan;
  if (sha256(planPayload(withoutHash)) !== hash) throw new Error(`Local cache plan ${plan.id} hash mismatch.`);
  assertCurrentLifecyclePolicyIdentity(plan, `Local cache plan ${plan.id}`);
  const createdAtMs = assertTimestamp(plan.createdAt, `Local cache plan ${plan.id} createdAt`);
  const expiresAtMs = assertTimestamp(plan.expiresAt, `Local cache plan ${plan.id} expiresAt`);
  if (expiresAtMs <= createdAtMs) {
    throw new Error(`Local cache plan ${plan.id} expiresAt must be later than createdAt.`);
  }
  if (expiresAtMs <= assertTimestamp(now, "Local cache apply now")) {
    throw new Error(`Local cache plan ${plan.id} expired at ${plan.expiresAt}.`);
  }
}

export async function applyLocalCacheLifecyclePlan(
  adapter: LocalCacheLifecycleAdapter,
  plan: LocalCacheLifecyclePlan,
  input: { planHash: string; now?: string }
): Promise<CurrentLocalCacheLifecycleExecution> {
  if (input.planHash !== plan.hash) throw new Error(`Local cache plan ${plan.id} hash mismatch.`);
  const startedAt = input.now ?? new Date().toISOString();
  assertLocalCacheLifecyclePlan(plan, startedAt);
  const items: LocalCacheApplyItem[] = [];

  for (const planned of plan.items.filter((item) => item.eligible)) {
    const current = await adapter.inspect(planned.artifact.path);
    if (!current) {
      items.push({
        artifactId: planned.artifact.id,
        path: planned.artifact.path,
        status: "skipped",
        bytes: 0,
        reason: "artifact already absent"
      });
      continue;
    }
    if (
      current.id !== planned.artifact.id ||
      current.path !== planned.artifact.path ||
      localCacheArtifactHash(current) !== planned.artifactHash
    ) {
      items.push({
        artifactId: planned.artifact.id,
        path: planned.artifact.path,
        status: "blocked",
        bytes: current.bytes,
        reason: "artifact or guard evidence changed after plan"
      });
      continue;
    }
    const reasons = localCacheGuardBlockReasons(current);
    if (reasons.length > 0) {
      items.push({
        artifactId: planned.artifact.id,
        path: planned.artifact.path,
        status: "blocked",
        bytes: current.bytes,
        reason: reasons.join("; ")
      });
      continue;
    }
    try {
      await adapter.remove(planned.artifact.path);
      items.push({
        artifactId: planned.artifact.id,
        path: planned.artifact.path,
        status: "deleted",
        bytes: current.bytes
      });
    } catch (error) {
      items.push({
        artifactId: planned.artifact.id,
        path: planned.artifact.path,
        status: "failed",
        bytes: current.bytes,
        reason: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const completedAt = input.now ?? new Date().toISOString();
  return {
    planId: plan.id,
    planHash: plan.hash,
    policyVersion: plan.policyVersion,
    policyHash: plan.policyHash,
    startedAt,
    completedAt,
    items,
    totals: {
      deleted: items.filter((item) => item.status === "deleted").length,
      deletedBytes: items
        .filter((item) => item.status === "deleted")
        .reduce((sum, item) => sum + item.bytes, 0),
      skipped: items.filter((item) => item.status === "skipped").length,
      blocked: items.filter((item) => item.status === "blocked").length,
      failed: items.filter((item) => item.status === "failed").length
    }
  };
}
