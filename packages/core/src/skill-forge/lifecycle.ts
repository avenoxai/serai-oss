import { createReceipt, sha256 } from "../receipt.js";
import { slugifySkillName } from "../skills.js";
import { inScope, skillScopePrecedence } from "./internal.js";
import type {
  AgentCreatedSkillLifecycle,
  HubDataset,
  ResourceVersionRecord,
  SkillCandidate,
  SkillCurationAction,
  SkillCurationPlan,
  SkillTombstone,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID
} from "../types.js";
import type { AppendPersistOptions } from "../contracts/kernel-ledgers.js";
import type { createFeatureCheckpoint, createResourceVersion } from "../versioning.js";

export interface SkillLifecycleStore {
  snapshot(): HubDataset;
  appendSkillCandidate(skill: SkillCandidate): SkillCandidate;
  appendSkillUsage(record: SkillUsageRecord): SkillUsageRecord;
  appendSkillTombstone(tombstone: SkillTombstone): SkillTombstone;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  createResourceVersion(input: Parameters<typeof createResourceVersion>[0]): ReturnType<typeof createResourceVersion>;
  createFeatureCheckpoint(input: Parameters<typeof createFeatureCheckpoint>[0]): ReturnType<typeof createFeatureCheckpoint>;
}

export interface ApplySkillLifecycleActionInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  action: SkillCurationAction;
  apply?: boolean;
  approvedApprovalId?: UUID;
  now?: string;
}

type SkillLifecycleExecutionAction =
  | SkillCurationAction
  | {
      type: "reactivate";
      skillId: UUID;
      skillName: string;
      reason: string;
      requiresApproval: false;
    };

type SkillLifecycleVersionInput = Omit<ApplySkillLifecycleActionInput, "action"> & {
  action: SkillLifecycleExecutionAction;
};

export interface SkillLifecycleResult {
  decision: "stage" | "applied" | "skipped" | "noop";
  action: SkillLifecycleExecutionAction["type"];
  skillId: UUID;
  reason: string;
  skill?: SkillCandidate;
  usage?: SkillUsageRecord;
  receipt?: ToolCallReceipt;
  beforeVersion?: ResourceVersionRecord;
  afterVersion?: ResourceVersionRecord;
  checkpointId?: UUID;
  tombstone?: SkillTombstone;
}

export interface RecordSkillLifecycleReuseInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillId?: UUID;
  slug?: string;
  counter?: "view" | "use" | "patch";
  now?: string;
}

function isLifecycleOwned(skill: SkillCandidate, usage: SkillUsageRecord): boolean {
  if (usage.pinned || usage.lifecycleState === "pinned" || skill.metadata?.pinned === true) return false;
  if (skill.origin === "human" || skill.origin === "hub-provided" || skill.origin === "imported") return false;
  return usage.agentCreated === true && (skill.origin === "agent" || skill.origin === "background-review" || skill.origin === "gardener");
}

function usageForSkill(dataset: HubDataset, skill: SkillCandidate, now: string): SkillUsageRecord {
  return dataset.skillUsage.find((usage) => usage.skillId === skill.id && inScope(usage, skill.workspaceId, skill.projectId)) ?? {
    id: `usage_${skill.id}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    lifecycleState: skill.status === "archived" ? "archived" : "active",
    agentCreated: skill.origin === "agent" || skill.origin === "background-review" || skill.origin === "gardener",
    pinned: skill.origin === "human" || skill.origin === "hub-provided",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: now,
    updatedAt: now
  };
}

function skillSnapshot(skill: SkillCandidate, usage: SkillUsageRecord): Record<string, unknown> {
  return {
    skillId: skill.id,
    name: skill.name,
    status: skill.status,
    origin: skill.origin,
    draftContent: skill.draftContent,
    evidence: skill.evidence,
    metadata: skill.metadata,
    usage: {
      lifecycleState: usage.lifecycleState,
      pinned: usage.pinned,
      agentCreated: usage.agentCreated,
      viewCount: usage.viewCount,
      useCount: usage.useCount,
      patchCount: usage.patchCount,
      outcomes: usage.outcomes,
      archivedAt: usage.archivedAt
    }
  };
}

function lifecycleReceipt(input: ApplySkillLifecycleActionInput, skill: SkillCandidate, usage: SkillUsageRecord, nextState: AgentCreatedSkillLifecycle | "superseded"): ToolCallReceipt {
  const toolName = input.action.type === "mark-stale"
    ? "hub_skill_lifecycle_mark_stale"
    : input.action.type === "merge-into-umbrella"
      ? "hub_skill_lifecycle_supersede"
      : "hub_skill_lifecycle_archive";
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName,
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ skillId: skill.id, action: input.action.type, nextState }),
    input: {
      skillId: skill.id,
      skillName: skill.name,
      previousLifecycleState: usage.lifecycleState,
      nextState,
      reason: input.action.reason,
      targetSkillId: input.action.targetSkillId,
      approvedApprovalId: input.approvedApprovalId
    },
    metadata: {
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false,
      approvalId: input.approvedApprovalId
    }
  });
}

function tombstoneFor(input: ApplySkillLifecycleActionInput, skill: SkillCandidate, receipt: ToolCallReceipt, now: string): SkillTombstone {
  const slug = slugifySkillName(skill.name);
  const bodySha = skill.draftContent ? sha256(skill.draftContent) : undefined;
  const cause = input.action.type === "merge-into-umbrella"
    ? "superseded"
    : input.action.reason.toLowerCase().includes("low-effectiveness")
      ? "low-effectiveness"
      : "unused";
  return {
    id: `skill_tomb_${sha256({ skillId: skill.id, bodySha, archivedAt: now }).slice(0, 24)}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    slug,
    canonicalKey: `${skill.workspaceId}:${skill.projectId ?? "global"}:${slug}`,
    archivedSkillId: skill.id,
    supersededBySkillId: input.action.targetSkillId,
    bodySha,
    cause,
    reason: input.action.reason,
    archivedAt: now,
    sourceReceiptIds: [receipt.id],
    createdAt: now
  };
}

function recordSkillVersion(store: SkillLifecycleStore, input: SkillLifecycleVersionInput, skill: SkillCandidate, usage: SkillUsageRecord, operation: "update" | "archive" | "deprecate" | "restore", summary: string, sourceReceiptIds: UUID[] = []) {
  return store.createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: skill.id,
    resourceName: skill.name,
    operation,
    snapshot: skillSnapshot(skill, usage),
    changeSummary: summary,
    sourceReceiptIds
  }).version;
}

export function applySkillLifecycleActionOnStore(store: SkillLifecycleStore, input: ApplySkillLifecycleActionInput): SkillLifecycleResult {
  const dataset = store.snapshot();
  const skill = dataset.skills.find((candidate) => candidate.id === input.action.skillId && inScope(candidate, input.workspaceId, input.projectId));
  if (!skill) {
    return { decision: "skipped", action: input.action.type, skillId: input.action.skillId, reason: "skill not found in scope" };
  }
  const now = input.now ?? new Date().toISOString();
  const usage = usageForSkill(dataset, skill, now);

  if (input.action.type === "keep") {
    return { decision: "skipped", action: input.action.type, skillId: skill.id, reason: input.action.reason, skill, usage };
  }
  if (!isLifecycleOwned(skill, usage)) {
    return { decision: "skipped", action: input.action.type, skillId: skill.id, reason: "skill is not eligible for hub lifecycle mutation", skill, usage };
  }
  if (input.action.type === "merge-into-umbrella") {
    const targetSkillId = input.action.targetSkillId;
    const target = typeof targetSkillId === "string" && targetSkillId !== skill.id
      ? dataset.skills.find((candidate) => candidate.id === targetSkillId && inScope(candidate, input.workspaceId, input.projectId))
      : undefined;
    if (!target) {
      return { decision: "skipped", action: input.action.type, skillId: skill.id, reason: "merge target must be a different skill in scope", skill, usage };
    }
    // A retired target cannot absorb another skill: the tombstone would point at a skill that is
    // itself superseded or archived (a plan can go stale between planning and apply).
    const targetRetired = target.status === "archived"
      || target.status === "deprecated"
      || dataset.skillUsage.some((item) => item.skillId === target.id && inScope(item, target.workspaceId, target.projectId) && item.lifecycleState === "archived");
    if (targetRetired) {
      return { decision: "skipped", action: input.action.type, skillId: skill.id, reason: "merge target must not be archived or deprecated", skill, usage };
    }
  }
  if (input.action.requiresApproval && !input.approvedApprovalId) {
    return { decision: "stage", action: input.action.type, skillId: skill.id, reason: "approval required before applying lifecycle action", skill, usage };
  }
  if (input.apply !== true) {
    return { decision: "stage", action: input.action.type, skillId: skill.id, reason: input.action.reason, skill, usage };
  }

  const nextLifecycleState: AgentCreatedSkillLifecycle = input.action.type === "mark-stale" ? "stale" : "archived";
  const nextSkillStatus = input.action.type === "mark-stale" ? skill.status : input.action.type === "merge-into-umbrella" ? "deprecated" : "archived";
  const beforeVersion = recordSkillVersion(store, input, skill, usage, "update", `Pre-lifecycle snapshot for ${input.action.type} on skill "${skill.name}".`);
  const checkpoint = store.createFeatureCheckpoint({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: `Before ${input.action.type}: ${skill.name}`,
    description: "Reversible skill lifecycle checkpoint.",
    resourceKinds: ["skill"],
    sourceReceiptIds: [beforeVersion.id]
  }).checkpoint;
  const receipt = store.appendReceipt(lifecycleReceipt(input, skill, usage, input.action.type === "merge-into-umbrella" ? "superseded" : nextLifecycleState));
  const nextUsage: SkillUsageRecord = {
    ...usage,
    lifecycleState: nextLifecycleState,
    archivedAt: nextLifecycleState === "archived" ? now : usage.archivedAt,
    updatedAt: now
  };
  const nextSkill: SkillCandidate = {
    ...skill,
    status: nextSkillStatus,
    updatedAt: now,
    metadata: {
      ...(skill.metadata ?? {}),
      lifecycle: {
        state: nextLifecycleState,
        action: input.action.type,
        reason: input.action.reason,
        targetSkillId: input.action.targetSkillId,
        updatedAt: now,
        receiptId: receipt.id
      }
    }
  };
  store.appendSkillUsage(nextUsage);
  store.appendSkillCandidate(nextSkill);
  const afterVersion = recordSkillVersion(
    store,
    input,
    nextSkill,
    nextUsage,
    input.action.type === "mark-stale" ? "update" : input.action.type === "merge-into-umbrella" ? "deprecate" : "archive",
    `Applied ${input.action.type} to skill "${skill.name}" without deleting its body.`,
    [receipt.id, beforeVersion.id]
  );
  const tombstone = nextLifecycleState === "archived" ? store.appendSkillTombstone(tombstoneFor(input, nextSkill, receipt, now)) : undefined;
  return {
    decision: "applied",
    action: input.action.type,
    skillId: skill.id,
    reason: input.action.reason,
    skill: nextSkill,
    usage: nextUsage,
    receipt,
    beforeVersion,
    afterVersion,
    checkpointId: checkpoint.id,
    tombstone
  };
}

/**
 * No production caller by design (RDM1001-29): skill curation is plan-only on every surface until
 * SKR-1's unblock conditions hold, and any future apply surface must be approval-gated.
 */
export function applySkillCurationPlanOnStore(
  store: SkillLifecycleStore,
  input: Omit<ApplySkillLifecycleActionInput, "action"> & { plan: SkillCurationPlan }
): SkillLifecycleResult[] {
  return input.plan.actions.map((action) => applySkillLifecycleActionOnStore(store, { ...input, action }));
}

export function recordSkillLifecycleReuseOnStore(store: SkillLifecycleStore, input: RecordSkillLifecycleReuseInput): SkillLifecycleResult {
  const dataset = store.snapshot();
  const matches = dataset.skills.filter((candidate) => {
    if (!inScope(candidate, input.workspaceId, input.projectId)) return false;
    if (input.skillId) return candidate.id === input.skillId;
    return Boolean(input.slug && slugifySkillName(candidate.name) === input.slug);
  });
  // A project skill shadows broader namesakes. Only ties at the narrowest
  // matching scope are ambiguous; explicit ids retain their existing behavior.
  const bestRank = matches.reduce((rank, candidate) => Math.min(rank, skillScopePrecedence(candidate, input.projectId)), Infinity);
  const selected = input.skillId ? matches : matches.filter((candidate) => skillScopePrecedence(candidate, input.projectId) === bestRank);
  if (!input.skillId && selected.length > 1) {
    return {
      decision: "skipped",
      action: "reactivate",
      skillId: input.slug ?? "unknown",
      reason: "multiple skills match slug in scope; supply skillId"
    };
  }
  const skill = selected[0];
  if (!skill) {
    return { decision: "skipped", action: "mark-stale", skillId: input.skillId ?? input.slug ?? "unknown", reason: "skill not found in scope" };
  }
  // F-SKILL-LIFECYCLE-ACTIVE-RESTORE-FALSE-REACTIVATE-001: a pure restore (no reuse
  // counter) of a skill that is ALREADY active is not a reactivation. Writing a
  // hub_skill_lifecycle_reactivate receipt + a `restore` resource version and returning
  // `applied` would be a false audit reactivation. Return a distinct no-op with no receipt
  // and no version. The reuse-counter path (view/use/patch) still reactivates archived/
  // deprecated skills as before (and legitimately bumps counters on active skills).
  if (input.counter === undefined && skill.status === "active") {
    return {
      decision: "noop",
      action: "reactivate",
      skillId: skill.id,
      reason: "skill already active; restore is a no-op"
    };
  }
  const now = input.now ?? new Date().toISOString();
  const usage = usageForSkill(dataset, skill, now);
  const nextUsage: SkillUsageRecord = {
    ...usage,
    lifecycleState: "active",
    archivedAt: undefined,
    updatedAt: now,
    viewCount: input.counter === "view" ? usage.viewCount + 1 : usage.viewCount,
    useCount: input.counter === "use" ? usage.useCount + 1 : usage.useCount,
    patchCount: input.counter === "patch" ? usage.patchCount + 1 : usage.patchCount,
    lastViewedAt: input.counter === "view" ? now : usage.lastViewedAt,
    lastUsedAt: input.counter === "use" ? now : usage.lastUsedAt,
    lastPatchedAt: input.counter === "patch" ? now : usage.lastPatchedAt
  };
  const nextSkill: SkillCandidate = {
    ...skill,
    status: skill.status === "archived" || skill.status === "deprecated" ? "active" : skill.status,
    updatedAt: now,
    metadata: {
      ...(skill.metadata ?? {}),
      lifecycle: {
        state: "active",
        action: "reuse",
        updatedAt: now
      }
    }
  };
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_skill_lifecycle_reactivate",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ skillId: skill.id, counter: input.counter, state: "active" }),
    input: { skillId: skill.id, slug: input.slug, counter: input.counter },
    metadata: { modelAuthority: "hub-records-state-only", hubGeneratesSkillBody: false }
  }));
  store.appendSkillUsage(nextUsage);
  store.appendSkillCandidate(nextSkill);
  const afterVersion = recordSkillVersion(
    store,
    { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, action: { type: "reactivate", skillId: skill.id, skillName: skill.name, reason: "reuse", requiresApproval: false } },
    nextSkill,
    nextUsage,
    "restore",
    `Reactivated skill "${skill.name}" after observed reuse.`,
    [receipt.id]
  );
  return {
    decision: "applied",
    action: "reactivate",
    skillId: skill.id,
    reason: "skill reactivated after reuse",
    skill: nextSkill,
    usage: nextUsage,
    receipt,
    afterVersion
  };
}
