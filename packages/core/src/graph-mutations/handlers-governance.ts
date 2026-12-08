import { randomUUID } from "node:crypto";
import { compareIsoInstants } from "../iso-instant.js";
import { resolveActorAccess } from "../access.js";
import { buildGraphLayoutSnapshot, graphLayoutResourceId, type GraphNodePosition } from "../graph-layout.js";
import { GraphMutationAccessError, GraphMutationValidationError } from "./errors.js";
import { defaultCedarPolicyEngine } from "../policy-cedar.js";
import { createReceipt, sha256 } from "../receipt.js";
import type { PolicyActionFamily, PolicyEffect, PolicyResourceKind } from "../policy.js";
import type { InMemoryHubStore } from "../store.js";
import type { UUID } from "../types.js";
import { param, safeParams, storeInput, type GraphMutationHandler } from "./shared.js";

const POLICY_RULE_GRAPH_DRAFT_METADATA = {
  lifecycleStage: "graph_draft",
  enforcementStatus: "draft",
  simulationOnly: true,
  activePolicyBundleBinding: "draft_bundle_not_active",
  enforcedByActiveCedarBundle: false,
  enforcementSummary: "Bound to a workspace draft bundle; not enforced until an owner/admin explicitly activates that non-empty bundle."
} as const;

const POLICY_RESOURCE_KINDS = new Set<PolicyResourceKind | "*">([
  "Tool",
  "Memory",
  "Skill",
  "Receipt",
  "ContextSource",
  "Document",
  "*"
]);
const POLICY_ACTION_FAMILIES = new Set<PolicyActionFamily | "*">([
  "execute",
  "execute_without_approval",
  "read",
  "write",
  "delete",
  "policy_change",
  "approval",
  "execution",
  "*"
]);

function policyRuleKey(name: string): string {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
  return normalized ? `graph.${normalized}` : `graph.${randomUUID()}`;
}

function policyEffectFromCedar(policyText: string): PolicyEffect | undefined {
  const match = /\b(permit|forbid)\s*\(/.exec(policyText);
  return match?.[1] as PolicyEffect | undefined;
}

// Operator first-run wizard progress (PRD operator-activation-loop E3). Advancing a setup
// step rides the SAME governed envelope as every other web write, so a receipt +
// resource_version persist for each milestone the operator completes (E3.A1 invariant: state
// lives in the ledger, never client memory). Not governance-gated — the operator records
// their own onboarding; validation (unknown step / required-step-skip) throws in core.
export const handleAdvanceSetupStep: GraphMutationHandler = (store, input, scope) => {
  const result = store.advanceWorkspaceSetupStep(storeInput<"advanceWorkspaceSetupStep">(scope, input));
  const step = result.record;
  return {
    receipt: result.receipt,
    applied: Boolean(step),
    resourceKind: "workspace-setup-step",
    resourceId: step.id,
    resourceName: `Setup step ${step.stepKey}`,
    snapshot: {
      stepKey: step.stepKey,
      status: step.status,
      position: step.position,
      completedAt: step.completedAt,
      receiptId: step.receiptId
    },
    eventType: "workflow_state_changed",
    eventTitle: `Setup step ${step.stepKey} → ${step.status}`
  };
};

export const handleBindAgentToSeat: GraphMutationHandler = (store, input, scope) => {
  const result = store.bindAgentToSeat({ ...scope, ...safeParams(input) } as Parameters<InMemoryHubStore["bindAgentToSeat"]>[0]);
  return {
    receipt: result.receipt,
    applied: true,
    resourceKind: "agent-registration",
    resourceId: result.registration.id,
    resourceName: `registration ${result.registration.id}`,
    snapshot: { actorId: result.registration.actorId, seatProfileId: result.registration.seatProfileId, status: result.registration.status },
    eventType: "agent_presence_changed",
    eventTitle: `Bound agent to seat`
  };
};

export const handleRevokeAgentRegistration: GraphMutationHandler = (store, input) => {
  const { workspaceId, actorId } = input;
  // revokeAgentRegistration has no projectId; keep its canonical scope explicit.
  const result = store.revokeAgentRegistration(storeInput<"revokeAgentRegistration">({
    dataset: store.snapshot(),
    workspaceId,
    actorId
  }, input));
  return {
    receipt: result.receipt,
    applied: true,
    resourceKind: "agent-registration",
    resourceId: result.registration.id,
    resourceName: `registration ${result.registration.id}`,
    snapshot: { status: result.registration.status, revokedAt: result.registration.revokedAt },
    eventType: "agent_presence_changed",
    eventTitle: `Revoked agent registration`
  };
};

export const handleGrantResourceShare: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  // Thread the envelope's canonical actor/project so the share is attributed to the
  // authenticated actor (same actor that keys the version + event). Reserved params
  // cannot override the envelope's identity or scope.
  const result = store.grantResourceShare({ workspaceId, projectId, actorId, ...safeParams(input) } as Parameters<InMemoryHubStore["grantResourceShare"]>[0]);
  return {
    receipt: result.receipt,
    applied: true,
    resourceKind: "workflow-state",
    resourceId: result.grant.id,
    resourceName: `${result.grant.resourceKind} share`,
    snapshot: { resourceKind: result.grant.resourceKind, permission: result.grant.permission, status: result.grant.status },
    eventType: "workflow_state_changed",
    eventTitle: `Granted ${result.grant.permission} share`
  };
};

export const handlePromoteResource: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  // Unlike bind/grant (which throw on denial), promoteResource returns normally for a
  // blocked or needs-approval decision (receipt written, no marking applied). Gate the
  // envelope on the actual decision so a non-applied promotion does NOT mint a phantom
  // version + "Promoted X" event — governed state did not change (LG3 denied-path).
  const result = store.promoteResource({ workspaceId, projectId, actorId, ...safeParams(input) } as Parameters<InMemoryHubStore["promoteResource"]>[0]);
  const promotionApplied = result.promotion.policyDecision === "allow";
  return {
    receipt: result.receipt,
    applied: promotionApplied,
    decisionReason: promotionApplied ? undefined : result.promotion.reason,
    resourceKind: "workflow-state",
    resourceId: result.promotion.id,
    resourceName: `${result.promotion.resourceKind} promotion`,
    snapshot: { resourceKind: result.promotion.resourceKind, toAudience: result.promotion.toAudience, status: result.promotion.status },
    eventType: "workflow_state_changed",
    eventTitle: `Promoted ${result.promotion.resourceKind}`
  };
};

export const handleDecideApproval: GraphMutationHandler = (store, input, scope) => {
  const { workspaceId, projectId, actorId } = input;
  const access = resolveActorAccess(scope.dataset, workspaceId, actorId);
  if (!access.userId) throw new GraphMutationAccessError(input.mutationType, access.role);
  const result = store.decideApproval({
    workspaceId,
    projectId,
    actorId,
    approvalId: String(param(input, "approvalId") ?? input.target?.id ?? ""),
    decision: param<"approved" | "rejected">(input, "decision") ?? "approved",
    decidedBy: access.userId,
    reason: param<string>(input, "reason"),
    ownerOverride: param<boolean>(input, "ownerOverride")
  });
  return {
    receipt: result.receipt,
    applied: true,
    resourceKind: "workflow-state",
    resourceId: result.approval.id,
    resourceName: result.approval.toolName,
    snapshot: { status: result.approval.status, decidedBy: result.approval.decidedBy },
    eventType: "approval_decided",
    eventTitle: `Approval ${result.approval.status} for ${result.approval.toolName}`,
    // Without a `decision` key the war-room classifier finds nothing to classify on and a
    // DENIED approval renders at `info`, indistinguishable from a granted one. `rejected` is
    // one of the strings `classifyWarRoomExecutionLogLevel` already raises to `warn`;
    // `approved` matches no branch and stays `info`, which is correct.
    eventSafePayload: { decision: result.approval.status }
  };
};

export const handleUpsertPolicyRule: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  // The gate-node editor is a UI wrapper over Cedar validate/simulate (LG7). Reject an
  // invalid draft BEFORE any write, then persist BOTH the existing versioned graph
  // snapshot and a real policy_rules row in a workspace-global draft bundle. Draft is
  // deliberately inert: only the explicit owner/admin activation verb can make it law.
  const policyText = String(param(input, "policyText") ?? "");
  const validation = defaultCedarPolicyEngine.validateDraft(policyText);
  if (!validation.valid) {
    throw new GraphMutationValidationError("policy draft", validation.errors);
  }
  const ruleName = String(param(input, "name") ?? "policy rule");
  const requestedEffect = param<PolicyEffect>(input, "effect") ?? policyEffectFromCedar(policyText);
  if (requestedEffect !== "permit" && requestedEffect !== "forbid") {
    throw new GraphMutationValidationError("policy effect", ["Expected permit or forbid."]);
  }
  const declaredEffect = policyEffectFromCedar(policyText);
  if (declaredEffect && declaredEffect !== requestedEffect) {
    throw new GraphMutationValidationError("policy effect", [
      `Effect ${requestedEffect} conflicts with the Cedar ${declaredEffect} statement.`
    ]);
  }
  const resourceKind = String(param(input, "resourceKind") ?? "*") as PolicyResourceKind | "*";
  if (!POLICY_RESOURCE_KINDS.has(resourceKind)) {
    throw new GraphMutationValidationError("policy resource kind", [`Unknown resource kind ${resourceKind}.`]);
  }
  const actionFamily = String(param(input, "actionFamily") ?? "*") as PolicyActionFamily | "*";
  if (!POLICY_ACTION_FAMILIES.has(actionFamily)) {
    throw new GraphMutationValidationError("policy action family", [`Unknown action family ${actionFamily}.`]);
  }

  const now = input.now ?? new Date().toISOString();
  const dataset = store.snapshot();
  let bundle = dataset.policyBundles
    .filter((candidate) =>
      candidate.workspaceId === workspaceId &&
      candidate.scope === "global" &&
      !candidate.projectId &&
      candidate.status === "draft"
    )
    .sort((left, right) => compareIsoInstants(right.updatedAt, left.updatedAt))[0];
  const ruleKey = String(param(input, "ruleKey") ?? policyRuleKey(ruleName));
  const targetRule = input.target?.id
    ? dataset.policyRules.find((candidate) => candidate.id === input.target?.id)
    : undefined;
  if (targetRule && targetRule.bundleId !== bundle?.id) {
    throw new GraphMutationValidationError("policy rule", [
      "Active or archived rules are immutable; edit the workspace draft copy instead."
    ]);
  }
  const existingRule = targetRule ?? dataset.policyRules.find((candidate) =>
    candidate.bundleId === bundle?.id && candidate.ruleKey === ruleKey
  );
  const ruleId = existingRule?.id ?? (input.target?.id as UUID) ?? randomUUID();
  const bundleId = bundle?.id ?? randomUUID();
  const resourceName = `Graph draft policy rule: ${ruleName}`;
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_upsert_policy_rule",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ ruleId, bundleId, ruleKey, policyText, ...POLICY_RULE_GRAPH_DRAFT_METADATA }),
      input: { ruleId, bundleId, ruleKey, name: ruleName, effect: requestedEffect, resourceKind, actionFamily },
      safeSummary: {
        decision: "Saved the rule into a workspace draft policy bundle; it remains inert until explicit activation."
      },
      metadata: {
        resourceMode: "graph_draft",
        policyBundleId: bundleId,
        policyRuleId: ruleId,
        ...POLICY_RULE_GRAPH_DRAFT_METADATA
      }
    })
  );
  if (!bundle) {
    bundle = store.appendPolicyBundle({
      id: bundleId,
      workspaceId,
      scope: "global",
      bundleKey: "workspace-authored-policy",
      name: "Workspace authored policy",
      version: `draft-${now.replace(/\D/g, "")}`,
      namespace: "Vegrun",
      status: "draft",
      sourceReceiptId: receipt.id,
      createdBy: actorId,
      createdAt: now,
      updatedAt: now
    });
  }
  store.upsertPolicyRule({
    id: ruleId,
    workspaceId,
    scope: "global",
    bundleId: bundle.id,
    ruleKey,
    effect: requestedEffect,
    resourceKind,
    actionFamily,
    cedarPolicy: policyText,
    metadata: {
      ...(existingRule?.metadata ?? {}),
      name: ruleName,
      authoredBy: actorId,
      authoredVia: "web_graph"
    },
    createdAt: existingRule?.createdAt ?? now
  });
  return {
    receipt,
    applied: true,
    resourceKind: "workflow-state",
    resourceId: ruleId,
    resourceName,
    snapshot: {
      policyText,
      warnings: validation.warnings,
      name: ruleName,
      bundleId: bundle.id,
      ruleKey,
      effect: requestedEffect,
      resourceKind,
      actionFamily,
      ...POLICY_RULE_GRAPH_DRAFT_METADATA
    },
    changeSummary: `Saved graph policy rule ${ruleName} into workspace draft bundle ${bundle.bundleKey}; not enforced until explicit activation.`,
    eventType: "workflow_state_changed",
    eventTitle: `Saved graph draft policy rule ${ruleName} (activation required)`,
    eventSafePayload: {
      ruleId,
      bundleId: bundle.id,
      ruleKey,
      ruleName,
      resourceMode: "graph_draft",
      ...POLICY_RULE_GRAPH_DRAFT_METADATA
    }
  };
};

export const handleSaveLayout: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  // Authored layout is cosmetic (LG1/LG10): persist node positions as a workflow-state
  // version snapshot on a stable per-project lineage so undo rides the version chain.
  // It never enforces and never creates governed nodes — reconciliation is governed-wins.
  const positions = param<Record<string, GraphNodePosition>>(input, "positions") ?? {};
  const snapshot = buildGraphLayoutSnapshot(positions, input.now ? new Date(input.now) : undefined);
  // Per-user lineage (PRD "per user/scope"): the route injects the resolved ownerId so
  // each seat owns its own cosmetic layout and cannot overwrite another's.
  const resourceId = graphLayoutResourceId(projectId, param<string>(input, "ownerId"));
  const count = Object.keys(snapshot.positions).length;
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_save_graph_layout",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(snapshot),
      input: { nodeCount: count }
    })
  );
  return {
    receipt,
    applied: true,
    resourceKind: "workflow-state",
    resourceId,
    resourceName: `graph layout ${projectId}`,
    snapshot,
    eventType: "workflow_state_changed",
    eventTitle: `Saved graph layout (${count} node${count === 1 ? "" : "s"})`
  };
};
