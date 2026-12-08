import { resolveWorkspaceTuningFromRecords } from "./tuning/resolve.js";
import { gateApprovalPendingTtlMinutes } from "./approvals.js";
import { hasGovernancePrivilege, resolveActorAccess } from "./access.js";
import { sha256 } from "./receipt.js";
import { createResourceVersion } from "./versioning.js";
import type { InMemoryHubStore } from "./store.js";
import type { GraphMutationInput, GraphMutationResult, GraphMutationType, ResourceVersionRecord, ToolCallReceipt, UUID, VersionedResourceKind } from "./types.js";
import { GraphMutationAccessError, GraphMutationConflictError } from "./graph-mutations/errors.js";
import { param, safeParams, type DispatchOutcome, type GraphMutationHandler } from "./graph-mutations/shared.js";
import {
  handleRegisterMcpConnection,
  handleEnableConnector,
  handleInstallExtension,
  handleBindExtensionTool,
  handleActivateSessionExtension
} from "./graph-mutations/handlers-connectors.js";
import {
  handleAdvanceSetupStep,
  handleBindAgentToSeat,
  handleRevokeAgentRegistration,
  handleGrantResourceShare,
  handlePromoteResource,
  handleDecideApproval,
  handleUpsertPolicyRule,
  handleSaveLayout
} from "./graph-mutations/handlers-governance.js";
import {
  handleCreateGoal,
  handleUpdateGoal,
  handleLinkResourceToGoal,
  handleUnlinkResourceFromGoal
} from "./graph-mutations/handlers-goals.js";
import {
  handleAddSkill,
  handleRegisterContextSource,
  handleEnqueueTask,
  handleStartRun
} from "./graph-mutations/handlers-intake.js";

// ---------------------------------------------------------------------------
// Unified governed mutation envelope (Logic Graph PRD, Batch 10 — LG3/LG4).
//
// applyGraphMutation is the ONE core path every governed canvas/MCP/CLI mutation
// routes through. It guarantees the three-artifact envelope, all linked by a single
// receipt + idempotency key:
//   1. exactly one hash-chained receipt (minted by the dispatched mutator)
//   2. exactly one resource_version (attached to that receipt, NOT a second receipt)
//   3. exactly one redacted war-room event (carrying that receiptId + idempotency key)
//
// Idempotency: replaying with the same key is a no-op that returns the prior artifacts.
// Optimistic concurrency: a stale parentVersionId is rejected before any write (LG6).
// A denied (blocked) mutation records the receipt only — governed state did not change,
// so no version/event is produced.
// ---------------------------------------------------------------------------

export {
  GraphMutationConflictError,
  GraphMutationValidationError,
  GraphMutationAccessError
} from "./graph-mutations/errors.js";

// Governance-sensitive mutators that must be gated on a privileged role before any
// core write path. The self-service mutators (enable_connector/add_skill/...) carry
// their own guard, and promote/share are policy-evaluated.
export const GOVERNANCE_SENSITIVE_MUTATIONS: ReadonlySet<string> = new Set([
  "create_goal",
  "decide_approval",
  "link_resource_to_goal",
  "unlink_resource_from_goal",
  "update_goal",
  "upsert_policy_rule"
]);

function assertGovernanceMutationAccess(store: InMemoryHubStore, input: GraphMutationInput): ReturnType<typeof resolveActorAccess> {
  const access = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
  if (!hasGovernancePrivilege(access.role)) {
    throw new GraphMutationAccessError(input.mutationType, access.role);
  }
  return access;
}

// Current head version id for a (kind,id) lineage, used for optimistic concurrency.
function headVersionId(
  store: InMemoryHubStore,
  resourceKind: VersionedResourceKind,
  resourceId: UUID | undefined
): UUID | undefined {
  if (!resourceId) return undefined;
  const versions = store
    .snapshot()
    .resourceVersions.filter((version) => version.resourceKind === resourceKind && version.resourceId === resourceId);
  if (versions.length === 0) return undefined;
  return versions.reduce((head, version) => (version.version > head.version ? version : head)).id;
}

const graphMutationHandlers: { [K in GraphMutationType]: GraphMutationHandler } = {
  register_mcp_connection: handleRegisterMcpConnection,
  enable_connector: handleEnableConnector,
  install_extension: handleInstallExtension,
  bind_extension_tool: handleBindExtensionTool,
  activate_session_extension: handleActivateSessionExtension,
  advance_setup_step: handleAdvanceSetupStep,
  add_skill: handleAddSkill,
  register_context_source: handleRegisterContextSource,
  bind_agent_to_seat: handleBindAgentToSeat,
  revoke_agent_registration: handleRevokeAgentRegistration,
  request_approval(store, input, scope) {
    const { workspaceId, projectId, actorId } = input;
    // The caller's own TTL wins when it supplied one — that is a human bounding their own
    // request — up to the 30-day ceiling `createApprovalPlan` clamps every approval to. Only
    // when none was supplied does the default pending lifetime apply, so a graph-requested
    // approval can no longer outlive every sweep.
    //
    // This handler does NOT add a gate marker, but `params` is passthrough, so a caller CAN write
    // `metadata.lifetime` itself. That buys nothing: the applicable deadline is the EARLIER of
    // the grant window and `expiresAt`, so a caller-supplied marker can only ever shorten the
    // approval, never carry it past the deadline the requester was shown.
    const params = safeParams(input);
    const callerTtlMinutes = params.ttlMinutes;
    // A zero, negative, non-finite or non-numeric TTL is not a caller choosing "no deadline":
    // `createApprovalPlan` would leave `expiresAt` undefined (immortal) or build an Invalid
    // Date and throw. Fall back to the default so the row always has a deadline.
    const ttlMinutes =
      typeof callerTtlMinutes === "number" && Number.isFinite(callerTtlMinutes) && callerTtlMinutes > 0
        ? callerTtlMinutes
        : gateApprovalPendingTtlMinutes(resolveWorkspaceTuningFromRecords(scope.dataset.workspaceTuningOverrides, workspaceId));
    const result = store.requestApproval({
      workspaceId,
      projectId,
      actorId,
      ...params,
      ttlMinutes
    } as Parameters<InMemoryHubStore["requestApproval"]>[0]);
    return {
      receipt: result.receipt,
      applied: true,
      resourceKind: "workflow-state",
      resourceId: result.approval.id,
      resourceName: result.approval.toolName,
      snapshot: { toolName: result.approval.toolName, riskLevel: result.approval.riskLevel, status: result.approval.status },
      eventType: "approval_requested",
      eventTitle: `Approval requested for ${result.approval.toolName}`
    };
  },
  grant_resource_share: handleGrantResourceShare,
  promote_resource: handlePromoteResource,
  create_goal: handleCreateGoal,
  update_goal: handleUpdateGoal,
  link_resource_to_goal: handleLinkResourceToGoal,
  unlink_resource_from_goal: handleUnlinkResourceFromGoal,
  decide_approval: handleDecideApproval,
  upsert_policy_rule: handleUpsertPolicyRule,
  save_layout: handleSaveLayout,
  enqueue_task: handleEnqueueTask,
  start_run: handleStartRun
};

function dispatch(store: InMemoryHubStore, input: GraphMutationInput): DispatchOutcome {
  const { workspaceId, projectId, actorId } = input;
  const scope = { dataset: store.snapshot(), workspaceId, projectId, actorId };
  // Preserve the runtime error for unsupported inputs, including inherited object keys.
  if (typeof input.mutationType !== "string" || !Object.hasOwn(graphMutationHandlers, input.mutationType)) {
    throw new Error(`Unsupported graph mutation type: ${String(input.mutationType)}`);
  }
  return graphMutationHandlers[input.mutationType](store, input, scope);
}

export function applyGraphMutation(store: InMemoryHubStore, input: GraphMutationInput): GraphMutationResult {
  // Local persistent stores can outlive peer writes. Refresh before the envelope reads
  // scope, governance, or tuning; requestApproval's later mutation refresh is too late
  // for a pending TTL already resolved from this snapshot. This is a read boundary,
  // not a transaction spanning the entire graph mutation.
  if ("syncFromDisk" in store && typeof store.syncFromDisk === "function") store.syncFromDisk();
  const now = input.now ?? new Date().toISOString();
  const idempotencyKey =
    input.idempotencyKey ??
    sha256({ mutationType: input.mutationType, target: input.target, params: input.params, actorId: input.actorId });

  if (GOVERNANCE_SENSITIVE_MUTATIONS.has(input.mutationType)) {
    assertGovernanceMutationAccess(store, input);
  }

  // Idempotency: a war-room event already keyed for this (workspace, project, key) means
  // the mutation ran before — return the prior artifacts and write nothing new.
  const priorEvent = store
    .snapshot()
    .warRoomEvents.find(
      (event) =>
        event.workspaceId === input.workspaceId &&
        event.projectId === input.projectId &&
        event.idempotencyKey === idempotencyKey
    );
  if (priorEvent) {
    const receipt = store.snapshot().receipts.find((item) => item.id === priorEvent.receiptId);
    const version = priorEvent.receiptId
      ? store.snapshot().resourceVersions.find((item) => item.sourceReceiptIds.includes(priorEvent.receiptId!))
      : undefined;
    return {
      mutationType: input.mutationType,
      idempotent: true,
      applied: true,
      receipt: receipt ?? ({ id: priorEvent.receiptId } as ToolCallReceipt),
      version,
      warRoomEvent: priorEvent,
      resourceKind: version?.resourceKind,
      resourceId: version?.resourceId
    };
  }

  // Optimistic concurrency: reject a stale parentVersionId before mutating (LG6).
  if (input.parentVersionId && input.target?.kind && input.target?.id) {
    const head = headVersionId(store, input.target.kind, input.target.id);
    if (head !== input.parentVersionId) {
      throw new GraphMutationConflictError(input.target.id, input.parentVersionId, head);
    }
  }

  const outcome = dispatch(store, input);

  // A denied mutation records only the receipt — governed state did not change.
  if (!outcome.applied) {
    return {
      mutationType: input.mutationType,
      idempotent: false,
      applied: false,
      decisionReason: outcome.decisionReason,
      receipt: outcome.receipt,
      resourceKind: outcome.resourceKind,
      resourceId: outcome.resourceId
    };
  }

  // Attach exactly one resource_version to the dispatched mutator's single receipt. The
  // core builder mints its own receipt which we deliberately discard (appendResourceVersion
  // does NOT create a receipt), so the envelope keeps exactly one receipt.
  const built = createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: outcome.resourceKind,
    resourceId: outcome.resourceId,
    resourceName: outcome.resourceName,
    snapshot: outcome.snapshot,
    changeSummary: outcome.changeSummary ?? `${input.mutationType} via graph mutation`,
    sourceReceiptIds: [outcome.receipt.id]
  });
  const version: ResourceVersionRecord = store.appendResourceVersion(built.version);

  const surface = (param<string>(input, "surface") as Parameters<InMemoryHubStore["emitWarRoomEvent"]>[0]["surface"]) ?? "web";
  const { event } = store.emitWarRoomEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface,
    eventType: outcome.eventType,
    title: outcome.eventTitle,
    safePayload: {
      mutationType: input.mutationType,
      resourceKind: outcome.resourceKind,
      versionId: version.id,
      ...(outcome.eventSafePayload ?? {})
    },
    receiptId: outcome.receipt.id,
    idempotencyKey,
    now
  });

  return {
    mutationType: input.mutationType,
    idempotent: false,
    applied: true,
    receipt: outcome.receipt,
    version,
    warRoomEvent: event,
    resourceKind: outcome.resourceKind,
    resourceId: outcome.resourceId
  };
}
