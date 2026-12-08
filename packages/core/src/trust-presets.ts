import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isoInstantToEpochMs } from "./iso-instant.js";
import { isGovernanceMutatingHubTool } from "./registry/control-verbs.js";
import { createDefaultPolicyBundle, toolToPolicyResource, type PolicyBundle, type PolicyRule, type PolicyEngine, type PolicyEvaluationInput, type PolicyEvaluationResult } from "./policy.js";
import { evaluateToolPolicy } from "./policy-cedar.js";
import { actorHasElevationCapability, ownerAlwaysApproveForTool, ownerLevelCapabilityForTool } from "./owner-elevation.js";
import { authoredOverlayForScope } from "./policy-authoring.js";
import { createReceipt, sha256 } from "./receipt.js";
import { createResourceVersion } from "./versioning.js";
import type {
  AgentSurface,
  HubDataset,
  ResourceVersionRecord,
  RiskLevel,
  SeatRole,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolTrustPreset,
  ToolTrustPresetDecision,
  ToolTrustPresetScope,
  UUID
} from "./types.js";

export interface ToolTrustPresetInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  scope?: ToolTrustPresetScope;
  roleScope?: SeatRole;
  targetActorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  toolPattern: string;
  riskLevel?: RiskLevel;
  decision: ToolTrustPresetDecision;
  reason: string;
  expiresAt?: string;
  adminOwnerConfirmation?: boolean;
  now?: string;
  id?: UUID;
  metadata?: Record<string, unknown>;
}

export interface ToolTrustPresetPlan {
  preset: ToolTrustPreset;
  policyBundle: PolicyBundle;
  receipt: ToolCallReceipt;
  version: ResourceVersionRecord;
}

export interface ToolTrustPresetEvaluationInput {
  preset: ToolTrustPreset;
  policyBundle?: PolicyBundle;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  surface?: AgentSurface;
  sessionId?: UUID;
  tool: ToolCatalogEntry;
  now?: Date;
}

export interface ToolTrustPresetEvaluationResult {
  applies: boolean;
  reason: string;
  decision?: ReturnType<typeof evaluateToolPolicy>["decision"];
  policy?: ReturnType<typeof evaluateToolPolicy>;
}

export interface EffectiveToolTrustPolicyBundleInput {
  dataset: Pick<HubDataset, "toolTrustPresets">;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  surface: AgentSurface;
  sessionId?: UUID;
  tool: ToolCatalogEntry;
}

const adminRoles: SeatRole[] = ["owner", "admin"];

function hasWildcard(pattern: string): boolean {
  return pattern.includes("*");
}

function escapeCedarEntityId(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

function roleCondition(role?: SeatRole): string | undefined {
  if (!role) return undefined;
  return `context.role == "${role}"`;
}

function riskCondition(risk?: RiskLevel): string | undefined {
  if (!risk) return undefined;
  return `context.riskLevel == "${risk}"`;
}

function resourceCondition(toolPattern: string): string | undefined {
  if (hasWildcard(toolPattern)) return undefined;
  return `resource == Vegrun::Tool::"${escapeCedarEntityId(toolPattern)}"`;
}

function cedarWhen(conditions: Array<string | undefined>): string {
  const active = ["context.knownTool == true", "context.role != \"none\"", ...conditions.filter(Boolean)];
  return ["when {", active.map((condition) => `  ${condition}`).join(" &&\n"), "};"].join("\n");
}

function rule(
  id: string,
  effect: "permit" | "forbid",
  action: "execute" | "execute_without_approval",
  description: string,
  conditions: string[],
  metadata: Record<string, unknown>
): PolicyRule {
  return {
    id,
    description,
    effect,
    resourceKinds: ["Tool"],
    actionFamilies: [action],
    policyText: [
      `${effect}(principal, action == Vegrun::Action::"${action}", resource)`,
      cedarWhen(conditions)
    ].join("\n"),
    metadata
  };
}

function trustPresetScope(input: Pick<ToolTrustPresetInput, "scope" | "projectId">): ToolTrustPresetScope {
  return input.scope ?? (input.projectId ? "project" : "workspace");
}

function assertTrustPresetInput(input: ToolTrustPresetInput): void {
  const scope = trustPresetScope(input);
  if (!input.toolPattern.trim()) throw new Error("Trust preset toolPattern is required.");
  if (!input.reason.trim()) throw new Error("Trust preset reason is required.");
  if (scope === "workspace" && input.projectId) throw new Error("Workspace-scoped trust presets cannot include projectId.");
  if (scope === "project" && !input.projectId) throw new Error("Project-scoped trust presets require projectId.");
  if (scope === "session" && !input.sessionId) throw new Error("Session-scoped trust presets require sessionId.");
  if (input.expiresAt) {
    const expiresMs = isoInstantToEpochMs(input.expiresAt);
    if (expiresMs === null) {
      throw new Error(`Trust preset expiresAt must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.expiresAt)}.`);
    }
    const nowMs = input.now === undefined ? Date.now() : isoInstantToEpochMs(input.now);
    if (nowMs === null) {
      throw new Error(`Trust preset now must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.now)}.`);
    }
    if (expiresMs <= nowMs) throw new Error("Trust preset expiresAt must be in the future.");
  }
  const actorRole = resolveActorAccess(input.dataset, input.workspaceId, input.actorId).role;
  const hasAdminOwnerConfirmation = Boolean(input.adminOwnerConfirmation && actorRole && adminRoles.includes(actorRole));
  if (input.decision === "always_allow" && !input.riskLevel) {
    throw new Error("Always allow trust presets require an explicit riskLevel.");
  }
  if (
    input.decision === "always_allow" &&
    hasWildcard(input.toolPattern) &&
    !input.expiresAt &&
    !hasAdminOwnerConfirmation
  ) {
    throw new Error("Wildcard always allow trust presets require expiresAt or admin/owner confirmation.");
  }
  if (
    input.decision === "always_allow" &&
    (input.riskLevel === "external" || input.riskLevel === "destructive") &&
    !input.expiresAt &&
    !hasAdminOwnerConfirmation
  ) {
    throw new Error("Always allow for external/destructive tools requires expiresAt or admin/owner confirmation.");
  }
}

export function toolTrustPresetToPolicyBundle(preset: Pick<
  ToolTrustPreset,
  "id" | "workspaceId" | "projectId" | "toolPattern" | "riskLevel" | "roleScope" | "decision" | "reason" | "policyBundleKey" | "policyBundleVersion" | "cedarPolicyId" | "createdAt"
>): PolicyBundle {
  const metadata = {
    trustPresetId: preset.id,
    decision: preset.decision,
    toolPattern: preset.toolPattern,
    riskLevel: preset.riskLevel,
    roleScope: preset.roleScope
  };
  const conditions = [
    resourceCondition(preset.toolPattern),
    riskCondition(preset.riskLevel),
    roleCondition(preset.roleScope)
  ].filter(Boolean) as string[];
  const presetRules: PolicyRule[] = [];
  if (preset.decision === "never_allow") {
    presetRules.push(rule(`${preset.cedarPolicyId}.execute_forbid`, "forbid", "execute", preset.reason, conditions, metadata));
  } else {
    presetRules.push(rule(`${preset.cedarPolicyId}.execute_permit`, "permit", "execute", preset.reason, conditions, metadata));
    presetRules.push(
      rule(
        `${preset.cedarPolicyId}.without_approval_${preset.decision === "always_allow" ? "permit" : "forbid"}`,
        preset.decision === "always_allow" ? "permit" : "forbid",
        "execute_without_approval",
        preset.reason,
        preset.decision === "always_allow" ? [...conditions, 'context.inspectorRecommendedAction == "allow"'] : conditions,
        metadata
      )
    );
  }

  return {
    id: preset.policyBundleKey,
    version: preset.policyBundleVersion,
    namespace: "Vegrun",
    description: `Trust preset ${preset.decision} for ${preset.toolPattern}.`,
    rules: [...createDefaultPolicyBundle().rules, ...presetRules],
    createdAt: preset.createdAt
  };
}

export function createToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan {
  assertTrustPresetInput(input);
  const now = input.now ?? new Date().toISOString();
  const presetId = input.id ?? randomUUID();
  const scope = trustPresetScope(input);
  const bundleVersion = now;
  const policyBundleKey = `bundle_trust_${presetId}`;
  const cedarPolicyId = `trust.${presetId.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_upsert_tool_trust_preset",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({
      toolPattern: input.toolPattern,
      riskLevel: input.riskLevel,
      decision: input.decision,
      expiresAt: input.expiresAt
    }),
    input: {
      scope,
      roleScope: input.roleScope,
      actorId: input.targetActorId,
      surface: input.surface,
      sessionId: input.sessionId,
      toolPattern: input.toolPattern,
      riskLevel: input.riskLevel,
      decision: input.decision,
      reason: input.reason,
      expiresAt: input.expiresAt
    }
  });
  const draftPreset: ToolTrustPreset = {
    id: presetId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    roleScope: input.roleScope,
    actorId: input.targetActorId,
    surface: input.surface,
    sessionId: input.sessionId,
    toolPattern: input.toolPattern,
    riskLevel: input.riskLevel,
    decision: input.decision,
    reason: input.reason,
    expiresAt: input.expiresAt,
    createdBy: input.actorId,
    createdAt: now,
    updatedAt: now,
    cedarPolicyId,
    policyBundleKey,
    policyBundleVersion: bundleVersion,
    policyBundleResourceVersionId: "" as UUID,
    receiptId: receipt.id,
    metadata: input.metadata
  };
  const policyBundle = toolTrustPresetToPolicyBundle(draftPreset);
  const { version } = createResourceVersion({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "policy-bundle",
    resourceId: presetId,
    resourceName: policyBundle.id,
    operation: "update",
    snapshot: {
      preset: draftPreset,
      policyBundle
    },
    changeSummary: `Upserted ${input.decision} trust preset for ${input.toolPattern}.`,
    sourceReceiptIds: [receipt.id]
  });
  const preset = { ...draftPreset, policyBundleResourceVersionId: version.id };
  version.snapshot = { preset, policyBundle };
  // The self-reference is part of the persisted snapshot. Hash only its final
  // shape; changing the snapshot after createResourceVersion left invalid history.
  version.contentHash = sha256({ resourceKind: version.resourceKind, resourceId: version.resourceId, resourceName: version.resourceName, snapshot: version.snapshot });
  return { preset, policyBundle, receipt, version };
}

export function toolTrustPresetApplies(input: ToolTrustPresetEvaluationInput): { applies: boolean; reason: string } {
  const { preset } = input;
  if (preset.workspaceId !== input.workspaceId) return { applies: false, reason: "workspace mismatch" };
  if (preset.projectId && preset.projectId !== input.projectId) return { applies: false, reason: "project mismatch" };
  if (preset.scope === "project" && !preset.projectId) return { applies: false, reason: "project mismatch" };
  if (preset.scope === "project" && (preset.projectId ?? undefined) !== (input.projectId ?? undefined)) {
    return { applies: false, reason: "project mismatch" };
  }
  if (preset.scope === "session" && preset.projectId && preset.projectId !== input.projectId) {
    return { applies: false, reason: "project mismatch" };
  }
  if (preset.actorId && preset.actorId !== input.actorId) return { applies: false, reason: "actor mismatch" };
  if (preset.roleScope && preset.roleScope !== input.actorRole) return { applies: false, reason: "role mismatch" };
  if (preset.surface && preset.surface !== input.surface) return { applies: false, reason: "surface mismatch" };
  if (preset.sessionId && preset.sessionId !== input.sessionId) return { applies: false, reason: "session mismatch" };
  // Imported or replayed presets can bypass creation validation. Missing risk
  // must never broaden a permit; risk-agnostic restrictions remain applicable.
  if (preset.decision === "always_allow" && !preset.riskLevel) {
    return { applies: false, reason: "missing preset risk" };
  }
  if (preset.riskLevel && preset.riskLevel !== input.tool.riskLevel) return { applies: false, reason: "risk mismatch" };
  const nowMs = (input.now ?? new Date()).getTime();
  // An unknowable clock cannot establish a permit's lifetime, even without an expiry.
  // Restrictions remain applicable until a valid clock can establish that they expired.
  if (!Number.isFinite(nowMs) && preset.decision === "always_allow") {
    return { applies: false, reason: "invalid preset clock" };
  }
  if (preset.expiresAt) {
    const expiresMs = isoInstantToEpochMs(preset.expiresAt);
    if (expiresMs === null) {
      // Invalid stored expiry must neither grant trust nor discard a restriction.
      if (preset.decision === "always_allow") return { applies: false, reason: "invalid preset expiry" };
    } else if (Number.isFinite(nowMs) && expiresMs <= nowMs) {
      return { applies: false, reason: "preset expired" };
    }
  }
  const pattern = preset.toolPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  if (!new RegExp(`^${pattern}$`).test(input.tool.name)) return { applies: false, reason: "tool pattern mismatch" };
  return { applies: true, reason: "trust preset applies" };
}

export function applicableToolTrustPresetRules(input: EffectiveToolTrustPolicyBundleInput): PolicyRule[] {
  const controlVerb = isGovernanceMutatingHubTool(input.tool.name);
  return input.dataset.toolTrustPresets
    .filter((preset) =>
      !(controlVerb && preset.decision === "always_allow") &&
      toolTrustPresetApplies({
        preset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        surface: input.surface,
        sessionId: input.sessionId,
        tool: input.tool
      }).applies
    )
    .flatMap((preset) =>
      toolTrustPresetToPolicyBundle(preset).rules.filter((rule) => rule.metadata?.trustPresetId === preset.id)
    );
}

export function effectiveToolTrustPolicyBundle(input: EffectiveToolTrustPolicyBundleInput): PolicyBundle | undefined {
  const trustRules = applicableToolTrustPresetRules(input);
  if (trustRules.length === 0) return undefined;
  const defaultBundle = createDefaultPolicyBundle();
  return {
    ...defaultBundle,
    id: "bundle_effective_tool_trust",
    version: trustRules.map((rule) => String(rule.metadata?.trustPresetId ?? rule.id)).sort().join(":"),
    description: "Default policy bundle with applicable tool trust preset rules.",
    rules: [...defaultBundle.rules, ...trustRules]
  };
}

export function evaluateToolTrustPreset(input: ToolTrustPresetEvaluationInput): ToolTrustPresetEvaluationResult {
  const applicability = toolTrustPresetApplies(input);
  if (!applicability.applies) return applicability;
  const policyBundle = input.policyBundle ?? toolTrustPresetToPolicyBundle(input.preset);
  const policy = evaluateToolPolicy({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    actorRole: input.actorRole,
    surface: input.surface,
    tool: input.tool,
    bundle: policyBundle
  });
  return {
    applies: true,
    reason: applicability.reason,
    decision: policy.decision,
    policy
  };
}

export interface ScopedToolPolicyInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /** Already resolved from the authenticated principal; never a request role claim. */
  actorRole?: SeatRole;
  actorSeatId?: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  tool: ToolCatalogEntry;
  /** Inspector-owned facts, not arbitrary tool input or cached context. */
  context: NonNullable<PolicyEvaluationInput["context"]>;
  /** Only the caller's current validated approval admission can supply this fact. */
  approvalPresent?: boolean;
  engine?: PolicyEngine;
}

export interface ScopedToolPolicyEvaluation {
  policy: PolicyEvaluationResult;
  evaluationInput: PolicyEvaluationInput;
  authoredRuleIds: string[];
}

/**
 * One raw policy composition for governed execution, catalog hooks and synthetic
 * host-read hooks. Posture belongs to the caller: active scoped YOLO makes policy
 * recommendations advisory; a hook applies its independently configured advisory contract.
 */
export function evaluateScopedToolPolicy(input: ScopedToolPolicyInput): ScopedToolPolicyEvaluation {
  const bundle = effectiveToolTrustPolicyBundle(input);
  const ownerCapability = ownerLevelCapabilityForTool(input.tool.name);
  const evaluationInput: PolicyEvaluationInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    actorRole: input.actorRole,
    actorSeatId: input.actorSeatId,
    surface: input.surface,
    resource: toolToPolicyResource(input.tool),
    actionFamily: "execute",
    approvalPresent: Boolean(input.approvalPresent),
    ownerLevelAction: ownerCapability !== undefined,
    ownerElevationGranted: ownerCapability
      ? actorHasElevationCapability(input.dataset, input.workspaceId, input.actorId, ownerCapability)
      : undefined,
    bundle,
    context: input.context
  };
  const authoredDenyOverride = authoredOverlayForScope({
    dataset: input.dataset, request: evaluationInput, engine: input.engine
  });
  let policy = evaluateToolPolicy({
    ...evaluationInput,
    tool: input.tool,
    ownerAlwaysApprove: ownerAlwaysApproveForTool(input.tool.name),
    engine: input.engine,
    authoredDenyOverride
  });
  const authored = authoredDenyOverride?.lastResult()?.authored;
  if (authored && policy.explanation) {
    policy = {
      ...policy,
      explanation: {
        ...policy.explanation,
        contributions: policy.explanation.contributions.map((contribution) => contribution.source === "authored_policy"
          ? {
              source: "authored_policy",
              decision: authored.decision,
              basis: authored.basis ?? "policy_result",
              bundleId: authored.bundleId,
              bundleVersion: authored.bundleVersion,
              matchedRuleIds: authored.bindingRuleIds ?? authored.matchedRuleIds
            }
          : contribution)
      }
    };
  }
  return { policy, evaluationInput, authoredRuleIds: authored?.matchedRuleIds ?? [] };
}
