import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveActorAccess } from "../src/access.js";
import { createDemoDataset } from "../src/fixtures.js";
import { classifyHarnessPreTool, harnessEnforcementConfig } from "../src/harness-enforcement.js";
import { evaluateHookEvent, findHarnessProfile } from "../src/harness.js";
import { authoredBundleRecord, authoredPolicyDecisionCache, authoredRuleRecord } from "../src/policy-authoring.js";
import { CedarPolicyEngine } from "../src/policy-cedar.js";
import type { PolicyDecision, PolicyEngine } from "../src/policy.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { inspectToolInvocation, inspectionPolicyContext } from "../src/tool-inspectors.js";
import { evaluateGovernedToolPolicy } from "../src/tool-router/governed-policy.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { createToolTrustPreset, evaluateScopedToolPolicy } from "../src/trust-presets.js";
import type { AgentSurface, HubDataset, ToolCatalogEntry, ToolTrustPresetDecision } from "../src/types.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-09T12:00:00.000Z"));
  authoredPolicyDecisionCache.invalidateAll();
});
afterEach(() => vi.useRealTimers());

function contextTool(dataset: HubDataset): ToolCatalogEntry {
  const tool = dataset.tools.find((candidate) => candidate.name === "hub.get_context");
  if (!tool) throw new Error("missing context tool fixture");
  return tool;
}

function preset(dataset: HubDataset, decision: ToolTrustPresetDecision, tool = contextTool(dataset)) {
  const plan = createToolTrustPreset({
    dataset, ...scope, surface: undefined, id: `composition_${decision}`, toolPattern: tool.name,
    riskLevel: tool.riskLevel, decision, reason: "Policy composition fixture.",
    adminOwnerConfirmation: true
  });
  dataset.toolTrustPresets.push(plan.preset);
  return plan.preset;
}

function authored(dataset: HubDataset, key: string, projectId: string | undefined, effect: "permit" | "forbid", applies = true) {
  const bundle = authoredBundleRecord({
    id: `composition_${key}`, workspaceId: scope.workspaceId, projectId, bundleKey: key
  });
  dataset.policyBundles.push(bundle);
  for (const action of ["execute", "execute_without_approval"] as const) {
    dataset.policyRules.push(authoredRuleRecord({
      id: `${key}_${action}`, workspaceId: scope.workspaceId, projectId, bundleId: bundle.id,
      ruleKey: `${key}.${action}`, effect, resourceKind: "Tool", actionFamily: action,
      cedarPolicy: `${effect}(principal, action == Vegrun::Action::"${action}", resource)${applies ? "" : ' when { resource == Vegrun::Tool::"other.tool" }'};`
    }));
  }
}

describe("shared policy composition on actual hook and invocation paths", () => {
  it.each(["allow", "needs_approval", "block"].flatMap((decision) =>
    [false, true].flatMap((yolo) => [
      { label: `array ${decision}`, invalid: [decision], yolo },
      { label: `boxed ${decision}`, invalid: new String(decision), yolo }
    ])
  ))("records malformed $label and enforces it only outside yolo (yolo=$yolo)", async ({ invalid, yolo }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    if (yolo) store.applyMode({ ...scope, mode: "yolo" });
    const engine = new CedarPolicyEngine();
    const malformedEngine: PolicyEngine = {
      evaluate: (input) => ({ ...engine.evaluate(input), decision: invalid as PolicyDecision,
        executeAllowed: false, executeWithoutApprovalAllowed: false }),
      explain: (input) => engine.explain(input),
      validateDraft: (text) => engine.validateDraft(text),
      simulate: (cases) => engine.simulate(cases)
    };
    const beforeDocuments = structuredClone(store.snapshot().documents);
    const beforeRevisions = structuredClone(store.snapshot().documentRevisions);
    const result = await invokeToolThroughHub({ store, ...scope, toolName: "hub.create_document",
      toolInput: { path: "notes/malformed-policy.md", title: "Malformed decision probe", content: "Written only under active yolo." },
      policyEngine: malformedEngine, enrichment: false });
    expect(result.decision).toBe(yolo ? "executed" : "blocked");
    expect(result.receipt.status).toBe(yolo ? "executed" : "blocked");
    expect(result.receipt.metadata?.policyExplanation).toMatchObject({
      binding: yolo ? "operating_mode" : "engine_failure",
      contributions: expect.arrayContaining([expect.objectContaining({ source: "engine_failure", decision: "block" })])
    });
    if (yolo) {
      expect(store.snapshot().documents).toHaveLength(beforeDocuments.length + 1);
      expect(store.snapshot().documentRevisions).toHaveLength(beforeRevisions.length + 1);
      expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    } else {
      expect(store.snapshot().documents).toEqual(beforeDocuments);
      expect(store.snapshot().documentRevisions).toEqual(beforeRevisions);
      expect(result.output).toMatchObject({ reason: expect.stringContaining("Invalid policy decision."),
        plan: { tool: { name: "hub.create_document" } } });
    }
    expect(result.approval).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_create_document")).toBe(yolo);
  });

  it.each(["codex", "claude-code"] as AgentSurface[])("retains raw binding-reason parity on %s", (surface) => {
    for (const kind of ["allow", "ask", "forbid", "inspector"] as const) {
      const dataset = createDemoDataset();
      const tool = contextTool(dataset);
      if (kind === "ask") preset(dataset, "ask_before");
      if (kind === "forbid") preset(dataset, "never_allow");
      const toolInput = { task: kind === "inspector" ? ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") : "fixture task" };
      const inspection = inspectToolInvocation({ dataset, ...scope, surface, toolName: tool.name, tool, toolInput, inputHash: sha256(toolInput) });
      const input = { dataset, ...scope, surface, tool, actorRole: resolveActorAccess(dataset, scope.workspaceId, scope.actorId).role, context: inspectionPolicyContext(inspection) };
      const raw = evaluateScopedToolPolicy(input);
      const governed = evaluateGovernedToolPolicy({ ...input, activeYolo: false });
      const hook = evaluateHookEvent(dataset, { ...scope, surface, eventName: "PreToolUse", toolName: tool.name, toolInput });
      expect(raw.policy.decision, kind).toBe(kind === "allow" ? "allow" : kind === "ask" ? "needs_approval" : "block");
      expect(governed.policy.explanation, kind).toEqual(raw.policy.explanation);
      expect(hook.decision, kind).toBe(raw.policy.decision);
      expect(hook.event.metadata?.policyExplanation, kind).toEqual(raw.policy.explanation);
      expect(JSON.stringify(raw.policy.explanation)).not.toContain("FAKE_TEST_TOKEN");
    }
  });

  it("records the same forbid while yolo makes hook and governed execution advisory", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ ...scope, mode: "yolo" });
    const dataset = store.snapshot();
    const deny = preset(dataset, "never_allow");
    const tool = contextTool(dataset);
    const toolInput = { task: "posture comparison" };
    const hookInput = { ...scope, eventName: "PreToolUse" as const, toolName: tool.name, toolInput };
    const hook = classifyHarnessPreTool(dataset, hookInput, harnessEnforcementConfig(findHarnessProfile(dataset, hookInput)));
    const invocation = await invokeToolThroughHub({ store, ...scope, toolName: tool.name, toolInput, enrichment: false });
    expect(hook.permission).toBe("allow");
    expect(invocation.decision).toBe("executed");
    expect(invocation.receipt.metadata?.policyExplanation).toMatchObject({
      binding: "operating_mode", contributions: [
        { source: "cedar", decision: "block", basis: "forbid", matchedRuleIds: [`${deny.cedarPolicyId}.execute_forbid`] },
        { source: "operating_mode", decision: "allow", basis: "yolo_policy_advisory" }
      ]
    });
    expect(hook.event?.metadata?.policyExplanation).toMatchObject({
      contributions: [{ source: "cedar", decision: "block", basis: "forbid", matchedRuleIds: [`${deny.cedarPolicyId}.execute_forbid`] }]
    });
    expect(invocation.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
  });

  it("names default-deny distinctly from a matching authored forbid, without changing selected-bundle precedence", () => {
    const dataset = createDemoDataset();
    authored(dataset, "workspace-deny", undefined, "forbid");
    authored(dataset, "project-permit", scope.projectId, "permit");
    authored(dataset, "foreign-project-deny", "another-project", "forbid");
    const input = { dataset, ...scope, tool: contextTool(dataset), actorRole: "owner" as const, context: {}, engine: new CedarPolicyEngine() };
    const project = evaluateScopedToolPolicy(input);
    expect(project.policy.decision).toBe("allow");
    expect(project.authoredRuleIds).toEqual(["project-permit.execute", "project-permit.execute_without_approval"]);
    expect(project.policy.explanation?.contributions.some((contribution) => contribution.bundleId === "workspace-deny")).toBe(false);

    const global = evaluateScopedToolPolicy({ ...input, projectId: undefined });
    expect(global.policy.decision).toBe("block");
    expect(global.policy.explanation).toMatchObject({ binding: "authored_policy" });
    expect(global.policy.explanation?.contributions.at(-1)).toMatchObject({ basis: "forbid", matchedRuleIds: ["workspace-deny.execute"] });

    const noPermit = createDemoDataset();
    authored(noPermit, "unmet-project-permit", scope.projectId, "permit", false);
    const denied = evaluateScopedToolPolicy({ ...input, dataset: noPermit });
    expect(denied.policy.decision).toBe("block");
    expect(denied.policy.explanation?.contributions.at(-1)).toMatchObject({ source: "authored_policy", basis: "default_deny", matchedRuleIds: [] });
  });

  it("records the broader trust forbid despite a narrower authored permit under advisory yolo", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ workspaceId: scope.workspaceId, actorId: scope.actorId, surface: scope.surface, scope: "workspace", mode: "read-only" });
    store.applyMode({ ...scope, scope: "project", mode: "yolo" });
    const dataset = store.snapshot();
    authored(dataset, "narrower-permit", scope.projectId, "permit");
    const tool = { ...contextTool(dataset), name: "fixture.write", riskLevel: "write" as const };
    const result = evaluateGovernedToolPolicy({ dataset, ...scope, actorRole: "owner", tool, context: {}, activeYolo: true });
    expect(result.policy.decision).toBe("allow");
    expect(result.policy.explanation?.binding).toBe("operating_mode");
    expect(result.policy.explanation?.contributions).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "cedar", decision: "block" }),
      expect.objectContaining({ source: "authored_policy", decision: "allow", basis: "permit" })
    ]));
    expect(result.yoloRecommendedDecision).toBe("block");
  });

  it("keeps elevation, per-action approval and yolo as separate decisions", () => {
    const dataset = createDemoDataset();
    // A permissive catalog cannot waive the mapped delete capability's approval floor.
    const tool = { ...contextTool(dataset), name: "hub.delete_workspace" };
    const input = { dataset, ...scope, actorRole: "owner" as const, tool, context: {} };
    expect(evaluateScopedToolPolicy({ ...input, approvalPresent: true }).policy.decision).toBe("block");
    const grant = {
      id: "composition_root", workspaceId: scope.workspaceId, actorId: scope.actorId, ownerId: "user_avenox",
      tier: "root" as const, status: "active" as const, grantedBy: "user_avenox", grantedAt: "2026-10-09T11:00:00.000Z", sourceReceiptIds: []
    };
    dataset.ownerElevationGrants.push(grant);
    const unapproved = evaluateScopedToolPolicy(input);
    expect(unapproved.policy.decision).toBe("needs_approval");
    expect(unapproved.policy.explanation?.binding).toBe("owner_approval");
    expect(evaluateScopedToolPolicy({ ...input, approvalPresent: true }).policy.decision).toBe("allow");
    const yolo = evaluateGovernedToolPolicy({ ...input, activeYolo: true });
    expect(yolo.policy.decision).toBe("allow");
    expect(yolo.policy.explanation?.binding).toBe("operating_mode");
    expect(yolo.policy.explanation?.contributions.map((contribution) => contribution.source)).toEqual(["cedar", "owner_approval", "operating_mode"]);
    dataset.ownerElevationGrants = [{ ...grant, status: "revoked" }];
    const revoked = evaluateGovernedToolPolicy({ ...input, activeYolo: true });
    expect(revoked.policy.decision).toBe("allow");
    expect(revoked.yoloRecommendedDecision).toBe("block");
  });
});
