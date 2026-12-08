// Workspace tuning-override lifecycle (propose -> approval gate -> activate -> supersede)
// plus the durable persist, extracted from supabase-store.ts.
import { randomUUID } from "node:crypto";
import { type ApprovalPlan, approvalLifetimeState, createApprovalPlan } from "../../approvals.js";
import { createReceipt, sha256 } from "../../receipt.js";
import {
  type ActivateWorkspaceTuningOverrideInput,
  DEFAULT_TUNING_VERSION,
  type ListWorkspaceTuningOverridesInput,
  type ProposeWorkspaceTuningOverrideInput,
  type WorkspaceTuningOverrideRecord,
  activeWorkspaceTuningOverride,
  assertValidTuningOverrideValues,
  createWorkspaceTuningOverrideRecord,
  governanceKnobsForOverrideValues,
  nextWorkspaceTuningRevision
} from "../../tuning/index.js";
import type {
  AgentSurface,
  ResourceVersionRecord,
  ToolCallReceipt,
  UUID,
  Workspace
} from "../../types.js";
import { createResourceVersion } from "../../versioning.js";
import { persistApprovalConsumption } from "./approvals.js";
import { persistReceipt } from "./receipts.js";
import { persistResourceVersion } from "./versioning.js";
import type {
  SupabaseStoreContext,
  TuningActivationPersistenceAttempt
} from "../context.js";
import { buildWorkspaceTuningOverrideRow, mapWorkspaceTuningOverrideRow } from "../row-mappers.js";

function trackTuningActivationWrite(ctx: SupabaseStoreContext, sequence: number | undefined): number | undefined {
  if (sequence !== undefined) ctx.retainTrackedWriteOutcome(sequence);
  return sequence;
}

function tuningActivationWriteSucceeded(ctx: SupabaseStoreContext, sequence: number | undefined): boolean {
  return sequence !== undefined && ctx.trackedWriteOutcomes.get(sequence) === "succeeded";
}

function tuningActivationAttemptNeedsRecovery(
  ctx: SupabaseStoreContext,
  attempt: TuningActivationPersistenceAttempt | undefined
): boolean {
  if (!attempt) return false;
  const sequences = [
    attempt.receipt,
    attempt.consumption,
    attempt.version,
    attempt.override,
    ...attempt.superseded.values()
  ].filter((sequence): sequence is number => sequence !== undefined);
  return sequences.some((sequence) => {
    const outcome = ctx.trackedWriteOutcomes.get(sequence);
    return outcome === "failed" || outcome === "skipped";
  });
}

function clearTuningActivationAttemptOutcomes(
  ctx: SupabaseStoreContext,
  attempt: TuningActivationPersistenceAttempt
): void {
  for (const sequence of [
    attempt.receipt,
    attempt.consumption,
    attempt.version,
    attempt.override,
    ...attempt.superseded.values()
  ]) {
    if (sequence !== undefined) ctx.releaseTrackedWriteOutcome(sequence);
  }
}

function completeTuningActivationAttempt(
  ctx: SupabaseStoreContext,
  overrideId: UUID,
  attempt: TuningActivationPersistenceAttempt
): void {
  if (ctx.tuningActivationAttempts.get(overrideId) !== attempt) return;
  clearTuningActivationAttemptOutcomes(ctx, attempt);
  ctx.tuningActivationAttempts.delete(overrideId);
  ctx.tuningOverrideProposalWriteSequences.delete(overrideId);
}

async function maxLiveWorkspaceTuningRevision(
  ctx: SupabaseStoreContext,
  workspaceId: UUID
): Promise<number> {
  const rows = await ctx.selectRows("workspace_tuning_overrides", "revision", (builder) =>
    builder
      .eq("workspace_id", ctx.resolveAlias(workspaceId))
      .order("revision", { ascending: false })
      .limit(1)
  );
  const revision = rows[0]?.revision;
  if (revision === undefined) return 0;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`workspace_tuning_overrides returned an invalid revision for workspace ${workspaceId}.`);
  }
  return revision;
}

export async function proposeWorkspaceTuningOverride(ctx: SupabaseStoreContext, input: ProposeWorkspaceTuningOverrideInput): Promise<{
  override: WorkspaceTuningOverrideRecord;
  approval: ApprovalPlan["approval"];
  receipt: ToolCallReceipt;
}> {
  assertValidTuningOverrideValues(input.values);
  const hydratedMaxRevision =
    nextWorkspaceTuningRevision(ctx.dataset.workspaceTuningOverrides, input.workspaceId) - 1;
  const liveMaxRevision = await maxLiveWorkspaceTuningRevision(ctx, input.workspaceId);
  const revision = Math.max(liveMaxRevision, hydratedMaxRevision) + 1;
  const governanceKnobs = governanceKnobsForOverrideValues(input.values);
  const approvalReason = [
    input.reason?.trim() || `Activate workspace tuning override revision ${revision}.`,
    governanceKnobs.length > 0 ? "[GOVERNANCE_TUNING_OVERRIDE]" : undefined
  ].filter(Boolean).join(" ");
  const plan = createApprovalPlan({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface as AgentSurface | undefined,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: "hub_activate_tuning_override",
    riskLevel: "write",
    reason: approvalReason,
    input: {
      revision,
      values: input.values,
      reason: input.reason,
      governanceKnobs
    },
    metadata: {
      resourceKind: "workspace-tuning-override",
      revision,
      governanceTuningOverride: governanceKnobs.length > 0,
      governanceKnobs
    }
  });
  const approval = ctx.appendApproval(plan.approval);
  plan.receipt.approvalId = approval.id;
  const receipt = ctx.appendReceipt(plan.receipt);
  const override = createWorkspaceTuningOverrideRecord({
    ...input,
    revision,
    approvalId: approval.id,
    proposalReceiptId: receipt.id
  });
  ctx.dataset.workspaceTuningOverrides.push(override);
  const proposedOverride = structuredClone(override);
  const proposalWriteSequence = ctx.enqueue(() => persistWorkspaceTuningOverride(ctx, proposedOverride));
  ctx.tuningOverrideProposalWriteSequences.set(override.id, proposalWriteSequence);
  return { override, approval, receipt };
}

export async function activateWorkspaceTuningOverride(ctx: SupabaseStoreContext, input: ActivateWorkspaceTuningOverrideInput): Promise<{
  override: WorkspaceTuningOverrideRecord;
  receipt: ToolCallReceipt;
  version: ResourceVersionRecord;
  superseded: WorkspaceTuningOverrideRecord[];
}> {
  const override = ctx.dataset.workspaceTuningOverrides.find(
    (record) =>
      record.id === input.revisionId &&
      record.workspaceId === input.workspaceId &&
      (!input.projectId || !record.projectId || record.projectId === input.projectId)
  );
  if (!override) throw new Error(`Workspace tuning override ${input.revisionId} not found in scope.`);
  if (override.approvalId !== input.approvalId) {
    throw new Error(`Workspace tuning override ${override.id} requires approval ${override.approvalId ?? "none"}, got ${input.approvalId}.`);
  }
  const approval = ctx.dataset.approvals.find((item) => item.id === input.approvalId);
  if (!approval) throw new Error(`Approval ${input.approvalId} not found.`);
  if (approval.status !== "approved") throw new Error(`Approval ${input.approvalId} is ${approval.status}, not approved.`);
  // A previous activation can have durably landed its receipt + approval consumption, then
  // failed later while persisting the version/override pair. A fresh store consequently sees
  // the override still proposed but the one-time approval consumed. Permit that exact recovery
  // only when the consuming receipt is the activation receipt for THIS proposal. Reusing the
  // WORM receipt preserves the original approval/side-effect identity; a foreign consume (or a
  // missing/mismatched receipt) remains a hard double-consume rejection.
  const voidedReceiptIds = new Set(ctx.dataset.receipts
    .map((receipt) => receipt.metadata?.voids)
    .filter((id): id is string => typeof id === "string"));
  const consumptionIds = new Set(
    [approval.consumedReceiptId, approval.consumptionReservationId]
      .filter((id): id is string => Boolean(id))
  );
  const retryReceipt = approval.consumedAt
    ? ctx.dataset.receipts.find((candidate) =>
      consumptionIds.has(candidate.id)
      && candidate.approvalId === approval.id
      && candidate.toolName === "hub_activate_tuning_override"
      && candidate.status === "executed"
      && !voidedReceiptIds.has(candidate.id)
      && candidate.metadata?.proposalReceiptId === override.proposalReceiptId
    )
    : undefined;
  if (approval.consumedAt && !retryReceipt) {
    throw new Error(`Approval ${input.approvalId} has already been consumed.`);
  }
  const lifetime = retryReceipt ? undefined : approvalLifetimeState(approval, Date.now());
  if (lifetime?.expired) {
    throw new Error(`Approval ${input.approvalId} expired at ${lifetime.deadline ?? approval.expiresAt ?? "an invalid deadline"}; request a new tuning override approval.`);
  }
  if (approval.toolName !== "hub_activate_tuning_override") {
    throw new Error(`Approval ${input.approvalId} is for ${approval.toolName}, not hub_activate_tuning_override.`);
  }
  if (override.status !== "proposed" && override.status !== "active") {
    throw new Error(`Workspace tuning override ${override.id} is already ${override.status}.`);
  }
  assertValidTuningOverrideValues(override.values);

  const previousSuperseded = ctx.dataset.workspaceTuningOverrides.filter(
    (record) => record.status === "superseded" && record.supersededById === override.id
  );
  const previousAttempt = ctx.tuningActivationAttempts.get(override.id);
  const recoveringSameStore = tuningActivationAttemptNeedsRecovery(ctx, previousAttempt);
  const existingVersion = override.resourceVersionId
    ? ctx.dataset.resourceVersions.find((candidate) => candidate.id === override.resourceVersionId)
    : retryReceipt
      ? ctx.dataset.resourceVersions.find((candidate) =>
        candidate.resourceKind === "workspace-tuning-override"
        && candidate.resourceId === override.id
        && candidate.sourceReceiptIds.includes(retryReceipt.id)
      )
      : undefined;
  if (
    override.status === "active"
    && retryReceipt
    && override.activationReceiptId === retryReceipt.id
    && existingVersion
    && !recoveringSameStore
  ) {
    return {
      override,
      receipt: retryReceipt,
      version: existingVersion,
      superseded: previousSuperseded
    };
  }

  const now = new Date().toISOString();
  const newlySuperseded = ctx.dataset.workspaceTuningOverrides.filter(
    (record) => record.id !== override.id && record.workspaceId === input.workspaceId && record.status === "active"
  );
  const superseded = [...new Map(
    [...(recoveringSameStore ? previousSuperseded : []), ...newlySuperseded]
      .map((record) => [record.id, record])
  ).values()];
  const nextAttempt: TuningActivationPersistenceAttempt = { superseded: new Map() };

  let receipt: ToolCallReceipt;
  if (retryReceipt) {
    receipt = retryReceipt;
    if (
      previousAttempt?.receipt !== undefined
      && !tuningActivationWriteSucceeded(ctx, previousAttempt.receipt)
    ) {
      nextAttempt.receipt = trackTuningActivationWrite(ctx, ctx.enqueue(
        () => persistReceipt(ctx, receipt),
        { dependencyLabel: `workspace tuning override ${override.id} activation receipt retry` }
      ));
    }
  } else {
    // The clock can cross a deadline while preparing the activation. Recheck immediately
    // before minting success; consumption still rechecks after the receipt append.
    const admissionLifetime = approvalLifetimeState(approval, Date.now());
    if (admissionLifetime?.expired) {
      throw new Error(`Approval ${input.approvalId} expired at ${admissionLifetime.deadline ?? approval.expiresAt ?? "an invalid deadline"}; request a new tuning override approval.`);
    }
    // The hydrated receipt window is bounded, so a local count of prior voided attempts cannot
    // safely identify the next durable attempt. Mint the discriminator once for this logical
    // attempt and carry it on the receipt; recovery paths above reuse that exact receipt rather
    // than generating another discriminator while retrying its persistence.
    const activationAttemptId = randomUUID();
    const receiptQueueStart = ctx.queuedWriteSequence;
    receipt = ctx.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: override.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_activate_tuning_override",
      riskLevel: "write",
      status: "executed",
      approvalId: approval.id,
      idempotencyKey: `workspace-tuning-activation:${override.id}:attempt:${activationAttemptId}`,
      outputHash: sha256({ overrideId: override.id, revision: override.revision, status: "active" }),
      input: {
        revisionId: input.revisionId,
        approvalId: input.approvalId,
        values: override.values
      },
      metadata: {
        activationAttemptId,
        proposalReceiptId: override.proposalReceiptId,
        supersededIds: superseded.map((record) => record.id),
        governanceKnobs: override.governanceKnobs ?? []
      }
    }));
    nextAttempt.receipt = trackTuningActivationWrite(
      ctx,
      ctx.queuedWriteSequence > receiptQueueStart ? ctx.queuedWriteSequence : undefined
    );
  }

  if (
    previousAttempt?.consumption !== undefined
    && !tuningActivationWriteSucceeded(ctx, previousAttempt.consumption)
  ) {
    nextAttempt.consumption = trackTuningActivationWrite(ctx, ctx.enqueue(
      () => persistApprovalConsumption(ctx, approval, receipt.id, approval.consumedAt ?? now),
      {
        ...(nextAttempt.receipt !== undefined ? { dependsOn: [nextAttempt.receipt] } : {}),
        dependencyLabel: `workspace tuning override ${override.id} approval consumption retry`
      }
    ));
  } else if (approval.consumedReceiptId !== receipt.id) {
    const consumptionQueueStart = ctx.queuedWriteSequence;
    try {
      if (!ctx.consumeApproval(approval.id, receipt.id, now)) {
        throw new Error(`Approval ${input.approvalId} could not be consumed.`);
      }
    } catch (error) {
      ctx.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: override.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_activate_tuning_override",
        riskLevel: "write",
        status: "failed",
        approvalId: approval.id,
        input: { revisionId: input.revisionId, approvalId: input.approvalId, values: override.values },
        metadata: {
          ...receipt.metadata,
          voids: receipt.id,
          voidReason: "approval-consume-refused",
          finalizationStage: "approval_consume_refused"
        }
      }));
      throw error;
    }
    nextAttempt.consumption = trackTuningActivationWrite(
      ctx,
      ctx.queuedWriteSequence > consumptionQueueStart ? ctx.queuedWriteSequence : undefined
    );
  }
  for (const record of superseded) {
    record.status = "superseded";
    record.supersededAt = now;
    record.supersededById = override.id;
  }
  override.status = "active";
  override.activatedAt = now;
  override.activationReceiptId = receipt.id;
  const builtVersion = existingVersion ? undefined : createResourceVersion({
    dataset: ctx.dataset,
    workspaceId: input.workspaceId,
    projectId: override.projectId,
    actorId: input.actorId,
    resourceKind: "workspace-tuning-override",
    resourceId: override.id,
    resourceName: `Workspace tuning revision ${override.revision}`,
    operation: "update",
    snapshot: {
      id: override.id,
      revision: override.revision,
      values: override.values,
      status: override.status,
      tuningVersion: `${DEFAULT_TUNING_VERSION}+ws.${override.revision}`
    },
    changeSummary: `Activated workspace tuning override revision ${override.revision}.`,
    sourceReceiptIds: [override.proposalReceiptId, receipt.id].filter((id): id is string => Boolean(id))
  });
  // Keep the version enqueue sequence so every row that references it can declare the FK
  // prerequisite explicitly. appendResourceVersion's generic repository helper intentionally
  // hides queue details, so this activation-specific path mirrors its append-only new-row case
  // (createResourceVersion always minted a fresh UUID immediately above).
  if (builtVersion) ctx.dataset.resourceVersions.push(builtVersion.version);
  const storedVersion = existingVersion ?? builtVersion!.version;
  const activationPrerequisites = [
    ...(previousAttempt ? [] : [ctx.tuningOverrideProposalWriteSequences.get(override.id)]),
    nextAttempt.receipt,
    nextAttempt.consumption
  ]
    .filter((sequence): sequence is number => sequence !== undefined);
  const versionNeedsWrite = Boolean(
    builtVersion
    || (
      previousAttempt?.version !== undefined
      && !tuningActivationWriteSucceeded(ctx, previousAttempt.version)
    )
  );
  nextAttempt.version = versionNeedsWrite
    ? trackTuningActivationWrite(ctx, ctx.enqueue(
      () => persistResourceVersion(ctx, storedVersion),
      {
        dependsOn: activationPrerequisites,
        dependencyLabel: `workspace tuning override ${override.id} resource version`
      }
    ))
    : undefined;
  override.resourceVersionId = storedVersion.id;
  const overrideWritePrerequisites = nextAttempt.version === undefined
    ? activationPrerequisites
    : [nextAttempt.version];
  for (const record of superseded) {
    const priorSequence = previousAttempt?.superseded.get(record.id);
    if (priorSequence !== undefined && tuningActivationWriteSucceeded(ctx, priorSequence)) continue;
    const sequence = trackTuningActivationWrite(ctx, ctx.enqueue(
      () => persistWorkspaceTuningOverride(ctx, record),
      {
        dependsOn: overrideWritePrerequisites,
        dependencyLabel: `workspace tuning override ${record.id} supersede`
      }
    ));
    if (sequence !== undefined) nextAttempt.superseded.set(record.id, sequence);
  }
  const finalOverridePrerequisites = [
    ...overrideWritePrerequisites,
    ...nextAttempt.superseded.values()
  ];
  if (previousAttempt) clearTuningActivationAttemptOutcomes(ctx, previousAttempt);
  ctx.tuningActivationAttempts.set(override.id, nextAttempt);
  nextAttempt.override = trackTuningActivationWrite(ctx, ctx.enqueue(
    async () => {
      await persistWorkspaceTuningOverride(ctx, override);
      completeTuningActivationAttempt(ctx, override.id, nextAttempt);
    },
    {
      dependsOn: finalOverridePrerequisites,
      dependencyLabel: `workspace tuning override ${override.id} activation`
    }
  ));
  return { override, receipt, version: storedVersion, superseded };
}

export async function listWorkspaceTuningOverrides(ctx: SupabaseStoreContext, query: ListWorkspaceTuningOverridesInput): Promise<WorkspaceTuningOverrideRecord[]> {
  const limit = typeof query.limit === "number" && Number.isFinite(query.limit) ? Math.max(0, Math.floor(query.limit)) : 50;
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const projectId = query.projectId ? ctx.resolveAlias(query.projectId) : undefined;
  const rows = await ctx.selectRows("workspace_tuning_overrides", "*", (builder) => {
    let next = builder.eq("workspace_id", workspaceId);
    if (projectId) next = next.eq("project_id", projectId);
    if (query.status && query.status.length > 0) next = next.in("status", query.status);
    return next.order("revision", { ascending: false }).order("proposed_at", { ascending: false }).limit(limit);
  });
  return rows.map(mapWorkspaceTuningOverrideRow);
}

export async function getActiveWorkspaceTuningOverride(ctx: SupabaseStoreContext, workspaceId: UUID): Promise<WorkspaceTuningOverrideRecord | undefined> {
  const rows = await ctx.selectRows("workspace_tuning_overrides", "*", (builder) =>
    builder
      .eq("workspace_id", ctx.resolveAlias(workspaceId))
      .eq("status", "active")
      .order("revision", { ascending: false })
      .limit(1)
  );
  return rows[0] ? mapWorkspaceTuningOverrideRow(rows[0]) : activeWorkspaceTuningOverride(ctx.dataset.workspaceTuningOverrides, workspaceId);
}

export async function persistWorkspaceTuningOverride(ctx: SupabaseStoreContext, record: WorkspaceTuningOverrideRecord) {
  const refs = await ctx.resolveActorRefs({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.proposedBy
  });
  await ctx.upsert("workspace_tuning_overrides", buildWorkspaceTuningOverrideRow(record, (value) => {
    if (value === record.workspaceId) return refs.workspaceId;
    if (record.projectId && value === record.projectId) return refs.projectId ?? value;
    if (value === record.proposedBy) return refs.actorId;
    return ctx.resolveAlias(value);
  }));
}
