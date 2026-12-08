import "../src/policy-cedar.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { authoredBundleRecord, authoredRuleRecord } from "../src/policy-authoring.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import { registerMcpConnectionAdapter } from "../src/extensions/mcp-connections.js";
import type { ApprovalRequest, HubDataset, McpConnection } from "../src/types.js";

const PROVIDER_TOOL_NAME = "echo.policy_reeval";
const PROVISIONAL_TOOL_NAME = "mcp.echo_policy_reeval";

function scope() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_policy_reeval"
  };
}

function connection(id: string, name: string): McpConnection {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    ownerId: "user_avenox",
    name,
    transport: "http",
    endpoint: "https://mcp.example.test",
    credentialRef: `vault://test/${id}`,
    enabled: true,
    createdAt: "2026-08-07T00:00:00.000Z"
  };
}

function installAuthoredPolicy(input: {
  dataset: HubDataset;
  caseId: string;
  deniedToolName?: string;
}) {
  const bundle = authoredBundleRecord({
    id: `bundle_policy_reeval_${input.caseId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    bundleKey: `policy-reeval-${input.caseId}`
  });
  input.dataset.policyBundles.push(bundle);
  input.dataset.policyRules.push(
    authoredRuleRecord({
      id: `rule_policy_reeval_${input.caseId}_execute`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      bundleId: bundle.id,
      ruleKey: `authored.policy_reeval.${input.caseId}.execute`,
      effect: "permit",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"execute", resource);'
    }),
    authoredRuleRecord({
      id: `rule_policy_reeval_${input.caseId}_without_approval`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      bundleId: bundle.id,
      ruleKey: `authored.policy_reeval.${input.caseId}.execute_without_approval`,
      effect: "permit",
      resourceKind: "Tool",
      actionFamily: "execute_without_approval",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"execute_without_approval", resource);'
    })
  );
  if (!input.deniedToolName) return undefined;
  const deny = authoredRuleRecord({
    id: `rule_policy_reeval_${input.caseId}_deny`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    bundleId: bundle.id,
    ruleKey: `authored.policy_reeval.${input.caseId}.deny_resolved`,
    effect: "forbid",
    resourceKind: "Tool",
    actionFamily: "execute",
    cedarPolicy: [
      'forbid(principal, action == Vegrun::Action::"execute", resource)',
      `when { resource == Vegrun::Tool::"${input.deniedToolName}" };`
    ].join("\n")
  });
  input.dataset.policyRules.push(deny);
  return deny;
}

function installAlwaysAllowTrust(dataset: HubDataset, caseId: string, toolPattern: string) {
  const plan = createToolTrustPreset({
    dataset,
    id: `trust_policy_reeval_${caseId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    actorRole: "owner",
    surface: "codex",
    sessionId: "session_policy_reeval",
    toolPattern,
    riskLevel: "external",
    decision: "always_allow",
    reason: `Policy re-evaluation ${caseId} fixture.`,
    expiresAt: "2099-01-01T00:00:00.000Z",
    adminOwnerConfirmation: true,
    now: "2026-08-07T00:00:00.000Z"
  });
  dataset.toolTrustPresets.push(plan.preset);
}

function fixture(caseId: string) {
  const dataset = createDemoDataset();
  const first = connection(`mcp_policy_reeval_${caseId}_a`, `${caseId}-first`);
  const resolved = connection(`mcp_policy_reeval_${caseId}_b`, `${caseId}-resolved`);
  dataset.mcpConnections = [first, resolved];
  const resolvedToolName = `${resolved.name}.echo_policy_reeval`;
  const calls = { listTools: [] as string[], callTool: [] as string[] };
  registerMcpConnectionAdapter({
    listTools: async ({ connection: candidate }) => {
      calls.listTools.push(candidate.id);
      return {
        tools: candidate.id === resolved.id
          ? [{ name: PROVIDER_TOOL_NAME, inputSchema: { type: "object", properties: {} } }]
          : [{ name: "other.tool", inputSchema: { type: "object", properties: {} } }]
      };
    },
    callTool: async ({ connection: candidate }) => {
      calls.callTool.push(candidate.id);
      return { ok: true, connectionId: candidate.id };
    }
  });
  return { dataset, resolved, resolvedToolName, calls };
}

function approve(store: InMemoryHubStore, approval: ApprovalRequest | undefined) {
  if (!approval) throw new Error("missing generated approval");
  store.decideApproval({
    ...scope(),
    approvalId: approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "Approve provisional provider policy fixture.",
    ownerOverride: true
  });
  return approval.id;
}

// Repeated calls in approval/identity cases opt into clean inspection to reach their gate.
// Every other case uses all default inspectors; a preset cannot waive a repetition finding.
function invoke(store: InMemoryHubStore, approvalId?: string, idempotencyKey?: string, runId?: string, cleanInspection = false) {
  return invokeToolThroughHub({
    store,
    ...scope(),
    providerToolName: PROVIDER_TOOL_NAME,
    toolInput: {},
    enrichment: false,
    inspection: cleanInspection ? {
      inspectorKinds: ["credential_exposure", "egress", "destructive_shell", "prompt_injection"]
    } : undefined,
    approvalId,
    idempotencyKey,
    runId
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  registerMcpConnectionAdapter(undefined);
});

describe("resolved provider policy re-evaluation", () => {
  it("keeps a repetition approval finding binding on the resolved always_allow identity", async () => {
    const { dataset, resolvedToolName, calls } = fixture("repetition");
    installAuthoredPolicy({ dataset, caseId: "repetition" });
    installAlwaysAllowTrust(dataset, "repetition", resolvedToolName);
    const store = new InMemoryHubStore(dataset);
    const requested = await invoke(store);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);

    const result = await invoke(store, approvalId);

    expect(result.inspection.summary.hasRepetition).toBe(true);
    expect(result.inspection.summary.recommendedAction).toBe("needs_approval");
    expect(result.decision).toBe("needs_approval");
    expect(result.approval?.toolName).toBe(resolvedToolName);
    expect(calls.callTool).toEqual([]);
    expect(store.snapshot().approvals.find((approval) => approval.id === approvalId)?.consumedReceiptId)
      .toBeUndefined();
  });

  it("blocks an authored exact resolved-connection deny after a provisional plain allow", async () => {
    const { dataset, resolvedToolName, calls } = fixture("plain_allow");
    const deny = installAuthoredPolicy({ dataset, caseId: "plain_allow", deniedToolName: resolvedToolName });
    installAlwaysAllowTrust(dataset, "plain_allow", PROVISIONAL_TOOL_NAME);
    const store = new InMemoryHubStore(dataset);

    const result = await invoke(store);

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "resolved_identity_policy_denied",
      targetToolName: resolvedToolName,
      policyDecision: "block",
      authoredRuleIds: [deny?.ruleKey]
    });
    expect(result.receipt.metadata?.toolInvocationAttemptId).toEqual(expect.any(String));
    expect(calls.callTool).toEqual([]);
  });

  it("blocks the resolved exact-connection deny after a provisional approval without consuming it", async () => {
    const { dataset, resolvedToolName, calls } = fixture("preapproved");
    const deny = installAuthoredPolicy({ dataset, caseId: "preapproved", deniedToolName: resolvedToolName });
    const store = new InMemoryHubStore(dataset);
    const requested = await invoke(store);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);

    const result = await invoke(store, approvalId);

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "resolved_identity_policy_denied",
      targetToolName: resolvedToolName,
      authoredRuleIds: [deny?.ruleKey]
    });
    expect(result.receipt.metadata).toMatchObject({
      resolvedIdentityPolicyReevaluation: true,
      provisionalTargetToolName: PROVISIONAL_TOOL_NAME,
      provisionalPolicyDecision: "needs_approval",
      resolvedIdentityPolicyDecision: "block"
    });
    // Nothing executed, so the human grant must survive intact and stay reusable.
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approval?.status).toBe("approved");
    expect(approval?.consumedReceiptId).toBeUndefined();
    expect(approval?.consumptionReservationId).toBeUndefined();
    expect(calls.callTool).toEqual([]);
  });

  it("consumes the admitting approval exactly once when the resolved identity is auto-allowed", async () => {
    const { dataset, resolved, resolvedToolName, calls } = fixture("admit_once");
    installAuthoredPolicy({ dataset, caseId: "admit_once" });
    installAlwaysAllowTrust(dataset, "admit_once", resolvedToolName);
    const store = new InMemoryHubStore(dataset);

    const requested = await invoke(store);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval?.toolName).toBe(PROVISIONAL_TOOL_NAME);
    const approvalId = approve(store, requested.approval);

    const executed = await invoke(store, approvalId, undefined, undefined, true);

    expect(executed.decision).toBe("executed");
    expect(executed.reason).toMatch(/after approval consumption/);
    expect(calls.callTool).toEqual([resolved.id]);
    expect(executed.receipt.metadata).toMatchObject({
      finalizationStage: "final",
      targetToolName: resolvedToolName
    });
    // The approval that admitted this call past the PROVISIONAL gate is claimed and finalized by
    // the final receipt even though the RESOLVED identity needed no approval of its own.
    const consumed = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(consumed?.consumedReceiptId).toBe(executed.receipt.id);
    expect(consumed?.consumptionReservationId).toBe(executed.receipt.id);
    expect(consumed?.consumedAt).toEqual(expect.any(String));

    const replay = await invoke(store, approvalId, undefined, undefined, true);

    expect(replay.decision).toBe("needs_approval");
    expect(replay.receipt.metadata?.approvalValidation).toMatch(/already been consumed/);
    expect(replay.approval?.id).not.toBe(approvalId);
    // Hard invariant: one human approval buys exactly one execution.
    expect(calls.callTool).toEqual([resolved.id]);
  });

  it("records both policy decisions and keeps the caller's bare idempotency key on the final receipt", async () => {
    const { dataset, resolvedToolName } = fixture("evidence");
    installAuthoredPolicy({ dataset, caseId: "evidence" });
    installAlwaysAllowTrust(dataset, "evidence", resolvedToolName);
    const store = new InMemoryHubStore(dataset);
    const idempotencyKey = "policy-reeval-evidence-key";

    const requested = await invoke(store, undefined, idempotencyKey);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);

    const executed = await invoke(store, approvalId, idempotencyKey, undefined, true);

    expect(executed.decision).toBe("executed");
    expect(executed.receipt.metadata).toMatchObject({
      resolvedIdentityPolicyReevaluation: true,
      provisionalTargetToolName: PROVISIONAL_TOOL_NAME,
      provisionalPolicyDecision: "needs_approval",
      resolvedIdentityPolicyDecision: "allow",
      targetToolName: resolvedToolName
    });
    // F3: the resolved-identity qualifier scopes the APPROVAL round-trip only. The execution record
    // stays addressable by exactly the key the caller passed, so an idempotent retry finds it.
    expect(executed.receipt.idempotencyKey).toBe(idempotencyKey);
    expect(store.snapshot().receipts.filter((receipt) => receipt.idempotencyKey === idempotencyKey)).toHaveLength(1);
  });

  it("blocks the concurrency loser when the admitting approval was already claimed elsewhere", async () => {
    const { dataset, resolvedToolName, calls } = fixture("claim_race");
    installAuthoredPolicy({ dataset, caseId: "claim_race" });
    installAlwaysAllowTrust(dataset, "claim_race", resolvedToolName);
    const store = new InMemoryHubStore(dataset);

    const requested = await invoke(store);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);
    // A reusable grant passes gate-1 validation even once claimed, so this reaches the
    // resolved-identity claim and models the invocation that LOSES the race for it.
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    if (!approval) throw new Error("missing approved fixture approval");
    approval.reusable = true;
    if (!store.consumeApproval(approvalId, "receipt_claimed_by_the_winner")) {
      throw new Error("expected the first claim to succeed");
    }

    const result = await invoke(store, approvalId, undefined, undefined, true);

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/already been reserved or consumed/);
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "resolved_identity_approval_unavailable",
      targetToolName: resolvedToolName,
      resolvedIdentityPolicyDecision: "allow",
      provisionalPolicyDecision: "needs_approval"
    });
    // No side effect, no final receipt, and the winner's claim is left exactly as it was.
    expect(calls.callTool).toEqual([]);
    const after = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(after?.consumedReceiptId).toBe("receipt_claimed_by_the_winner");
    expect(after?.consumptionReservationId).toBe("receipt_claimed_by_the_winner");
    expect(store.snapshot().receipts.filter((receipt) => receipt.metadata?.finalizationStage === "final")).toHaveLength(0);
  });

  it("re-checks the auto-approval budget against the resolved identity that made the call gated", async () => {
    const { dataset, resolvedToolName, calls } = fixture("budget");
    installAuthoredPolicy({ dataset, caseId: "budget" });
    // Provisional identity is auto-allowed; only the RESOLVED identity needs approval, so the first
    // budget check never counted an approval against the cap.
    installAlwaysAllowTrust(dataset, "budget", PROVISIONAL_TOOL_NAME);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...scope(), sessionBudget: { maxApprovalsAutoConsumed: 0 } }).run;

    const requested = await invoke(store, undefined, undefined, run.id);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval?.toolName).toBe(resolvedToolName);
    const approvalId = approve(store, requested.approval);

    const result = await invoke(store, approvalId, undefined, run.id, true);

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "resolved_identity_budget_exhausted",
      blockCode: "budget_exhausted"
    });
    // HARD INVARIANT: the cap blocks BEFORE the grant is claimed and before any side effect, and
    // the spend ledger is never overdrawn behind the check's back.
    expect(calls.callTool).toEqual([]);
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approval?.status).toBe("approved");
    expect(approval?.consumedReceiptId).toBeUndefined();
    expect(store.snapshot().runs.find((item) => item.id === run.id)?.sessionBudgetSpend?.approvalsAutoConsumed ?? 0).toBe(0);
  });

  it("keeps an explicit resolved deny binding under an advisory always-allow posture", async () => {
    const { dataset, resolvedToolName, calls } = fixture("advisory");
    const deny = installAuthoredPolicy({ dataset, caseId: "advisory", deniedToolName: resolvedToolName });
    installAlwaysAllowTrust(dataset, "advisory", "*");
    const store = new InMemoryHubStore(dataset);

    const result = await invoke(store);

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata).toMatchObject({
      targetToolName: resolvedToolName,
      policyDecision: "block",
      authoredRuleIds: [deny?.ruleKey]
    });
    expect(calls.callTool).toEqual([]);
  });

  it("executes a provisional-allow to resolved-allow path once with one coherent final receipt", async () => {
    const { dataset, resolved, resolvedToolName, calls } = fixture("allow_allow");
    installAuthoredPolicy({ dataset, caseId: "allow_allow" });
    installAlwaysAllowTrust(dataset, "allow_allow", "*");
    const store = new InMemoryHubStore(dataset);

    const result = await invoke(store);

    expect(result.decision).toBe("executed");
    expect(calls.callTool).toEqual([resolved.id]);
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "final",
      targetToolName: resolvedToolName,
      toolInvocationAttemptId: expect.any(String)
    });
    const invocationId = result.receipt.metadata?.invocationId;
    const receipts = store.snapshot().receipts.filter((receipt) => receipt.metadata?.invocationId === invocationId);
    expect(receipts.filter((receipt) => receipt.metadata?.attemptStage === "before_execution")).toHaveLength(1);
    expect(receipts.filter((receipt) => receipt.metadata?.finalizationStage === "final")).toHaveLength(1);
  });

  it("requests approval for the resolved identity when only the provisional identity was auto-allowed", async () => {
    const { dataset, resolvedToolName, calls } = fixture("resolved_approval");
    installAuthoredPolicy({ dataset, caseId: "resolved_approval" });
    installAlwaysAllowTrust(dataset, "resolved_approval", PROVISIONAL_TOOL_NAME);
    const store = new InMemoryHubStore(dataset);

    const result = await invoke(store);

    expect(result.decision).toBe("needs_approval");
    expect(result.approval).toMatchObject({ toolName: resolvedToolName, status: "pending" });
    expect(result.receipt.metadata).toMatchObject({
      targetToolName: resolvedToolName,
      toolInvocationAttemptId: expect.any(String)
    });
    expect(calls.callTool).toEqual([]);
  });
});

// A-TROUTER-3 pins: approval exactly-once (F1), evidence completeness (F2) and key aliasing (F3) at
// the edges of the deferred-passthrough identity re-resolution phase, green before that phase moved.
describe("deferred passthrough identity re-resolution invariants", () => {
  it("never claims the provisional grant when post-gate discovery fails, and records only the provisional identity", async () => {
    const { dataset, calls } = fixture("discovery_failure");
    installAuthoredPolicy({ dataset, caseId: "discovery_failure" });
    const store = new InMemoryHubStore(dataset);
    const requested = await invoke(store);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval?.toolName).toBe(PROVISIONAL_TOOL_NAME);
    const approvalId = approve(store, requested.approval);
    registerMcpConnectionAdapter({
      listTools: async ({ connection: candidate }) => {
        calls.listTools.push(candidate.id);
        throw new Error("provider discovery unavailable");
      },
      callTool: async ({ connection: candidate }) => {
        calls.callTool.push(candidate.id);
        return { ok: true };
      }
    });

    const result = await invoke(store, approvalId, undefined, undefined, true);

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("connect_provider");
    expect(result.output).toMatchObject({ code: "mcp_schema_discovery_failed" });
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "schema_discovery_failed",
      targetToolName: PROVISIONAL_TOOL_NAME,
      toolInvocationAttemptId: expect.any(String)
    });
    // F2 coverage boundary: discovery failed BEFORE the second verdict existed.
    expect(result.receipt.metadata).not.toHaveProperty("resolvedIdentityPolicyReevaluation");
    expect(calls.listTools.length).toBeGreaterThan(0);
    expect(calls.callTool).toEqual([]);
    // F1: the provisional gate validated the grant without claiming it, so it survives intact.
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approval?.status).toBe("approved");
    expect(approval?.consumedReceiptId).toBeUndefined();
    expect(approval?.consumptionReservationId).toBeUndefined();
  });

  it("qualifies only the resolved approval round-trip key and finalizes its resume under that distinct key", async () => {
    const { dataset, resolved, resolvedToolName, calls } = fixture("f3_gated");
    installAuthoredPolicy({ dataset, caseId: "f3_gated" });
    // Provisionally auto-allowed, so only the RESOLVED identity demands an approval of its own.
    installAlwaysAllowTrust(dataset, "f3_gated", PROVISIONAL_TOOL_NAME);
    const store = new InMemoryHubStore(dataset);
    const idempotencyKey = "policy-reeval-f3-gated-key";

    const requested = await invoke(store, undefined, idempotencyKey);

    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval?.toolName).toBe(resolvedToolName);
    const resolvedTool = requested.plan?.tool;
    if (!resolvedTool || !requested.resumeHandle) throw new Error("missing resolved tool plan or resume handle");
    const qualifiedKey = `${idempotencyKey}:resolved-identity:${sha256({ id: resolvedTool.id, name: resolvedTool.name }).slice(0, 24)}`;
    // The gate receipt answers to the QUALIFIED key, so it can never alias the provisional request.
    expect(requested.receipt.idempotencyKey).toBe(`${qualifiedKey}:gate`);
    expect(requested.receipt.metadata).toMatchObject({
      resolvedIdentityPolicyReevaluation: true,
      provisionalPolicyDecision: "allow",
      resolvedIdentityPolicyDecision: "needs_approval",
      toolInvocationAttemptId: expect.any(String)
    });
    // The qualifier is local to the approval round-trip: the pre-discovery attempt is keyed off the
    // caller's bare key (its own `:attempt` phase suffix), not the qualified one.
    const attempt = store.snapshot().receipts.find((receipt) => receipt.id === requested.receipt.metadata?.toolInvocationAttemptId);
    expect(attempt?.idempotencyKey).toBe(`${idempotencyKey}:attempt`);
    approve(store, requested.approval);

    const resumed = await invokeToolThroughHub({ store, ...scope(), resumeHandle: requested.resumeHandle });

    expect(resumed.status).toBe("resumed");
    if (resumed.status !== "resumed") throw new Error(resumed.reason);
    expect(resumed.decision).toBe("executed");
    expect(calls.callTool).toEqual([resolved.id]);
    // The sealed replay finalizes under the distinct, deterministic qualified key, never the bare one.
    expect(resumed.receipt.idempotencyKey).toBe(qualifiedKey);
    expect(store.snapshot().receipts.some((receipt) => receipt.idempotencyKey === idempotencyKey && receipt.status === "executed")).toBe(false);
    expect(store.snapshot().approvals.find((item) => item.id === requested.approval?.id)?.consumedReceiptId).toBe(resumed.receipt.id);
  });

  // Contract: after resolved-identity discovery requires approval, the pre-discovery attempt owns
  // the caller's bare key. A direct retry must stay fail-closed; the sealed resume handle is the
  // only route that can bind the approval to the resolved tool identity without reopening the call.
  it("fails a direct same-key retry closed after a resolved-identity approval request (resume is the route)", async () => {
    const { dataset, calls } = fixture("f3_direct_retry");
    installAuthoredPolicy({ dataset, caseId: "f3_direct_retry" });
    installAlwaysAllowTrust(dataset, "f3_direct_retry", PROVISIONAL_TOOL_NAME);
    const store = new InMemoryHubStore(dataset);
    const idempotencyKey = "policy-reeval-f3-direct-retry-key";
    const requested = await invoke(store, undefined, idempotencyKey);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);

    await expect(invoke(store, approvalId, idempotencyKey, undefined, true))
      .rejects.toThrow(/already has an in-flight or unresolved attempt.*resume handle/);
    expect(calls.callTool).toEqual([]);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBeUndefined();
  });
  it("charges the admitting approval to the run budget when the resolved identity is auto-allowed (F1 latch)", async () => {
    const { dataset, resolved, resolvedToolName, calls } = fixture("f1_budget");
    installAuthoredPolicy({ dataset, caseId: "f1_budget" });
    installAlwaysAllowTrust(dataset, "f1_budget", resolvedToolName);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...scope(), sessionBudget: { maxApprovalsAutoConsumed: 5 } }).run;

    const requested = await invoke(store, undefined, undefined, run.id);
    expect(requested.decision).toBe("needs_approval");
    const approvalId = approve(store, requested.approval);

    const executed = await invoke(store, approvalId, undefined, run.id, true);

    expect(executed.decision).toBe("executed");
    expect(executed.receipt.metadata).toMatchObject({
      provisionalPolicyDecision: "needs_approval",
      resolvedIdentityPolicyDecision: "allow"
    });
    expect(calls.callTool).toEqual([resolved.id]);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
    // The latch, not the last verdict, decides the spend: the approval that admitted the call counts.
    expect(store.snapshot().runs.find((item) => item.id === run.id)?.sessionBudgetSpend?.approvalsAutoConsumed).toBe(1);
  });
});
