import { redactThrownText } from "../diagnostics-redaction.js";
import type { HubStore } from "../store.js";
import type { RiskLevel, ToolCallReceipt, ToolInvocationEnrichment, UUID, VersionedResourceKind } from "../types.js";
import type { ToolInvocationInput } from "./types.js";

export function checkpointPayload(enrichment: ToolInvocationEnrichment): { name?: string; resourceKinds?: VersionedResourceKind[] } | undefined {
  const data = enrichment.components.checkpoint.data;
  return typeof data === "object" && data !== null ? data as { name?: string; resourceKinds?: VersionedResourceKind[] } : undefined;
}

/** Cap for the redacted failure detail kept on the checkpoint omission. */
const CHECKPOINT_FAILURE_TEXT_MAX_LENGTH = 400;

export function requiresDestructiveCheckpoint(input: ToolInvocationInput, riskLevel: RiskLevel): boolean {
  const explicitDestructiveChain = typeof input.enrichment === "object" && input.enrichment.destructiveChain === true;
  return riskLevel === "destructive" || explicitDestructiveChain;
}

/**
 * The sentences `blockCheckpoint` gives the caller, one per omission code. They are fixed copy:
 * nothing a store, a provider or an enrichment facet said is ever part of them.
 */
export const CHECKPOINT_BLOCK_CALLER_MESSAGES = {
  provider_error: "the required checkpoint could not be created.",
  not_applicable: "a checkpoint was required but none was available."
} as const;

const CHECKPOINT_MISSING_NAME_MESSAGE = "checkpoint payload did not include a checkpoint name";
const CHECKPOINT_FACET_STATUSES = new Set(["cached", "skipped", "omitted", "blocked"]);

/** Fixed copy naming the facet status (a closed set); the facet's own reason is never included. */
function facetNotReadyMessage(status: unknown): string {
  return typeof status === "string" && CHECKPOINT_FACET_STATUSES.has(status)
    ? `checkpoint facet was ${status}.`
    : "checkpoint facet was not ready.";
}

/**
 * Record a fail-closed checkpoint block. `detail` may be text a store or provider threw: it is
 * redacted (secret spans, absolute paths, length) and kept only as the message of the checkpoint
 * omission, for whoever audits the block. `callerMessage` must be hub-authored fixed copy; it is
 * what the router returns and what the facet reason says.
 */
function recordCheckpointBlock(
  enrichment: ToolInvocationEnrichment,
  detail: string,
  code: "provider_error" | "not_applicable",
  callerMessage: string
): string {
  enrichment.status = "blocked";
  enrichment.components.checkpoint.status = "blocked";
  enrichment.components.checkpoint.reason = `Destructive checkpoint failed: ${callerMessage}`;
  enrichment.omissions.push({
    facet: "checkpoint",
    code,
    message: redactThrownText(detail, CHECKPOINT_FAILURE_TEXT_MAX_LENGTH),
    failOpen: false
  });
  return callerMessage;
}

/**
 * Fail-closed checkpoint block for a message of unknown origin. `rawMessage` is treated as thrown
 * text: it reaches only the (redacted) omission, and the value returned to the router, like the
 * facet reason, is the fixed sentence for `code`.
 */
export function blockCheckpoint(enrichment: ToolInvocationEnrichment, rawMessage: string, code: "provider_error" | "not_applicable" = "not_applicable"): string {
  const callerMessage = CHECKPOINT_BLOCK_CALLER_MESSAGES[code] ?? CHECKPOINT_BLOCK_CALLER_MESSAGES.not_applicable;
  return recordCheckpointBlock(enrichment, rawMessage, code, callerMessage);
}

export function persistAutoCheckpoint(input: ToolInvocationInput, enrichment: ToolInvocationEnrichment, required: boolean): string | undefined {
  if (!required) return undefined;
  if (enrichment.components.checkpoint.status !== "ready") {
    // The facet's reason may already carry provider text, so only its status reaches the caller.
    return recordCheckpointBlock(
      enrichment,
      `checkpoint facet was ${enrichment.components.checkpoint.status}: ${enrichment.components.checkpoint.reason}`,
      "not_applicable",
      facetNotReadyMessage(enrichment.components.checkpoint.status)
    );
  }
  const payload = checkpointPayload(enrichment);
  if (!payload?.name) {
    return recordCheckpointBlock(enrichment, CHECKPOINT_MISSING_NAME_MESSAGE, "not_applicable", CHECKPOINT_MISSING_NAME_MESSAGE);
  }
  const checkpointStore = input.store as HubStore & {
    createFeatureCheckpoint?: (checkpointInput: {
      dataset: ReturnType<HubStore["snapshot"]>;
      workspaceId: UUID;
      projectId?: UUID;
      actorId: UUID;
      name: string;
      resourceKinds?: VersionedResourceKind[];
      sourceReceiptIds?: UUID[];
    }) => { checkpoint: { id: UUID }; receipt: ToolCallReceipt };
  };
  try {
    if (!checkpointStore.createFeatureCheckpoint) throw new Error("Store does not support checkpoint creation.");
    const result = checkpointStore.createFeatureCheckpoint({
      dataset: input.store.snapshot(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      name: payload.name,
      resourceKinds: payload.resourceKinds,
      sourceReceiptIds: []
    });
    enrichment.components.checkpoint.data = {
      ...payload,
      checkpointId: result.checkpoint.id,
      checkpointReceiptId: result.receipt.id
    };
    return undefined;
  } catch (error) {
    return blockCheckpoint(enrichment, redactThrownText(error), "provider_error");
  }
}
