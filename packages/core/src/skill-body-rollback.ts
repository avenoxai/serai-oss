import { resolveActorAccess } from "./access.js";
import { validateApprovalForTool } from "./approvals.js";
import { createReceipt, sha256 } from "./receipt.js";
import {
  appendSkillBodyVersion,
  loadSkillBodyVersions,
  skillBodyStateOfVersion,
  SKILL_BODY_VERSION_HISTORY_WINDOW,
  type SkillBodyVersionState,
  type SkillBodyVersionStore
} from "./skill-body-versions.js";
import { isAutonomousPromotionOrigin } from "./skill-promotion-policy.js";
import { SKILL_PACKAGE_SEMVER_PATTERN } from "./skill-package-v1.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { isSkillLoadableByActor } from "./skills.js";
import type {
  AgentSurface,
  ApprovalRequest,
  HubDataset,
  ResourceVersionRecord,
  SkillCandidate,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID
} from "./types.js";

/**
 * Single-step rollback of a skill BODY over the version ledger (adr-skill-body-ledger-v0).
 *
 * Every accepted body write records its state in `resource_versions` (`skill-body-versions.ts`):
 * body, description and trigger, cited to the writer's receipt. A rollback undoes exactly the
 * newest recorded write by restoring the newest EARLIER recorded state that differs from it, as a
 * FORWARD write — a new skill revision plus a new `restore` version — so nothing is deleted and a
 * rollback can itself be rolled back.
 *
 * It is approval-bound, like the version ledger's checkpoint rollback
 * (`destructiveRollbackRequiresApproval`): `planSkillBodyRollback` is read-only and returns a
 * deterministic plan and its hash; `applySkillBodyRollbackOnStore` refuses unless an APPROVED,
 * unconsumed, one-shot approval for `hub_rollback_skill_body` is bound to exactly that plan hash,
 * re-derives the plan from the current ledger (so a write that landed after the approval makes it
 * stale), and consumes the approval before it writes.
 */

/** The governed tool name an approval must carry to authorize a skill body rollback. */
export const SKILL_BODY_ROLLBACK_TOOL = "hub_rollback_skill_body";

export type SkillBodyRollbackRefusalCode =
  /** No such skill in scope, or one this actor cannot read (answered identically on purpose). */
  | "unknown_skill"
  /** Pinned, or an origin the gardener may never touch (human, imported, hub-provided). */
  | "protected_skill"
  /** The actor holds no write seat in the workspace. */
  | "not_permitted"
  /** The version ledger holds no body version for this skill. */
  | "no_recorded_history"
  /** The skill's current state is not its newest recorded state: a writer bypassed the recorder. */
  | "body_changed_since"
  /** The caller named a version or receipt that is not the newest recorded write. */
  | "not_latest_version"
  /** Nothing earlier in the recorded window differs from the newest state. */
  | "no_prior_body"
  /** The chosen restore would leave the live row exactly as it is: refused rather than burn an approval. */
  | "nothing_to_undo"
  /** A version's recorded digest does not match the bytes it carries. */
  | "version_record_corrupt"
  /** Apply: the plan no longer matches the ledger (a write landed after it was made). */
  | "plan_stale"
  /** Apply: the approval is missing, not approved, consumed, expired or bound to another plan. */
  | "approval_invalid";

export interface SkillBodyRollbackRefusal {
  code: SkillBodyRollbackRefusalCode;
  message: string;
  hint?: string;
}

/** Deterministic: the same ledger and skill always yield the same plan, and so the same hash. */
export interface SkillBodyRollbackPlan {
  kind: "skill-body-rollback.v1";
  toolName: typeof SKILL_BODY_ROLLBACK_TOOL;
  riskLevel: "write";
  requiresApproval: true;
  workspaceId: UUID;
  projectId?: UUID;
  skillId: UUID;
  skillName: string;
  /** The newest recorded write — the one being undone. */
  from: { versionId: UUID; version: number; contentSha: string };
  /** The recorded state being restored. */
  to: { versionId: UUID; version: number; contentSha: string };
  /** False when the restored version recorded no description/trigger (converge-hub, lifecycle). */
  restoresDescription: boolean;
  restoresTriggerReason: boolean;
}

export interface PlanSkillBodyRollbackInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillId: UUID;
  /** Optional guard: the version the caller believes is the newest. Refused if it is not. */
  versionId?: UUID;
  /** Optional guard: the receipt of the write the caller means to undo. Refused if not the newest. */
  contributionReceiptId?: UUID;
}

export type PlanSkillBodyRollbackResult =
  | { planned: true; plan: SkillBodyRollbackPlan; planHash: string }
  | { planned: false; skillId: UUID; error: SkillBodyRollbackRefusal };

export interface SkillBodyRollbackStore extends Pick<SkillBodyVersionStore, "snapshot" | "appendResourceVersion" | "listResourceVersionHistory"> {
  appendSkillCandidate(candidate: SkillCandidate): SkillCandidate;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt?: string): unknown;
  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): unknown;
}

export interface ApplySkillBodyRollbackInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  plan: SkillBodyRollbackPlan;
  approvedApprovalId: UUID;
  reason?: string;
  now?: string;
}

export type ApplySkillBodyRollbackResult =
  | {
      rolledBack: true;
      plan: SkillBodyRollbackPlan;
      skill: SkillCandidate;
      version: ResourceVersionRecord;
      revision: number;
      attemptReceipt: ToolCallReceipt;
      receipt: ToolCallReceipt;
    }
  | { rolledBack: false; skillId: UUID; error: SkillBodyRollbackRefusal };

export function skillBodyRollbackPlanHash(plan: SkillBodyRollbackPlan): string {
  return sha256(plan);
}

function refusePlan(skillId: UUID, error: SkillBodyRollbackRefusal): PlanSkillBodyRollbackResult {
  return { planned: false, skillId, error };
}

function refuseApply(skillId: UUID, error: SkillBodyRollbackRefusal): ApplySkillBodyRollbackResult {
  return { rolledBack: false, skillId, error };
}

function inScope(skill: SkillCandidate, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (skill.workspaceId !== input.workspaceId) return false;
  return skill.scope === "global" || (input.projectId !== undefined && skill.projectId === input.projectId);
}

function hubRevisionOf(skill: SkillCandidate): number | undefined {
  const raw = skill.draftManifest?.version;
  // Legacy absent/package-semver manifests carry no numeric hub revision. A
  // supplied numeric revision, however, must permit a safe forward increment.
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  if (typeof raw === "string" && SKILL_PACKAGE_SEMVER_PATTERN.test(raw)) return 0;
  if (typeof raw === "string" && raw.trim().length === 0) return undefined;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < Number.MAX_SAFE_INTEGER ? parsed : undefined;
}

/**
 * A version whose recorded `contentSha` does not hash its own `draftContent` changed after it was
 * written (or was written by something other than a recorder): its bytes cannot be trusted to
 * restore. Rows that recorded no digest (older writers) are judged by their bytes alone.
 */
function versionIntegrityIntact(version: ResourceVersionRecord): boolean {
  const snapshot = version.snapshot as Record<string, unknown> | undefined;
  const recorded = snapshot?.contentSha;
  const body = snapshot?.draftContent;
  if (typeof body !== "string") return false;
  return recorded === undefined || recorded === skillContentDigest(body);
}

/** Does `state` (a recorded version) describe exactly this skill row, as far as it recorded? */
function stateMatchesSkill(state: SkillBodyVersionState, skill: SkillCandidate): boolean {
  if (state.contentSha !== skillContentDigest(skill.draftContent ?? "")) return false;
  if (state.description !== undefined && state.description !== skill.description) return false;
  if (state.triggerReason !== undefined && state.triggerReason !== skill.triggerReason) return false;
  return true;
}

/**
 * Would restoring `state` change the live row at all — its body, or any description/trigger the
 * state recorded (an unrecorded field is left as it is by the restore)? A plan that would not is
 * refused `nothing_to_undo` instead of spending an approval on a no-op.
 */
export function skillBodyRestoreChangesSkill(
  state: SkillBodyVersionState,
  skill: Pick<SkillCandidate, "draftContent" | "description" | "triggerReason">
): boolean {
  return state.contentSha !== skillContentDigest(skill.draftContent ?? "") ||
    (state.description !== undefined && state.description !== skill.description) ||
    (state.triggerReason !== undefined && state.triggerReason !== skill.triggerReason);
}

/** Does an earlier recorded state differ from the head in anything it recorded? */
function stateDiffers(candidate: SkillBodyVersionState, head: SkillBodyVersionState): boolean {
  if (candidate.contentSha !== head.contentSha) return true;
  if (candidate.description !== undefined && candidate.description !== head.description) return true;
  if (candidate.triggerReason !== undefined && candidate.triggerReason !== head.triggerReason) return true;
  return false;
}

function isPinned(dataset: HubDataset, skill: SkillCandidate, workspaceId: UUID): boolean {
  const usage = dataset.skillUsage.find((item) => item.skillId === skill.id && item.workspaceId === workspaceId);
  return skill.metadata?.pinned === true || usage?.pinned === true || usage?.lifecycleState === "pinned";
}

/**
 * Resolve the skill a rollback may touch, or refuse. Shared by plan and apply, and run BEFORE the
 * ledger read so an unreadable or protected skill never costs (or reveals) a history query.
 */
function resolveRollbackSkill(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; skillId: UUID }
): { skill: SkillCandidate } | { error: SkillBodyRollbackRefusal } {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    return { error: { code: "not_permitted", message: "Rolling back a skill body requires an editor-capable agent identity." } };
  }

  // SKR-36: a write seat is workspace-wide, a skill's audience is per-row. What this actor cannot
  // READ it cannot roll back either, and an unreadable skill answers exactly like an absent one, so
  // the refusal neither confirms the id nor names the skill.
  const skill = dataset.skills.find(
    (candidate) =>
      candidate.id === input.skillId &&
      inScope(candidate, input) &&
      isSkillLoadableByActor({
        dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        skill: candidate
      })
  );
  if (!skill) return { error: { code: "unknown_skill", message: `No skill ${input.skillId} in this scope.` } };

  // The gardener's fail-closed set: the undo path must not become the side door through which an
  // agent rewrites a human-authored, imported or hub-provided skill, or a pinned one.
  const pinned = isPinned(dataset, skill, input.workspaceId);
  if (pinned || !isAutonomousPromotionOrigin(skill.origin)) {
    return {
      error: {
        code: "protected_skill",
        message: `Refusing to roll back "${skill.name}": ${pinned ? "the skill is pinned" : `origin "${skill.origin}" is human-authored or imported`}.`,
        hint: "Restore the body yourself with `hub skill save`; the version ledger still holds the bytes."
      }
    };
  }
  if (hubRevisionOf(skill) === undefined) {
    return { error: {
      code: "version_record_corrupt",
      message: `Skill ${skill.id} has an invalid numeric hub revision; refusing to reset its lineage.`
    } };
  }
  return { skill };
}

/**
 * The synchronous half of planning: every check against ONE snapshot and ONE history read. Apply
 * calls this again after its only await, so nothing can land between the stale-plan check and the
 * writes within this process.
 */
function planFromHistory(
  dataset: HubDataset,
  input: PlanSkillBodyRollbackInput,
  history: readonly ResourceVersionRecord[]
): PlanSkillBodyRollbackResult {
  const resolved = resolveRollbackSkill(dataset, input);
  if ("error" in resolved) return refusePlan(input.skillId, resolved.error);
  const { skill } = resolved;

  const head = history[0];
  if (!head) {
    return refusePlan(input.skillId, {
      code: "no_recorded_history",
      message: `Skill ${skill.id} has no recorded body version to roll back.`
    });
  }
  if (!versionIntegrityIntact(head)) {
    return refusePlan(input.skillId, {
      code: "version_record_corrupt",
      message: `Version ${head.id} of skill ${skill.id} records a digest that does not hash its own body.`
    });
  }
  const headState = skillBodyStateOfVersion(head)!;

  if (input.versionId !== undefined && input.versionId !== head.id) {
    return refusePlan(input.skillId, {
      code: "not_latest_version",
      message: `Version ${input.versionId} is not the newest recorded body version of skill ${skill.id} (${head.id}, version ${head.version}).`,
      hint: "Rollback is single-step. Roll back the newest recorded write, then re-evaluate."
    });
  }
  if (input.contributionReceiptId !== undefined && !head.sourceReceiptIds.includes(input.contributionReceiptId)) {
    return refusePlan(input.skillId, {
      code: "not_latest_version",
      message: `Receipt ${input.contributionReceiptId} is not the newest recorded body write of skill ${skill.id} (${head.id}, version ${head.version}).`,
      hint: "Rollback is single-step. Roll back the newest recorded write, then re-evaluate."
    });
  }

  // The live row must BE the newest recorded state. If it is not, something wrote the skill
  // without recording a version (a writer outside the recorder), and "the previous state" of the
  // ledger is no longer the previous state of the skill: restoring it would silently discard that
  // unrecorded write.
  if (!stateMatchesSkill(headState, skill)) {
    return refusePlan(input.skillId, {
      code: "body_changed_since",
      message:
        `Refusing to roll back skill ${skill.id}: its current state no longer matches its newest recorded ` +
        `version ${head.id} (body ${skillContentDigest(skill.draftContent ?? "")} vs recorded ${headState.contentSha}).`,
      hint: "The skill changed without a recorded version. Save the intended body explicitly with `hub skill save`."
    });
  }

  // The head's EFFECTIVE state: what the live row is, as far as any version could record it.
  // Lifecycle, gardener and converge-hub rows record the body but no description or trigger; the
  // check above proved the head's recorded fields equal the live row, so the live row supplies the
  // rest. Comparing an earlier row against the head's bare `undefined` instead made a repair row
  // "differ" from a lifecycle head in a description the head never recorded — and restore the
  // repair onto itself (independent review F2).
  const effectiveHead: SkillBodyVersionState = {
    ...headState,
    description: headState.description ?? skill.description,
    triggerReason: headState.triggerReason ?? skill.triggerReason
  };

  // The newest EARLIER state that differs from the head: a baseline recorded again for a state the
  // ledger already held (a writer on a store without the version facet) is skipped, and an
  // A -> B -> A history restores B — exactly one step back.
  let target: ResourceVersionRecord | undefined;
  for (const candidate of history.slice(1)) {
    if (!versionIntegrityIntact(candidate)) {
      return refusePlan(input.skillId, {
        code: "version_record_corrupt",
        message: `Version ${candidate.id} of skill ${skill.id} records a digest that does not hash its own body.`
      });
    }
    if (stateDiffers(skillBodyStateOfVersion(candidate)!, effectiveHead)) {
      target = candidate;
      break;
    }
  }
  if (!target) {
    return refusePlan(input.skillId, {
      code: "no_prior_body",
      message:
        `Skill ${skill.id} has no earlier recorded state that differs from its newest version ` +
        `(read the newest ${SKILL_BODY_VERSION_HISTORY_WINDOW} versions).`,
      hint: "Archive or deprecate the skill instead — rollback restores a previous body, it does not unmint one."
    });
  }
  const targetState = skillBodyStateOfVersion(target)!;

  // Backstop: a restore that would leave the live row as it is is not an undo. Refusing costs
  // nothing; applying it would consume a one-shot approval and report `rolledBack: true` while the
  // write it was meant to undo stays.
  if (!skillBodyRestoreChangesSkill(targetState, skill)) {
    return refusePlan(input.skillId, {
      code: "nothing_to_undo",
      message: `Refusing to plan a rollback of skill ${skill.id}: version ${target.id} would restore exactly the current state.`
    });
  }

  const plan: SkillBodyRollbackPlan = {
    kind: "skill-body-rollback.v1",
    toolName: SKILL_BODY_ROLLBACK_TOOL,
    riskLevel: "write",
    requiresApproval: true,
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    skillId: skill.id,
    skillName: skill.name,
    from: { versionId: head.id, version: head.version, contentSha: headState.contentSha },
    to: { versionId: target.id, version: target.version, contentSha: targetState.contentSha },
    restoresDescription: targetState.description !== undefined,
    restoresTriggerReason: targetState.triggerReason !== undefined
  };
  return { planned: true, plan, planHash: skillBodyRollbackPlanHash(plan) };
}

/**
 * Plan a single-step rollback of one skill's body. Read-only: it writes nothing, mints no receipt,
 * and returns either a refusal or the plan an approval must be bound to (`planHash`).
 */
export async function planSkillBodyRollback(
  store: Pick<SkillBodyRollbackStore, "snapshot" | "listResourceVersionHistory">,
  input: PlanSkillBodyRollbackInput
): Promise<PlanSkillBodyRollbackResult> {
  const resolved = resolveRollbackSkill(store.snapshot(), input);
  if ("error" in resolved) return refusePlan(input.skillId, resolved.error);
  const history = await loadSkillBodyVersions(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    skillId: input.skillId
  });
  return planFromHistory(store.snapshot(), input, history);
}

/** Only the two identity fields `validateApprovalForTool` reads from a catalog entry. */
const ROLLBACK_TOOL_IDENTITY = { name: SKILL_BODY_ROLLBACK_TOOL, riskLevel: "write" } as ToolCatalogEntry;

function checkApproval(
  dataset: HubDataset,
  input: ApplySkillBodyRollbackInput,
  planHash: string,
  now: string
): { approval: ApprovalRequest } | { error: SkillBodyRollbackRefusal } {
  const validation = validateApprovalForTool({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    approvalId: input.approvedApprovalId,
    tool: ROLLBACK_TOOL_IDENTITY,
    inputHash: planHash,
    now: new Date(now)
  });
  if (!validation.valid || !validation.approval) {
    return { error: { code: "approval_invalid", message: validation.reason } };
  }
  const approval = validation.approval;
  // Stricter than the shared validator: an approval with NO input hash would authorize any
  // rollback of any skill, and a reusable one would authorize it twice. A rollback approval is
  // one-shot and bound to exactly one plan.
  if (approval.inputHash !== planHash) {
    return {
      error: {
        code: "approval_invalid",
        message: `Approval ${approval.id} is not bound to this rollback plan.`,
        hint: "Request an approval whose input hash is the plan hash planSkillBodyRollback returned."
      }
    };
  }
  if (approval.reusable) {
    return { error: { code: "approval_invalid", message: `Approval ${approval.id} is reusable; a rollback approval must be one-shot.` } };
  }
  if (approval.consumedReceiptId || approval.consumptionReservationId) {
    return { error: { code: "approval_invalid", message: `Approval ${approval.id} was already consumed.` } };
  }
  return { approval };
}

/**
 * Apply an APPROVED single-step skill body rollback.
 *
 * Order, mirroring `applyCheckpointRollbackOnStore`: re-derive the plan from the current ledger
 * and refuse if it moved; validate the approval against the plan hash; append a PLANNED attempt
 * receipt; consume the approval with it; write the restored skill revision and its `restore`
 * version (citing the attempt receipt); append the EXECUTED receipt last, so the WORM receipt chain
 * never records a rollback that did not land. A failed restore write releases the consumption.
 */
export async function applySkillBodyRollbackOnStore(
  store: SkillBodyRollbackStore,
  input: ApplySkillBodyRollbackInput
): Promise<ApplySkillBodyRollbackResult> {
  const skillId = input.plan.skillId;
  if (input.plan.workspaceId !== input.workspaceId || (input.plan.projectId ?? undefined) !== (input.projectId ?? undefined)) {
    return refuseApply(skillId, {
      code: "plan_stale",
      message: "The rollback plan was made for a different workspace or project scope."
    });
  }

  // The ONLY await. Everything after it — re-plan, approval check, writes — runs against one
  // snapshot with no yield in between.
  const preflight = resolveRollbackSkill(store.snapshot(), { ...input, skillId });
  if ("error" in preflight) return refuseApply(skillId, preflight.error);
  const history = await loadSkillBodyVersions(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    skillId
  });

  const dataset = store.snapshot();
  const replanned = planFromHistory(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    skillId
  }, history);
  if (!replanned.planned) return refuseApply(skillId, replanned.error);
  const planHash = skillBodyRollbackPlanHash(input.plan);
  if (replanned.planHash !== planHash) {
    return refuseApply(skillId, {
      code: "plan_stale",
      message:
        `The rollback plan for skill ${skillId} no longer matches its version ledger ` +
        `(newest is now version ${replanned.plan.from.version}).`,
      hint: "A write landed after the plan was made. Plan again and request a new approval."
    });
  }

  const now = input.now ?? new Date().toISOString();
  const checked = checkApproval(dataset, input, planHash, now);
  if ("error" in checked) return refuseApply(skillId, checked.error);

  const skill = dataset.skills.find((candidate) => candidate.id === skillId)!;
  const target = history.find((version) => version.id === input.plan.to.versionId)!;
  const targetState = skillBodyStateOfVersion(target)!;
  const currentRevision = hubRevisionOf(skill);
  if (currentRevision === undefined) {
    return refuseApply(skillId, { code: "version_record_corrupt", message: `Skill ${skillId} has an invalid numeric hub revision.` });
  }
  const revision = currentRevision + 1;

  const receiptInput = {
    skillId,
    fromVersionId: input.plan.from.versionId,
    toVersionId: input.plan.to.versionId,
    planHash,
    ...(input.reason ? { reason: input.reason } : {})
  };
  const receiptOutput = {
    skillId,
    restoredContentSha: input.plan.to.contentSha,
    discardedContentSha: input.plan.from.contentSha,
    approvalId: input.approvedApprovalId,
    revision
  };
  const attemptReceipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: SKILL_BODY_ROLLBACK_TOOL,
    riskLevel: "write",
    status: "planned",
    approvalId: input.approvedApprovalId,
    input: receiptInput,
    outputHash: sha256(receiptOutput),
    metadata: { approvalId: input.approvedApprovalId, planHash, attemptPurpose: "pre_restore_audit" }
  }));
  if (!store.consumeApproval(input.approvedApprovalId, attemptReceipt.id, now)) {
    return refuseApply(skillId, {
      code: "approval_invalid",
      message: `Approval ${input.approvedApprovalId} could not be consumed; nothing was restored.`
    });
  }

  let restored: SkillCandidate | undefined;
  let version: ResourceVersionRecord;
  try {
    const draftManifest = skill.draftManifest && typeof skill.draftManifest === "object" && !Array.isArray(skill.draftManifest)
      ? skill.draftManifest
      : {};
    restored = store.appendSkillCandidate({
      ...skill,
      draftContent: targetState.body,
      ...(targetState.description !== undefined ? { description: targetState.description } : {}),
      ...(targetState.triggerReason !== undefined ? { triggerReason: targetState.triggerReason } : {}),
      draftManifest: { ...draftManifest, version: revision },
      evidence: {
        ...skill.evidence,
        generatedBy: "hub skill rollback",
        contentSha: targetState.contentSha,
        rolledBackFrom: {
          fromVersionId: input.plan.from.versionId,
          toVersionId: input.plan.to.versionId,
          discardedContentSha: input.plan.from.contentSha,
          approvalId: input.approvedApprovalId,
          actorId: input.actorId,
          rolledBackAt: now,
          ...(input.reason ? { reason: input.reason } : {})
        }
      },
      updatedAt: now
    });
    version = appendSkillBodyVersion(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skill: restored,
      operation: "restore",
      writer: "rollback",
      changeSummary:
        `Rollback of skill "${restored.name}": restored version ${input.plan.to.version} over version ${input.plan.from.version}.`,
      sourceReceiptIds: [attemptReceipt.id],
      extras: {
        rolledBackFromVersionId: input.plan.from.versionId,
        restoredVersionId: input.plan.to.versionId,
        approvalId: input.approvedApprovalId
      }
    });
  } catch (error) {
    // All or nothing. The restored revision is written first; if its `restore` version then fails,
    // a row left restored would sit ahead of the ledger with no version and no executed receipt,
    // and every retry would refuse body_changed_since. So the row goes back to exactly what it was
    // and the approval is handed back: the same plan and approval can be retried.
    const compensationFailures: unknown[] = [];
    const incomplete: string[] = [];
    if (restored) {
      try {
        store.appendSkillCandidate(skill);
      } catch (revertFailure) {
        compensationFailures.push(revertFailure);
        incomplete.push("the restored revision was not reverted");
      }
    }
    try {
      if (!store.releaseApprovalConsumption(input.approvedApprovalId, attemptReceipt.id)) {
        incomplete.push(`approval ${input.approvedApprovalId} stayed consumed by attempt receipt ${attemptReceipt.id}`);
      }
    } catch (releaseFailure) {
      compensationFailures.push(releaseFailure);
      incomplete.push(`approval ${input.approvedApprovalId} was not released`);
    }
    if (incomplete.length > 0) {
      // The write failure and every compensation failure travel as `errors`, not as text.
      throw new AggregateError(
        [error, ...compensationFailures],
        `Skill body rollback of ${skillId} failed and its compensation was incomplete: ${incomplete.join("; ")}. ` +
        "Inspect the skill row and its version ledger before retrying."
      );
    }
    throw error;
  }

  const finalReceipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: SKILL_BODY_ROLLBACK_TOOL,
    riskLevel: "write",
    status: "executed",
    approvalId: input.approvedApprovalId,
    completedAt: now,
    input: receiptInput,
    outputHash: sha256(receiptOutput),
    metadata: {
      approvalId: input.approvedApprovalId,
      planHash,
      attemptReceiptId: attemptReceipt.id,
      restoreVersionId: version.id,
      revision,
      finalizationStage: "final"
    }
  });
  let receipt: ToolCallReceipt;
  try {
    receipt = store.appendReceipt(finalReceipt);
  } catch (finalReceiptError) {
    // The restore version is append-only and the row already matches it. Reverting only the
    // row would strand it behind its recorded head; releasing approval would authorize another
    // effect. An append may also have landed before throwing, so do not claim it is absent.
    const failures: unknown[] = [finalReceiptError];
    try {
      store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: SKILL_BODY_ROLLBACK_TOOL,
        riskLevel: "write",
        status: "failed",
        completedAt: now,
        input: receiptInput,
        outputHash: sha256(receiptOutput),
        metadata: {
          approvalId: input.approvedApprovalId,
          planHash,
          attemptReceiptId: attemptReceipt.id,
          attemptedFinalReceiptId: finalReceipt.id,
          restoreVersionId: version.id,
          revision,
          rollbackApplied: true,
          finalizationStage: "final_receipt_unconfirmed"
        }
      }));
    } catch (auditError) {
      failures.push(auditError);
    }
    // Keep backend failures as errors, never text in a receipt or the operator-facing message.
    throw new AggregateError(
      failures,
      `Skill body rollback of ${skillId} applied revision ${revision} and restore version ${version.id}, ` +
      `but final executed receipt ${finalReceipt.id} could not be confirmed. ` +
      `Approval ${input.approvedApprovalId} remains consumed by attempt receipt ${attemptReceipt.id}. ` +
      "Inspect the skill row, version ledger and receipts before reconciling; do not re-apply the plan."
    );
  }

  return { rolledBack: true, plan: input.plan, skill: restored!, version, revision, attemptReceipt, receipt };
}
