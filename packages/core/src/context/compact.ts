import { countTokens } from "../tokenizer.js";
import { knobNumber } from "../tuning/index.js";
import type { HubTuning } from "../tuning/types.js";
import type { ContextFramePurpose } from "./purpose.js";
import type { ContextFrameV1 } from "../types.js";

// P1/P7 (ctx-v2): hook-facing compact rendering of a context frame. The structured
// context-frame.v1 JSON cannot reach the 300-token gate/liveness budget — its irreducible
// weight is the JSON envelope around scope UUIDs and content hashes — so hooks that only
// need "who am I, which contract, which state" inject this text card instead. Everything
// in it is content-derived (no wall clocks, no render ids): same scope + same state →
// byte-identical text, which keeps repeated injections KV-cache-stable.

export interface CompactContextFrame {
  version: "context-frame.compact.v1";
  purpose?: ContextFramePurpose;
  text: string;
  contextSnapshotId: string;
  contractHash: string;
  stateHash: string;
  bodyTokens: number;
  continuation: {
    content: "omitted";
    freshness: "requires-current-read";
    recovery: {
      tool: "hub_read_context_resource";
      uriTemplate: string;
      cli: string;
    };
  };
  hydrationHints?: string[];
  diagnostics: {
    retrievalMaintenance?: ContextFrameV1["diagnostics"]["retrievalMaintenance"];
    budget: {
      maxTokens: number;
      bodyTokens: number;
      overBudget: boolean;
      reason?: "structured-frame-floor-exceeds-maxFrameTokens";
      neededTokens?: number;
      minFrameTokens?: number;
      droppedSections?: NonNullable<ContextFrameV1["diagnostics"]["budget"]>["droppedSections"];
      droppedRequested?: NonNullable<ContextFrameV1["diagnostics"]["budget"]>["droppedRequested"];
    };
  };
}

// One-line standing rule so a compact card is never governance-silent. Byte-stable constant —
// see MICRO_AGENT_CONTRACT_TEXT in purpose.ts for the boot-time 3-sentence sibling.
export const COMPACT_FRAME_RULE_LINE =
  "rule: route external, destructive, and credentialed tools through hub invoke-tool; block and needs_approval decisions bind.";

export const COMPACT_FRAME_RECOVERY_LINE =
  "context omitted: read current scoped state with hub context-frame --include <section> or hub_read_context_resource before relying on facts.";

export function renderCompactContextFrame(
  frame: ContextFrameV1,
  purpose?: ContextFramePurpose,
  tuning?: HubTuning,
  maxTokensOverride?: number,
  structuredFallback = false
): CompactContextFrame {
  if (maxTokensOverride !== undefined && !Number.isFinite(maxTokensOverride)) {
    throw new Error("Compact context maxTokensOverride must be finite");
  }
  const scope = frame.scope;
  const summary = frame.contract.summary;
  const risks = summary.approvalPosture.defaultApprovalRisks;
  const structuredBudget = frame.diagnostics.budget;
  const structuredOverBudget = structuredFallback && structuredBudget?.overBudget === true;
  let neededTokens: number | undefined;
  if (structuredOverBudget) {
    const structuredMaxTokens = maxTokensOverride ?? structuredBudget.maxTokens;
    if (!Number.isFinite(structuredBudget.bodyTokens) || !Number.isFinite(structuredMaxTokens)) {
      throw new Error("Compact context structured budget must be finite");
    }
    neededTokens = Math.max(0, structuredBudget.bodyTokens - structuredMaxTokens);
    if (!Number.isFinite(neededTokens)) {
      throw new Error("Compact context neededTokens must be finite");
    }
  }
  // Push-only active-mode tag: extends the access line with ` mode=<name>(<enforcement>)` (plus
  // `,expired` when a time-boxed mode has lapsed). Empty string when no mode, so the card stays
  // byte-identical to prior output.
  const activeMode = summary.approvalPosture.activeMode;
  const modeTag = activeMode
    ? ` mode=${activeMode.name}(${activeMode.enforcement})${activeMode.expiredOut ? ",expired" : ""}`
    : "";
  const lines = [
    `context-frame.compact.v1${purpose ? ` purpose=${purpose}` : ""}`,
    [
      `scope ws=${scope.workspaceId}`,
      scope.projectId ? `proj=${scope.projectId}` : undefined,
      scope.actorId ? `actor=${scope.actorId}` : undefined,
      `surface=${scope.surface}`
    ].filter(Boolean).join(" "),
    // The fallback's JSON envelope already carries full hashes. Omit their duplicate text
    // line there to leave room for the actionable budget diagnostics and access posture.
    structuredOverBudget ? undefined : `hashes contract=${frame.contractHash} state=${frame.stateHash}`,
    `access role=${summary.access.role ?? "none"} approvals=${risks.length > 0 ? risks.join(",") : "none"} closeout=${summary.approvalPosture.skillForgeCloseoutRequired ? "required" : "optional"}${modeTag}`,
    COMPACT_FRAME_RULE_LINE,
    COMPACT_FRAME_RECOVERY_LINE
  ].filter((line): line is string => line !== undefined);
  const text = lines.join("\n");
  const bodyTokens = countTokens(text, "mixed");
  const maxTokens = maxTokensOverride ?? knobNumber("frame.gateMaxTokens", tuning);
  const hydrationHints = [
    ...(structuredBudget?.droppedRequested?.length
      ? frame.hydrationHints?.filter((hint) => hint.includes("explicit include")) ?? []
      : []),
    ...(structuredOverBudget ? [`retry with maxFrameTokens >= ${structuredBudget.bodyTokens} for the structured floor`] : [])
  ];
  return {
    version: "context-frame.compact.v1",
    purpose,
    text,
    contextSnapshotId: frame.contextSnapshotId,
    contractHash: frame.contractHash,
    stateHash: frame.stateHash,
    bodyTokens,
    continuation: {
      content: "omitted",
      freshness: "requires-current-read",
      recovery: {
        tool: "hub_read_context_resource",
        uriTemplate: `serai://context/${frame.contextSnapshotId}/{rel}`,
        cli: `hub context-frame --contextSnapshotId ${frame.contextSnapshotId} --include <section>`
      }
    },
    ...(hydrationHints.length ? { hydrationHints } : {}),
    diagnostics: {
      ...(frame.diagnostics.retrievalMaintenance
        ? { retrievalMaintenance: frame.diagnostics.retrievalMaintenance }
        : {}),
      budget: {
        maxTokens,
        bodyTokens,
        overBudget: bodyTokens > maxTokens,
        ...(structuredOverBudget ? {
          reason: "structured-frame-floor-exceeds-maxFrameTokens" as const,
          neededTokens,
          minFrameTokens: structuredBudget.bodyTokens
        } : {}),
        ...(structuredBudget?.droppedSections?.length ? { droppedSections: structuredBudget.droppedSections } : {}),
        ...(structuredBudget?.droppedRequested?.length ? { droppedRequested: structuredBudget.droppedRequested } : {})
      }
    }
  };
}
