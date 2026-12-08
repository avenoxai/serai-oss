import { randomUUID } from "node:crypto";
import { planToolRoute } from "../context.js";
import { enrichmentMetadata } from "../enrichment.js";
import { currentMcpConnectionAdapter } from "../extensions/mcp-connections.js";
import { resolveMcpPassthroughToolOnStore } from "../extensions/mcp-tool-sync.js";
import { currentLatencyTracer } from "../latency/index.js";
import { isMcpStdioHostAllowlistError } from "../mcp-config.js";
import type { activeYoloForInvocation } from "../modes.js";
import type { evaluateToolPolicy } from "../policy-cedar.js";
import { sha256 } from "../receipt.js";
import { inspectionMetadata } from "../tool-inspectors.js";
import type { HubDataset, ToolCallReceipt, ToolCatalogEntry, ToolInvocationEnrichment, ToolRoutePlan } from "../types.js";
import { handleApprovalGate } from "./approval-flow.js";
import { releaseApprovalReservation, reserveApprovalConsumption } from "./approval-reservation.js";
import type { GovernedToolPolicyEvaluation } from "./governed-policy.js";
import { validateInvocationInput } from "./invocation-input-validation.js";
import { resolveMcpProviderToolAcrossConnections, withMcpConnectionListHint } from "./mcp-passthrough-resolution.js";
import { blockedInvocationResult, receiptForInvocation, targetToolReceiptMetadata } from "./recovery.js";
import { checkSessionBudget } from "./session-budget.js";
import type { EnrichedToolInvocationResult, ToolInvocationInput } from "./types.js";

/**
 * The deferred MCP passthrough phase of the governed router (A-TROUTER-3, moved verbatim out of
 * invokeToolThroughHubCore). An unverified passthrough reaches this point with only a PROVISIONAL
 * identity (possibly a synthetic `mcp.*` tool) and a provisional policy verdict. This phase:
 *
 * 1. discovers the authoritative connection/tool identity (blocked `schema_discovery_failed` exit
 *    on failure, never claiming the caller's approval);
 * 2. re-runs policy against the resolved identity and records the F2 two-verdict evidence;
 * 3. re-checks the session budget when the call only now consumes an approval (P4.R3);
 * 4. runs the resolved-identity approval gate under the F3 qualified idempotency key, or claims
 *    the caller's provisional approval exactly once (F1) when the resolved identity needs none;
 * 5. validates the input against the discovered schema.
 *
 * It mutates `input.toolName` / `input.passthrough.*` in place exactly as the inline code did, and
 * hands every binding it reassigns back to the caller, which writes them into its own `let`s. The
 * caller only enters this phase when the call started as an unverified passthrough, so no other
 * invocation pays for it. This module must not import orchestrator.ts.
 */
export interface DeferredPassthroughContext {
  input: ToolInvocationInput;
  dataset: HubDataset;
  inputHash: string;
  invocationId: string;
  inspection: EnrichedToolInvocationResult["inspection"];
  enrichment: ToolInvocationEnrichment;
  attemptReceipt: ToolCallReceipt;
  activeYolo: ReturnType<typeof activeYoloForInvocation>;
  provisionalBudgetCountedApproval: boolean;
  provisionalPolicyDecision: ReturnType<typeof evaluateToolPolicy>["decision"];
  provisionalTargetToolName: string;
  evaluatePolicyForToolIdentity: (policyTool: ToolCatalogEntry) => GovernedToolPolicyEvaluation;
}

/** The invocation bindings this phase may reassign; returned in full on `continue`. */
export interface DeferredPassthroughState {
  tool: ToolCatalogEntry;
  plan: ToolRoutePlan;
  policy: ReturnType<typeof evaluateToolPolicy>;
  yoloRecommendedPolicyDecision: "block" | "needs_approval" | undefined;
  authoredRuleIds: string[];
  identityPolicyEvidence: Record<string, unknown>;
  gated: boolean;
  approvalAdmittedThisInvocation: boolean;
  approvalReservationReceiptId: string | undefined;
}

export type DeferredPassthroughOutcome =
  | { kind: "exit"; result: EnrichedToolInvocationResult }
  | ({ kind: "continue" } & DeferredPassthroughState);

function exit(result: EnrichedToolInvocationResult): DeferredPassthroughOutcome {
  return { kind: "exit", result };
}

export async function resolveDeferredPassthroughIdentity(
  ctx: DeferredPassthroughContext,
  state: DeferredPassthroughState
): Promise<DeferredPassthroughOutcome> {
  const {
    input,
    dataset,
    inputHash,
    invocationId,
    inspection,
    enrichment,
    attemptReceipt,
    activeYolo,
    provisionalBudgetCountedApproval,
    provisionalPolicyDecision,
    provisionalTargetToolName,
    evaluatePolicyForToolIdentity
  } = ctx;
  let {
    tool,
    plan,
    policy,
    yoloRecommendedPolicyDecision,
    authoredRuleIds,
    identityPolicyEvidence,
    gated,
    approvalAdmittedThisInvocation,
    approvalReservationReceiptId
  } = state;
  // Same contract as the caller's closures: read the CURRENT local binding at call time, and keep
  // the predicate synchronous so an exit holding no reservation takes no extra await.
  const holdsApprovalReservation = () => Boolean(approvalReservationReceiptId && input.approvalId);
  const releaseHeldApprovalReservation = () => approvalReservationReceiptId && input.approvalId
    ? releaseApprovalReservation(input.store, input.approvalId, approvalReservationReceiptId)
    : undefined;

  if (input.passthrough && !input.passthrough.schemaVerified) {
    try {
      const resolved = input.passthrough.deferredConnectionRefs?.length
        ? await resolveMcpProviderToolAcrossConnections(
            input,
            input.passthrough.providerToolName,
            input.passthrough.deferredConnectionRefs
          )
        : await resolveMcpPassthroughToolOnStore(input.store, {
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            connectionRef: input.passthrough.connectionRef,
            providerToolName: input.passthrough.providerToolName,
            adapter: currentMcpConnectionAdapter(),
            resolveCredential: input.resolveCredential
          });
      tool = resolved.tool;
      input.toolName = resolved.tool.name;
      input.passthrough.connectionRef = resolved.connection.id;
      input.passthrough.connectionId = resolved.connection.id;
      input.passthrough.schemaHash = resolved.schemaHash;
      input.passthrough.schemaVerified = resolved.schemaVerified;
      input.passthrough.tool = resolved.tool;
      input.passthrough.deferredConnectionRefs = undefined;
      plan = planToolRoute(tool);
    } catch (error) {
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      const discoveryReason = withMcpConnectionListHint(error, input.passthrough.connectionRef).message;
      const hostAllowlistFailure = isMcpStdioHostAllowlistError(error);
      const memoryRoute = /(?:^|[./])search_memories$/.test(input.passthrough.providerToolName)
        ? "hub_search_external_memory"
        : /(?:^|[./])add_memory$/.test(input.passthrough.providerToolName)
          ? "hub_record_memory_offload_candidate"
          : undefined;
      const reason = hostAllowlistFailure && memoryRoute
        ? `${discoveryReason} For governed memory access, use ${memoryRoute}.`
        : discoveryReason;
      const output = { reason, code: hostAllowlistFailure ? "mcp_stdio_host_not_allowlisted" : "mcp_schema_discovery_failed" };
      const receipt = input.store.appendReceipt(
        receiptForInvocation(input, tool.riskLevel, "blocked", output, {
          invocationId,
          finalizationStage: "schema_discovery_failed",
          ...targetToolReceiptMetadata(tool, inputHash),
          toolInvocationAttemptId: attemptReceipt.id,
          toolInvocationAttemptHash: attemptReceipt.receiptHash,
          ...inspectionMetadata(inspection),
          ...enrichmentMetadata(enrichment)
        })
      );
      return exit(blockedInvocationResult({
        reason,
        requiredAction: hostAllowlistFailure ? undefined : "connect_provider",
        plan,
        inputHash,
        output,
        receipt,
        enrichment,
        inspection
      }));
    }
  }

  const resolvedPolicySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "tool.policy.resolved_identity",
    metadata: { toolName: tool.name, riskLevel: tool.riskLevel }
  });
  try {
    const resolvedEvaluation = evaluatePolicyForToolIdentity(tool);
    policy = resolvedEvaluation.policy;
    yoloRecommendedPolicyDecision = resolvedEvaluation.yoloRecommendedDecision;
    authoredRuleIds = resolvedEvaluation.authoredRuleIds;
  } catch (error) {
    if (resolvedPolicySpan) {
      let message = "Unknown error";
      try {
        const rendered = error instanceof Error ? error.message : String(error);
        if (typeof rendered === "string") message = rendered;
      } catch {
        // Telemetry must not replace the original policy failure with a rendering failure.
      }
      resolvedPolicySpan.end("error", { error: message });
    }
    throw error;
  } finally {
    resolvedPolicySpan?.end();
  }
  // F2 evidence: `policy` now holds ONLY the resolved-identity verdict, so without this the
  // provisional decision that produced the gate (and possibly demanded the caller's approval)
  // would be unreconstructable from the ledger.
  //
  // Coverage, stated exactly: every receipt emitted from HERE ONWARD carries it — the
  // resolved-identity deny, the budget re-check block, the approval-unavailable block, the
  // resolved approval request/gate receipt, the post-discovery input-validation failure, and the
  // final executed/failed receipt. Receipts written EARLIER cannot: the `schema_discovery_failed`
  // block precedes the second verdict entirely (its `targetToolName` is still the provisional
  // identity, which is the whole story available at that point). Host-execution TICKET receipts
  // are minted by the transport-ticket seam with its own pinned metadata shape and do not carry
  // it either; their finalization receipt is the one that does.
  identityPolicyEvidence = {
    resolvedIdentityPolicyReevaluation: true,
    provisionalTargetToolName,
    provisionalPolicyDecision,
    resolvedIdentityPolicyDecision: policy.decision
  };

  if (policy.decision === "block") {
    if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
    const output = { plan, reason: policy.reason };
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        finalizationStage: "resolved_identity_policy_denied",
        ...targetToolReceiptMetadata(tool, inputHash),
        policyDecision: policy.decision,
        policyExplanation: policy.explanation,
        toolInvocationAttemptId: attemptReceipt.id,
        toolInvocationAttemptHash: attemptReceipt.receiptHash,
        ...identityPolicyEvidence,
        ...(authoredRuleIds.length > 0 ? { authoredRuleIds } : {}),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return exit(blockedInvocationResult({
      reason: policy.reason,
      policyReasonCode: policy.reasonCode,
      plan,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    }));
  }

  gated = policy.decision === "needs_approval";
  approvalAdmittedThisInvocation = approvalAdmittedThisInvocation || gated;
  // P4.R3 parity for the second pass: the first budget check could only see the PROVISIONAL
  // decision, so a call that was provisionally allowed and is only now approval-consuming was
  // never measured against the auto-consume cap — yet applySessionBudgetSpend charges it. Re-run
  // the gate here (still BEFORE the approval branch claims anything, and with the RESOLVED tool's
  // risk, which is the identity that actually executes) so the cap blocks instead of being
  // overdrawn after the fact.
  if (!activeYolo && input.runId && approvalAdmittedThisInvocation && input.approvalId && !provisionalBudgetCountedApproval) {
    const resolvedBudgetCheck = checkSessionBudget({
      store: input.store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      riskLevel: tool.riskLevel,
      consumingApproval: true
    });
    if (!resolvedBudgetCheck.ok) {
      // input.approvalId is truthy on this branch, so this is the same test as the bare binding.
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      const output = { plan, reason: resolvedBudgetCheck.reason, code: resolvedBudgetCheck.code };
      const receipt = input.store.appendReceipt(
        receiptForInvocation(input, tool.riskLevel, "blocked", output, {
          invocationId,
          finalizationStage: "resolved_identity_budget_exhausted",
          ...targetToolReceiptMetadata(tool, inputHash),
          blockCode: resolvedBudgetCheck.code,
          toolInvocationAttemptId: attemptReceipt.id,
          toolInvocationAttemptHash: attemptReceipt.receiptHash,
          ...identityPolicyEvidence,
          ...inspectionMetadata(inspection),
          ...enrichmentMetadata(enrichment)
        })
      );
      return exit(blockedInvocationResult({
        reason: resolvedBudgetCheck.reason ?? "Session budget exhausted.",
        plan,
        inputHash,
        output,
        receipt,
        enrichment,
        inspection
      }));
    }
  }
  if (gated) {
    // Approval-request receipts and approval requests both dedupe on the caller's
    // idempotencyKey. Qualify the key by the discovered identity so a fresh resolved-target
    // approval cannot alias the provisional request's receipt (a stale `<key>:gate` receipt
    // would otherwise be returned instead of a new one) while still replaying deterministically
    // for this exact connection/tool.
    //
    // F3: this qualified key is LOCAL to the approval round-trip. It is deliberately NOT written
    // back onto `input`, so the final execution receipt keeps the caller's ORIGINAL bare key and
    // stays findable by an idempotent retry issued with that key. (The resolved-identity
    // approval's sealed replay does carry the qualified key, so a resume through its handle
    // finalizes under `<key>:resolved-identity:<hash>` — a distinct, deterministic key for a
    // distinct logical target, never an alias of the caller's key.)
    const resolvedIdentitySuffix = `:resolved-identity:${sha256({ id: tool.id, name: tool.name }).slice(0, 24)}`;
    const resolvedApprovalInvocation = input.idempotencyKey && !input.idempotencyKey.endsWith(resolvedIdentitySuffix)
      ? { ...input, idempotencyKey: `${input.idempotencyKey}${resolvedIdentitySuffix}` }
      : input;
    const resolvedApprovalGate = await handleApprovalGate({
      gated,
      dataset,
      invocation: resolvedApprovalInvocation,
      tool,
      inputHash,
      plan,
      invocationId,
      inspection,
      enrichment,
      policyMetadata: {
        policyExplanation: policy.explanation,
        ...identityPolicyEvidence,
        toolInvocationAttemptId: attemptReceipt.id,
        toolInvocationAttemptHash: attemptReceipt.receiptHash,
        ...(authoredRuleIds.length > 0 ? { authoredRuleIds } : {})
      }
    });
    if (resolvedApprovalGate.result) return exit(resolvedApprovalGate.result);
    approvalReservationReceiptId = resolvedApprovalGate.approvalReservationReceiptId;
  } else if (approvalAdmittedThisInvocation && input.approvalId && !approvalReservationReceiptId) {
    // The resolved identity needs no approval of its own, but the caller's approval is what got
    // this invocation past the provisional gate — so it must be claimed exactly once, here.
    // Claiming is deferred to this point on purpose: a discovery failure or a resolved-identity
    // deny above must never burn a human grant. From here the reservation follows the ordinary
    // one-time contract — released by the failure paths below, finalized by the terminal consume.
    const reservationId = randomUUID();
    const reservation = await reserveApprovalConsumption(input.store, input.approvalId, reservationId);
    if (!reservation) {
      const output = { plan, reason: "Approval has already been reserved or consumed.", approvalId: input.approvalId };
      const receipt = input.store.appendReceipt(
        receiptForInvocation(input, tool.riskLevel, "blocked", output, {
          invocationId,
          finalizationStage: "resolved_identity_approval_unavailable",
          ...targetToolReceiptMetadata(tool, inputHash),
          approvalValidation: output.reason,
          toolInvocationAttemptId: attemptReceipt.id,
          toolInvocationAttemptHash: attemptReceipt.receiptHash,
          ...identityPolicyEvidence,
          ...inspectionMetadata(inspection),
          ...enrichmentMetadata(enrichment)
        })
      );
      return exit(blockedInvocationResult({
        reason: output.reason,
        plan,
        inputHash,
        output,
        receipt,
        enrichment,
        inspection
      }));
    }
    approvalReservationReceiptId = reservationId;
  }

  if (input.passthrough?.schemaVerified) {
    const invalidInput = validateInvocationInput({
      invocation: input,
      tool,
      inputHash,
      invocationId,
      enrichment,
      inspection,
      attemptReceipt,
      identityPolicyEvidence
    });
    if (invalidInput) {
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      return exit(invalidInput);
    }
  }

  return {
    kind: "continue",
    tool,
    plan,
    policy,
    yoloRecommendedPolicyDecision,
    authoredRuleIds,
    identityPolicyEvidence,
    gated,
    approvalAdmittedThisInvocation,
    approvalReservationReceiptId
  };
}
