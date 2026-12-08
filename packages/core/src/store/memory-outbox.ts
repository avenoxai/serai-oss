import { resolveActorAccess } from "../access.js";
import { resolveToolAccessForActor } from "../context.js";
import { validateMemoryProposalForPersistence } from "../memory.js";
import { activeYoloForInvocation } from "../modes.js";
import { sha256 } from "../receipt.js";
import { inspectToolInvocation, inspectionPolicyContext } from "../tool-inspectors.js";
import { evaluateGovernedToolPolicy } from "../tool-router/governed-policy.js";
import { validateCatalogToolInput } from "../tool-router/input-validation.js";
import { invokeToolThroughHub } from "../tool-router/orchestrator.js";
import type { AgentSurface, HubDataset, ReconcileMemoryProposal, UUID } from "../types.js";
import type { HubStore } from "./contract.js";
import { GOVERNED_INVOCATION_PHASE_ONE_SECTIONS } from "./hydration.js";
import { transientErrorMessage } from "./transient-retry.js";

// Mirror-first memory ADD (default-off SERAI_CLI_MIRROR_FIRST_WRITES). The mirror outbox
// accepts ONLY an append-only ADD that the governed invoke would execute without an approval;
// everything else keeps today's live governed path. Replay re-runs the same governed invoke on
// the durable store under the caller's idempotency key, so it is at-least-once on the wire and
// exactly-once in effect. This module is loaded lazily by mirror.ts, so hook cold starts never
// pay for the orchestrator graph.

export const MEMORY_ADD_OUTBOX_TOOL_NAME = "hub.record_memory";

export interface QueuedMemoryAdd {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  /** Never admitted: a run-scoped ADD is metered by the live session budget. */
  runId?: UUID;
  /** Never admitted: an approval-bearing ADD consumes its approval on the live invoke. */
  approvalId?: UUID;
  idempotencyKey: string;
  proposal: ReconcileMemoryProposal;
}

export type MemoryAddOutboxAdmission =
  | { admitted: true }
  | { admitted: false; reason: string };

export type MemoryAddQueueResult =
  | { queued: true; durability: "pending-sync"; idempotencyKey: string }
  | { queued: false; reason: string };

export type MemoryAddReplayOutcome =
  | { outcome: "applied" }
  /** The governed invoke ran and returned `failed`; the caller classifies the reason. */
  | { outcome: "failed"; reason: string }
  | { outcome: "retryable"; reason: string }
  | { outcome: "permanent"; reason: string };

function refuse(reason: string): MemoryAddOutboxAdmission {
  return { admitted: false, reason };
}

/**
 * Would the governed invoke execute this memory ADD without an approval? It runs the same
 * access, input-schema, inspection and policy evaluation the orchestrator runs before its
 * approval gate (`evaluateGovernedToolPolicy` is the orchestrator's own evaluator), against
 * whatever projection the caller holds. Enqueue asks it against the local mirror; replay asks
 * it again against the hydrated durable store, so a policy change between the two never opens
 * an approval at replay time.
 */
export function evaluateMemoryAddOutboxAdmission(
  dataset: HubDataset,
  input: QueuedMemoryAdd
): MemoryAddOutboxAdmission {
  if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim()) {
    return refuse("an idempotency key is required to replay the ADD exactly once");
  }
  if (input.approvalId) return refuse("an approval-bearing ADD consumes its approval on the live governed invoke");
  if (input.runId) return refuse("a run-scoped ADD is metered by the live session budget");
  let proposal: ReconcileMemoryProposal;
  try {
    proposal = validateMemoryProposalForPersistence(input.proposal);
  } catch (error) {
    return refuse(`the memory proposal is invalid: ${transientErrorMessage(error)}`);
  }
  if (proposal.operation !== "ADD") {
    return refuse(`${proposal.operation} is revision-checked on the live store; only an append-only ADD may be queued`);
  }
  if (proposal.priors.length > 0) {
    return refuse("an ADD with --memoryPriors is revision-checked on the live store");
  }
  const scope = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface
  };
  const access = resolveToolAccessForActor(dataset, { ...scope, toolName: MEMORY_ADD_OUTBOX_TOOL_NAME });
  const tool = access.tool;
  if (access.decision !== "allowed" || !tool) return refuse(access.reason);
  try {
    validateCatalogToolInput(tool.name, tool.inputSchema, input.proposal);
  } catch (error) {
    return refuse(transientErrorMessage(error));
  }
  const inspection = inspectToolInvocation({
    dataset,
    ...scope,
    sessionId: input.sessionId,
    toolName: MEMORY_ADD_OUTBOX_TOOL_NAME,
    tool,
    toolInput: input.proposal,
    inputHash: sha256(input.proposal)
  });
  const { policy } = evaluateGovernedToolPolicy({
    dataset,
    ...scope,
    actorRole: resolveActorAccess(dataset, input.workspaceId, input.actorId).role,
    sessionId: input.sessionId,
    tool,
    context: inspectionPolicyContext(inspection),
    activeYolo: activeYoloForInvocation(dataset, { ...scope, sessionId: input.sessionId })
  });
  if (policy.decision !== "allow") {
    return refuse(`policy decision is ${policy.decision}: ${policy.reason}`);
  }
  return { admitted: true };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function queuedMemoryAddFromRecordArgs(value: unknown): QueuedMemoryAdd | undefined {
  if (!isRecordValue(value)) return undefined;
  const { workspaceId, actorId, surface, idempotencyKey, proposal } = value;
  if (
    typeof workspaceId !== "string" || !workspaceId ||
    typeof actorId !== "string" || !actorId ||
    typeof surface !== "string" || !surface ||
    typeof idempotencyKey !== "string" ||
    !isRecordValue(proposal)
  ) {
    return undefined;
  }
  return value as unknown as QueuedMemoryAdd;
}

type RefreshableStore = HubStore & {
  refresh?: (
    scope: { workspaceId: string; projectId?: string },
    options: { sections: string[]; requiredSections: string[] }
  ) => Promise<unknown>;
};

/**
 * Replay one queued ADD against the durable store. The caller (drainOutbox) owns isolation:
 * it settles every earlier write before calling this, and flushes/acks afterwards. Thrown
 * errors (refresh, invoke) are left for the caller's retryable/permanent classification.
 */
export async function replayQueuedMemoryAdd(target: HubStore, value: unknown): Promise<MemoryAddReplayOutcome> {
  const input = queuedMemoryAddFromRecordArgs(value);
  if (!input) return { outcome: "permanent", reason: "Queued memory ADD record is malformed." };
  // The daemon drains through ONE store shared across bindings, before its per-binding pull,
  // so the target may be cold or bound to another scope. Hydrate the governed phase-one facets
  // for this record's scope first; phase two is the invoke's own hydration.
  const refreshable = target as RefreshableStore;
  if (typeof refreshable.refresh === "function") {
    await refreshable.refresh(
      { workspaceId: input.workspaceId, ...(input.projectId ? { projectId: input.projectId } : {}) },
      {
        sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS],
        requiredSections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS]
      }
    );
  }
  const dataset = target.snapshot();
  if (!dataset.workspaces.some((workspace) => workspace.id === input.workspaceId)) {
    return { outcome: "retryable", reason: "Memory replay target has not hydrated the queued workspace." };
  }
  // Never open an approval at replay time: an ADD the durable policy no longer admits without
  // approval is refused here, before the governed invoke could create an approval request.
  const admission = evaluateMemoryAddOutboxAdmission(dataset, input);
  if (!admission.admitted) {
    return { outcome: "permanent", reason: `Memory ADD is no longer admitted without approval: ${admission.reason}` };
  }
  const result = await invokeToolThroughHub({
    store: target,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    idempotencyKey: input.idempotencyKey,
    toolName: MEMORY_ADD_OUTBOX_TOOL_NAME,
    toolInput: input.proposal as unknown as Record<string, unknown>
  });
  if (result.decision === "executed") return { outcome: "applied" };
  const reason = result.reason ?? `governed memory replay returned ${result.decision}`;
  if (result.decision === "failed") {
    // The atomic reconciliation may have committed before its response was lost. The durable
    // saga keeps the idempotency key, so a retry either replays the committed result or fails
    // on the scoped key; it can never write the memory twice.
    const output = result.output as { code?: unknown } | undefined;
    if (output?.code === "memory_reconciliation_outcome_uncertain") return { outcome: "retryable", reason };
    return { outcome: "failed", reason };
  }
  return { outcome: "permanent", reason };
}
