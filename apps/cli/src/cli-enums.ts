import { HOOK_EVENT_NAMES } from "@serai/core";
import { AGENT_SURFACES } from "@serai/core/hook";
import type { ContextFrameInclude, ContextFramePurpose } from "@serai/core";

export const surfaces = AGENT_SURFACES;

export const risks = ["read", "write", "external", "destructive"] as const;
export const gatedRisks = ["write", "external", "destructive"] as const;
export const seatRoleValues = ["owner", "admin", "editor", "operator", "viewer"] as const;
export const integrationProviders = ["composio", "mcp", "native", "manual"] as const;
// Accept every representable hook event (dogfood-recon R6) from the single
// source of truth, so the CLI validator never drifts from the HookEventName type.
export const hookEvents = HOOK_EVENT_NAMES;
export const keyScopes = ["workspace", "project", "context-source", "credential"] as const;
export const sensitivities = ["public", "internal", "sensitive", "secret"] as const;
export const mcpTransports = ["stdio", "http", "sse"] as const;
export const presenceStatuses = ["online", "idle", "offline"] as const;
export const resourceVersionOperations = ["create", "update", "deprecate", "archive", "restore", "delete"] as const;
export const skillSignalKinds = [
  "receipt-threshold",
  "tool-sequence",
  "loaded-skill-used",
  "existing-skill-gap",
  "user-correction",
  "workflow-correction",
  "error-recovery",
  "integration-pattern",
  "repo-convention",
  "explicit-human-request"
] as const;
export const skillForgeFeedbackVerdicts = ["approved", "rejected", "rejected_duplicate", "patched", "ignored"] as const;
export const triggerKinds = ["manual", "webhook", "schedule", "app-event", "gardener-pass"] as const;
export const triggerManagedByValues = ["code", "ui"] as const;
export const triggerStatuses = ["active", "paused", "orphaned", "archived"] as const;
export const inboundEventStatuses = ["received", "queued", "dispatched", "failed", "discarded"] as const;
export const workflowScheduleTargetKinds = ["recipe", "tool", "workflow", "gardener", "operation", "metric-snapshot", "janitor"] as const;
export const datasetStatusValues = ["active", "archived"] as const;
export const operationStatusValues = ["draft", "active", "paused", "archived"] as const;
export const operationDatasetLinkRoles = ["read", "write"] as const;
export const workflowScheduleStatuses = ["active", "paused", "archived"] as const;
export const workflowTaskStatuses = [
  "waiting_agent",
  "waiting_approval",
  "running",
  "blocked",
  "cancelled",
  "succeeded",
  "failed"
] as const;
export const compactionArtifactKinds = ["run-summary", "receipt-range", "tool-output", "chat-summary", "retrieval-claim"] as const;
export const retrievalBudgetModes = ["wire", "content"] as const;
export const retrievalBudgetTiers = ["low", "medium", "high", "custom"] as const;
export const contextFramePurposeValues = ["boot", "reanchor", "gate", "delegate", "liveness"] as const satisfies readonly ContextFramePurpose[];
export type ContextFramePurposeFlag = typeof contextFramePurposeValues[number];

export function parseContextFramePurposeFlag(value: unknown): ContextFramePurposeFlag | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const purpose = String(value);
  if ((contextFramePurposeValues as readonly string[]).includes(purpose)) return purpose as ContextFramePurposeFlag;
  throw new Error(`--purpose must be one of ${contextFramePurposeValues.join(", ")} (got "${purpose}").`);
}

export const contextFrameIncludes = [
  "contractBody",
  "tools",
  "versionLedger",
  "receipts",
  "checkpoints",
  "agentDirectory",
  "mcpConnections",
  "skillForgeClusters",
  "skillImprovements",
  "goals",
  "documents",
  "memories",
  "facts",
  "skills"
] as const satisfies readonly ContextFrameInclude[];
