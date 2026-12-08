import { randomUUID } from "node:crypto";
import { redactThrownText } from "./diagnostics-redaction.js";
import { sha256 } from "./receipt.js";
import type { AgentSurface, PermissionLevel, PolicyDecisionEvent, RiskLevel, SeatRole, ToolCatalogEntry, UUID } from "./types.js";

export type PolicyDecision = "allow" | "block" | "needs_approval";

export type PolicyActionFamily =
  | "execute"
  | "execute_without_approval"
  | "read"
  | "write"
  | "delete"
  | "policy_change"
  | "approval"
  | "execution";

export type PolicyResourceKind = "Tool" | "Memory" | "Skill" | "Receipt" | "ContextSource" | "Document";

export type PolicyEffect = "permit" | "forbid";

export interface PolicyRule {
  id: string;
  description: string;
  effect: PolicyEffect;
  policyText: string;
  workspaceId?: UUID;
  projectId?: UUID;
  resourceKinds?: PolicyResourceKind[];
  actionFamilies?: PolicyActionFamily[];
  metadata?: Record<string, unknown>;
}

export interface PolicyBundle {
  id: string;
  version: string;
  namespace: "Vegrun";
  description: string;
  rules: PolicyRule[];
  createdAt?: string;
}

export interface PolicyResourceRef {
  kind: PolicyResourceKind;
  id: string;
  riskLevel?: RiskLevel;
  requiresApproval?: boolean;
  ownerSeatId?: UUID;
  workspaceId?: UUID;
  projectId?: UUID;
}

export interface PolicyEvaluationInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  actorSeatId?: UUID;
  surface?: AgentSurface;
  resource: PolicyResourceRef;
  actionFamily?: PolicyActionFamily;
  approvalPresent?: boolean;
  adminOptIn?: boolean;
  // Owner-elevation facet: `ownerLevelAction` marks a tool call as an account-owner-level
  // operation (workspace/project lifecycle, member/seat/identity management); `ownerElevationGranted`
  // is true when a live owner-elevation grant covers the specific capability. An owner-level
  // action with no live grant is hard-blocked by the default bundle (sudo disabled).
  ownerLevelAction?: boolean;
  ownerElevationGranted?: boolean;
  now?: Date;
  bundle?: PolicyBundle;
  context?: Record<string, boolean | number | string | null>;
}

export interface PolicyEvaluationResult {
  decision: PolicyDecision;
  reason: string;
  bundleId: string;
  bundleVersion: string;
  executeAllowed?: boolean;
  executeWithoutApprovalAllowed?: boolean;
  matchedPolicyIds: string[];
  /** Exact rule identities resolved independently in each Cedar authorization pass. */
  matchedRuleIds?: string[];
  slicedPolicyIds: string[];
  /** Legacy positional ids above stay unchanged; pass evidence removes cross-pass ambiguity. */
  authorizationPasses?: PolicyAuthorizationEvidence[];
  /** Executable composition evidence; external engines may omit it. */
  explanation?: PolicyDecisionExplanation;
  evaluationMs: number;
  /**
   * Typed cause of the decision, set only where the reason sentence is not hub-authored policy
   * copy. Absent on every ordinary allow / needs_approval / block. Surfaces branch on this code
   * instead of matching the reason text.
   */
  reasonCode?: PolicyReasonCode;
  /**
   * Redacted engine diagnostics behind a block or needs_approval (for example a rule whose
   * condition could not be evaluated). Operator and audit detail: it is never part of `reason`,
   * is never needed to interpret the decision, and is absent when the engine reported nothing.
   */
  diagnostics?: string[];
}

export interface PolicyAuthorizationEvidence {
  actionFamily: PolicyActionFamily;
  allowed: boolean;
  basis: "permit" | "forbid" | "default_deny" | "evaluation_error";
  /** Diagnostic presence does not itself change Cedar's skip-on-error decision. */
  evaluationErrorCount: number;
  matchedRuleIds: string[];
}

/** `engine_failure`: the policy engine (or an authored overlay) threw and the gate failed closed. */
export type PolicyReasonCode = "engine_failure";

export interface PolicyDraftValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface PolicySimulationCase {
  name: string;
  input: PolicyEvaluationInput;
  expected?: PolicyDecision;
}

export interface PolicySimulationResult {
  name: string;
  decision: PolicyDecision;
  expected?: PolicyDecision;
  passed?: boolean;
  result: PolicyEvaluationResult;
}

export interface PolicyEngine {
  evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult;
  explain(input: PolicyEvaluationInput): string;
  validateDraft(policyText: string): PolicyDraftValidationResult;
  simulate(cases: PolicySimulationCase[]): PolicySimulationResult[];
}

export interface PolicyAuditRouteInput {
  decision: PolicyDecision;
  approvalPresent?: boolean;
  eventKind?: "policy_decision" | "approval" | "policy_change" | "execution";
  now?: Date;
}

export interface PolicyAuditRoute {
  route: "receipt" | "policy_decision_event";
  expiresAt?: string;
  reason: string;
}

export interface PolicyDecisionEventInput {
  evaluationInput: PolicyEvaluationInput;
  result: PolicyEvaluationResult;
  sessionId?: UUID;
  inputHash?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The fixed lead of the reason `evaluateToolPolicy` returns when the policy engine (or an authored
 * overlay) throws and the gate fails closed to `block`. The same result carries
 * `reasonCode: "engine_failure"`, which is what a surface should branch on; the prefix stays
 * exported for surfaces that only receive the reason text. The decision never depends on either.
 */
export const POLICY_ENGINE_FAILURE_REASON_PREFIX = "Policy engine evaluation failed; failing closed to block:";

export const approvalRequiredByDefault: Record<RiskLevel, boolean> = {
  read: false,
  write: true,
  external: true,
  destructive: true
};

export function requiresApproval(entry: Pick<ToolCatalogEntry, "riskLevel" | "requiresApproval">): boolean {
  return entry.requiresApproval || approvalRequiredByDefault[entry.riskLevel];
}

export function toolToPolicyResource(tool: ToolCatalogEntry): PolicyResourceRef {
  return {
    kind: "Tool",
    id: tool.name,
    riskLevel: tool.riskLevel,
    requiresApproval: requiresApproval(tool),
    workspaceId: tool.workspaceId,
    projectId: tool.projectId
  };
}

export function createDefaultPolicyBundle(): PolicyBundle {
  return {
    id: "bundle_default_cedar_v1",
    version: "2026-05-20",
    namespace: "Vegrun",
    description: "Default Serai policy bundle mirroring legacy requiresApproval behavior.",
    rules: [
      {
        id: "default.tool.execute.known",
        description: "Registered tools may enter the approval gate.",
        effect: "permit",
        resourceKinds: ["Tool"],
        actionFamilies: ["execute"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"execute\", resource)",
          "when { context.knownTool == true && context.role != \"none\" };"
        ].join("\n")
      },
      {
        id: "default.tool.execute.owner_level_requires_elevation",
        description: "Owner-level account operations are blocked unless a live owner-elevation grant covers them.",
        effect: "forbid",
        resourceKinds: ["Tool"],
        actionFamilies: ["execute"],
        policyText: [
          "forbid(principal, action == Vegrun::Action::\"execute\", resource)",
          "when { context.ownerLevelAction == true && context.ownerElevationGranted == false };"
        ].join("\n")
      },
      {
        id: "default.tool.execute.inspector_block",
        description: "Critical inspector findings can block execution before approval.",
        effect: "forbid",
        resourceKinds: ["Tool"],
        actionFamilies: ["execute"],
        policyText: [
          "forbid(principal, action == Vegrun::Action::\"execute\", resource)",
          "when { context.inspectorRecommendedAction == \"block\" };"
        ].join("\n")
      },
      {
        id: "default.tool.execute_without_approval.ungated",
        description: "Tools that do not require approval may execute without an approval receipt.",
        effect: "permit",
        resourceKinds: ["Tool"],
        actionFamilies: ["execute_without_approval"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"execute_without_approval\", resource)",
          "when {",
          "  context.knownTool == true &&",
          "  context.role != \"none\" &&",
          "  context.requiresApproval == false &&",
          "  context.inspectorRecommendedAction == \"allow\"",
          "};"
        ].join("\n")
      },
      {
        id: "default.resource.read.viewer_plus",
        description: "All active workspace seats may read scoped non-tool resources.",
        effect: "permit",
        resourceKinds: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
        actionFamilies: ["read"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"read\", resource)",
          "when {",
          "  context.resourceKind != \"Tool\" &&",
          "  (context.role == \"viewer\" || context.role == \"operator\" || context.role == \"editor\" || context.role == \"admin\" || context.role == \"owner\")",
          "};"
        ].join("\n")
      },
      {
        id: "default.resource.write.editor_plus",
        description: "Editor, admin, and owner seats may write scoped non-tool resources.",
        effect: "permit",
        resourceKinds: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
        actionFamilies: ["write"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"write\", resource)",
          "when {",
          "  context.resourceKind != \"Tool\" &&",
          "  (context.role == \"editor\" || context.role == \"admin\" || context.role == \"owner\")",
          "};"
        ].join("\n")
      },
      {
        id: "default.resource.delete.admin_plus",
        description: "Only admin and owner seats may delete scoped non-tool resources.",
        effect: "permit",
        resourceKinds: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
        actionFamilies: ["delete"],
        policyText: [
          "permit(principal, action == Vegrun::Action::\"delete\", resource)",
          "when {",
          "  context.resourceKind != \"Tool\" &&",
          "  (context.role == \"admin\" || context.role == \"owner\")",
          "};"
        ].join("\n")
      }
    ]
  };
}

let defaultPolicyEngine: PolicyEngine | undefined;

export function setDefaultPolicyEngine(engine: PolicyEngine | undefined): void {
  defaultPolicyEngine = engine;
}

export function getDefaultPolicyEngine(): PolicyEngine {
  if (!defaultPolicyEngine) {
    throw new Error("Default policy engine has not been registered.");
  }
  return defaultPolicyEngine;
}

export function evaluateToolPolicy(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  actorSeatId?: UUID;
  surface?: AgentSurface;
  tool?: ToolCatalogEntry;
  approvalPresent?: boolean;
  ownerLevelAction?: boolean;
  ownerElevationGranted?: boolean;
  ownerAlwaysApprove?: boolean;
  bundle?: PolicyBundle;
  context?: Record<string, boolean | number | string | null>;
  // Kernel-ownership seam: callers that own a policy engine instance (a hub kernel,
  // a test) inject it here; absent, the process-default registered by policy-cedar
  // keeps working. This is how the invoke path escapes the mutable singleton without
  // a viral signature change.
  engine?: PolicyEngine;
  // R08-wire seam: an OPTIONAL deny-overrides hook that consults authored policy rows
  // ON TOP of the base Cedar verdict. It receives the base decision and may return a
  // MORE restrictive one (allow→needs_approval→block); it must never relax. Callers
  // build this from `applyAuthoredDenyOverlay` in policy-authoring (kept out of this
  // module to avoid an import cycle). DEFAULT: absent → byte-identical legacy behavior.
  authoredDenyOverride?: (base: PolicyDecision) => PolicyDecision;
}): PolicyEvaluationResult {
  if (!input.tool) {
    const bundle = input.bundle ?? createDefaultPolicyBundle();
    return {
      decision: "block",
      reason: "Tool is not registered in this workspace/project scope.",
      bundleId: bundle.id,
      bundleVersion: bundle.version,
      executeAllowed: false,
      executeWithoutApprovalAllowed: false,
      matchedPolicyIds: [],
      slicedPolicyIds: [],
      evaluationMs: 0,
      explanation: decisionExplanation({ source: "tool_registration", decision: "block", basis: "unregistered_tool" })
    };
  }

  if (!input.actorRole) {
    const bundle = input.bundle ?? createDefaultPolicyBundle();
    return {
      decision: "block",
      reason: "Tool execution requires an active workspace role.",
      bundleId: bundle.id,
      bundleVersion: bundle.version,
      executeAllowed: false,
      executeWithoutApprovalAllowed: false,
      matchedPolicyIds: [],
      slicedPolicyIds: [],
      evaluationMs: 0,
      explanation: decisionExplanation({ source: "workspace_role", decision: "block", basis: "active_role_required" })
    };
  }

  try {
    let result = (input.engine ?? getDefaultPolicyEngine()).evaluate({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      actorRole: input.actorRole,
      actorSeatId: input.actorSeatId,
      surface: input.surface,
      resource: toolToPolicyResource(input.tool),
      actionFamily: "execute",
      approvalPresent: input.approvalPresent,
      ownerLevelAction: input.ownerLevelAction,
      ownerElevationGranted: input.ownerElevationGranted,
      bundle: input.bundle,
      context: input.context
    });
    assertPolicyDecision(result.decision);

    // Authored-policy deny-overrides overlay (R08-wire). Absent override → unchanged result.
    // Present → the override may only tighten the verdict; we re-derive the boolean
    // gate flags from the (possibly) tightened decision so downstream consumers stay consistent.
    if (input.authoredDenyOverride) {
      const proposed = input.authoredDenyOverride(result.decision);
      result = tightenPolicyDecision(result, {
        source: "authored_policy", decision: proposed, basis: "policy_result"
      }, proposed === "block"
        ? `${result.reason} An authored policy rule additionally denies this action.`
        : `${result.reason} An authored policy rule additionally requires approval for this action.`);
    }
    if (input.ownerAlwaysApprove && !input.approvalPresent) {
      return tightenPolicyDecision(result, {
        source: "owner_approval", decision: "needs_approval", basis: "per_action_approval"
      }, `${result.reason} Owner-level delete/mint capabilities require a per-action approval even under an elevation grant.`);
    }
    return result;
  } catch (error) {
    // Fail closed: a thrown engine/WASM error must deny execution deterministically rather than
    // abort the caller (the PreToolUse hook / orchestrator) and leave the gate ambiguous.
    const bundle = input.bundle ?? createDefaultPolicyBundle();
    return {
      decision: "block",
      // The typed sentence prefix is fixed (surfaces match on it); what was thrown is engine or
      // overlay text, so it is redacted before it is returned or written to a receipt.
      reason: `${POLICY_ENGINE_FAILURE_REASON_PREFIX} ${redactThrownText(error)}`,
      reasonCode: "engine_failure",
      bundleId: bundle.id,
      bundleVersion: bundle.version,
      executeAllowed: false,
      executeWithoutApprovalAllowed: false,
      matchedPolicyIds: [],
      slicedPolicyIds: [],
      evaluationMs: 0,
      explanation: decisionExplanation({ source: "engine_failure", decision: "block", basis: "engine_failure" })
    };
  }
}

export function auditRouteForPolicyDecision(input: PolicyAuditRouteInput): PolicyAuditRoute {
  const eventKind = input.eventKind ?? "policy_decision";
  if (input.decision !== "allow" || input.approvalPresent || eventKind !== "policy_decision") {
    return {
      route: "receipt",
      reason: "Non-allow decisions, approvals, policy changes, and executions stay in the receipt ledger."
    };
  }

  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
  return {
    route: "policy_decision_event",
    expiresAt,
    reason: "Pure allow policy decisions are retained as lightweight 90-day policy_decision_events."
  };
}

export function createPolicyDecisionEvent(input: PolicyDecisionEventInput): PolicyDecisionEvent | undefined {
  const route = auditRouteForPolicyDecision({
    decision: input.result.decision,
    approvalPresent: input.evaluationInput.approvalPresent,
    eventKind: "policy_decision",
    now: input.evaluationInput.now
  });
  if (route.route !== "policy_decision_event" || !route.expiresAt) return undefined;

  const createdAt = (input.evaluationInput.now ?? new Date()).toISOString();
  return {
    id: randomUUID(),
    workspaceId: input.evaluationInput.workspaceId,
    projectId: input.evaluationInput.projectId,
    scope: input.evaluationInput.projectId ? "project" : "global",
    actorId: input.evaluationInput.actorId,
    sessionId: input.sessionId,
    bundleKey: input.result.bundleId,
    bundleVersion: input.result.bundleVersion,
    decision: input.result.decision,
    resourceKind: input.evaluationInput.resource.kind,
    resourceId: input.evaluationInput.resource.id,
    actionFamily: input.evaluationInput.actionFamily ?? "execute",
    riskLevel: input.evaluationInput.resource.riskLevel,
    matchedPolicyIds: input.result.matchedPolicyIds,
    slicedPolicyIds: input.result.slicedPolicyIds,
    evaluationMs: input.result.evaluationMs,
    inputHash: input.inputHash ?? sha256({
      actorId: input.evaluationInput.actorId,
      resource: input.evaluationInput.resource,
      actionFamily: input.evaluationInput.actionFamily ?? "execute",
      context: input.evaluationInput.context
    }),
    createdAt,
    expiresAt: route.expiresAt,
    metadata: {
      ...(input.metadata ?? {}),
      reason: input.result.reason,
      auditRoute: route.reason
    }
  };
}

export function riskRank(riskLevel: RiskLevel): number {
  return ["read", "write", "external", "destructive"].indexOf(riskLevel);
}

export const seatRoleRank: Record<SeatRole, number> = {
  owner: 50,
  admin: 40,
  editor: 30,
  operator: 20,
  viewer: 10
};

export const minimumRoleForPermission: Record<PermissionLevel, SeatRole> = {
  read: "viewer",
  write: "editor",
  admin: "admin"
};

export function hasSeatPermission(role: SeatRole, permission: PermissionLevel): boolean {
  return seatRoleRank[role] >= seatRoleRank[minimumRoleForPermission[permission]];
}

export function permissionsForSeatRole(role?: SeatRole): PermissionLevel[] {
  if (!role) return [];
  return (["read", "write", "admin"] as const).filter((permission) => hasSeatPermission(role, permission));
}

/** A restrictive contribution may only move allow < needs_approval < block. */
const DECISION_RESTRICTIVENESS: Record<PolicyDecision, number> = {
  allow: 0,
  needs_approval: 1,
  block: 2
};

export function assertPolicyDecision(value: PolicyDecision): void {
  if (typeof value !== "string" || !Object.hasOwn(DECISION_RESTRICTIVENESS, value)) throw new Error("Invalid policy decision.");
}

export function mostRestrictiveDecision(base: PolicyDecision, additional: PolicyDecision): PolicyDecision {
  assertPolicyDecision(base);
  assertPolicyDecision(additional);
  return DECISION_RESTRICTIVENESS[additional] > DECISION_RESTRICTIVENESS[base] ? additional : base;
}

/**
 * Resolve a single pass's positional ids using one source rule id per Cedar statement.
 * Unknown ids pass through unchanged. Existing consumers may still pass legacy slice
 * ids, but that fallback cannot disambiguate merged passes or multi-statement rows.
 */
export function resolveMatchedRuleIds(matchedPolicyIds: string[], slicedRuleIds: string[]): string[] {
  return matchedPolicyIds.map((matched) => {
    const positional = /^policy(\d+)$/.exec(matched);
    return positional ? slicedRuleIds[Number(positional[1])] ?? matched : matched;
  });
}

export type PolicyDecisionSource =
  | "tool_registration"
  | "workspace_role"
  | "cedar"
  | "engine"
  | "authored_policy"
  | "owner_approval"
  | "operating_mode"
  | "engine_failure";

export type PolicyDecisionBasis =
  | "unregistered_tool"
  | "active_role_required"
  | "permit"
  | "forbid"
  | "default_deny"
  | "evaluation_error"
  | "approval_present"
  | "policy_result"
  | "per_action_approval"
  | "yolo_approval_skip"
  | "yolo_policy_advisory"
  | "engine_failure";

/** Hub-produced decision facts only: no input, resource/principal claims or thrown text. */
export interface PolicyDecisionContribution {
  source: PolicyDecisionSource;
  decision: PolicyDecision;
  basis: PolicyDecisionBasis;
  bundleId?: string;
  bundleVersion?: string;
  matchedRuleIds?: string[];
}

export interface PolicyDecisionExplanation {
  /** The contribution that set the final verdict; ties retain the earlier binding reason. */
  binding: PolicyDecisionSource;
  contributions: PolicyDecisionContribution[];
}

export function decisionExplanation(contribution: PolicyDecisionContribution): PolicyDecisionExplanation {
  return { binding: contribution.source, contributions: [contribution] };
}

/** Add-only composition, including at the injectable overlay boundary itself. */
export function tightenPolicyDecision(
  result: PolicyEvaluationResult,
  contribution: PolicyDecisionContribution,
  tightenedReason: string
): PolicyEvaluationResult {
  const decision = mostRestrictiveDecision(result.decision, contribution.decision);
  const tightened = decision !== result.decision;
  const explanation = result.explanation ?? decisionExplanation({
    source: "engine", decision: result.decision, basis: "policy_result"
  });
  return {
    ...result,
    decision,
    reason: tightened ? tightenedReason : result.reason,
    executeAllowed: decision === "block" ? false : result.executeAllowed,
    executeWithoutApprovalAllowed: decision === "allow" ? result.executeWithoutApprovalAllowed : false,
    explanation: {
      binding: tightened ? contribution.source : explanation.binding,
      contributions: [...explanation.contributions, contribution]
    }
  };
}

/**
 * Governed yolo is the sole non-monotone projection: policy blocks and approval
 * requirements become audited allows. The original contributions remain evidence;
 * input validation and the executor still report their own technical failures.
 */
export function applyGovernedPolicyPosture(result: PolicyEvaluationResult, activeYolo: boolean): PolicyEvaluationResult {
  assertPolicyDecision(result.decision);
  if (!activeYolo || result.decision === "allow") return result;
  const explanation = result.explanation ?? decisionExplanation({
    source: "engine", decision: result.decision, basis: "policy_result"
  });
  return {
    ...result,
    decision: "allow",
    executeAllowed: true,
    executeWithoutApprovalAllowed: true,
    reason: `[advisory: mode yolo] ${result.reason} Serai recorded the policy recommendation but did not enforce it.`,
    explanation: {
      binding: "operating_mode",
      contributions: [...explanation.contributions, {
        source: "operating_mode", decision: "allow", basis: "yolo_policy_advisory"
      }]
    }
  };
}
