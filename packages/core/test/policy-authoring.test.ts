import { describe, expect, it } from "vitest";
import {
  CedarPolicyEngine,
  authoredBundleRecord,
  authoredOverlayForScope,
  authoredRuleRecord,
  createDefaultDenyBundle,
  evaluateAuthoredPolicy,
  policyDecisionCacheKey,
  policyRuleRecordToRule,
  resolveAuthoredPolicyBundle,
  resolveMatchedRuleIds,
  selectMostSpecificActiveBundle,
  type AuthoredPolicyDecisionInput,
  type PolicyBundleRecord,
  type PolicyResourceRef,
  type PolicyRuleRecord
} from "../src/index.js";
import { createDemoDataset } from "../src/fixtures.js";

const WORKSPACE = "11111111-1111-1111-1111-111111111111";
const PROJECT = "22222222-2222-2222-2222-222222222222";
const ACTOR = "33333333-3333-3333-3333-333333333333";

function freshEngine(): CedarPolicyEngine {
  // A fresh engine per test so the in-process L1 caches never bleed verdicts across cases.
  return new CedarPolicyEngine();
}

const toolResource: PolicyResourceRef = {
  kind: "Tool",
  id: "github.push_branch",
  riskLevel: "read"
};

function executeRequest(overrides: Partial<AuthoredPolicyDecisionInput> = {}): AuthoredPolicyDecisionInput {
  return {
    workspaceId: WORKSPACE,
    actorId: ACTOR,
    actorRole: "editor",
    resource: toolResource,
    actionFamily: "execute",
    ...overrides
  };
}

// A permit rule that lets a registered tool with an active role enter the gate.
function permitExecuteRule(bundleId: string, ruleKey = "authored.tool.execute.permit"): PolicyRuleRecord {
  return authoredRuleRecord({
    id: `${ruleKey}-id`,
    workspaceId: WORKSPACE,
    bundleId,
    ruleKey,
    effect: "permit",
    resourceKind: "Tool",
    actionFamily: "execute",
    cedarPolicy: [
      'permit(principal, action == Vegrun::Action::"execute", resource)',
      'when { context.knownTool == true && context.role != "none" };'
    ].join("\n")
  });
}

// A permit rule for the execute_without_approval pass so an allow can fully resolve.
function permitExecuteWithoutApprovalRule(bundleId: string): PolicyRuleRecord {
  return authoredRuleRecord({
    id: "authored.tool.eua.permit-id",
    workspaceId: WORKSPACE,
    bundleId,
    ruleKey: "authored.tool.execute_without_approval.permit",
    effect: "permit",
    resourceKind: "Tool",
    actionFamily: "execute_without_approval",
    cedarPolicy: [
      'permit(principal, action == Vegrun::Action::"execute_without_approval", resource)',
      'when { context.knownTool == true && context.role != "none" };'
    ].join("\n")
  });
}

describe("policyRuleRecordToRule", () => {
  it("maps a project-scoped row into a scoped PolicyRule", () => {
    const record = authoredRuleRecord({
      id: "r1",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      scope: "project",
      bundleId: "b1",
      ruleKey: "rule.one",
      effect: "permit",
      resourceKind: "Memory",
      actionFamily: "read",
      cedarPolicy: 'permit(principal, action, resource);',
      metadata: { description: "scoped read" }
    });
    const rule = policyRuleRecordToRule(record);
    expect(rule.id).toBe("rule.one");
    expect(rule.effect).toBe("permit");
    expect(rule.workspaceId).toBe(WORKSPACE);
    expect(rule.projectId).toBe(PROJECT);
    expect(rule.resourceKinds).toEqual(["Memory"]);
    expect(rule.actionFamilies).toEqual(["read"]);
    expect(rule.description).toBe("scoped read");
  });

  it("treats '*' resourceKind/actionFamily as wildcard (undefined facets)", () => {
    const rule = policyRuleRecordToRule(
      authoredRuleRecord({
        id: "r2",
        workspaceId: WORKSPACE,
        bundleId: "b1",
        ruleKey: "rule.wild",
        effect: "forbid",
        resourceKind: "*",
        actionFamily: "*",
        cedarPolicy: "forbid(principal, action, resource);"
      })
    );
    expect(rule.resourceKinds).toBeUndefined();
    expect(rule.actionFamilies).toBeUndefined();
    // global-scoped row leaves projectId undefined
    expect(rule.projectId).toBeUndefined();
  });
});

describe("selectMostSpecificActiveBundle", () => {
  it("ignores draft and archived bundles", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({ id: "draft", workspaceId: WORKSPACE, bundleKey: "k", status: "draft" }),
      authoredBundleRecord({ id: "arch", workspaceId: WORKSPACE, bundleKey: "k", status: "archived" })
    ];
    expect(selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE })).toBeUndefined();
  });

  it("prefers a project-scoped active bundle over a global active bundle", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({ id: "global", workspaceId: WORKSPACE, bundleKey: "k", scope: "global" }),
      authoredBundleRecord({
        id: "project",
        workspaceId: WORKSPACE,
        bundleKey: "k",
        projectId: PROJECT,
        scope: "project"
      })
    ];
    const picked = selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE, projectId: PROJECT });
    expect(picked?.id).toBe("project");
  });

  it("falls back to the global active bundle when no project bundle matches", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({ id: "global", workspaceId: WORKSPACE, bundleKey: "k", scope: "global" }),
      authoredBundleRecord({
        id: "otherProject",
        workspaceId: WORKSPACE,
        bundleKey: "k",
        projectId: "99999999-9999-9999-9999-999999999999",
        scope: "project"
      })
    ];
    const picked = selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE, projectId: PROJECT });
    expect(picked?.id).toBe("global");
  });

  it("does not let a project-scoped bundle bleed into a workspace-global evaluation", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({
        id: "project",
        workspaceId: WORKSPACE,
        bundleKey: "k",
        projectId: PROJECT,
        scope: "project"
      })
    ];

    expect(selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE })).toBeUndefined();
  });

  it("selects a global bundle for workspace-global evaluation even when a fresher project bundle exists", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({
        id: "global",
        workspaceId: WORKSPACE,
        bundleKey: "k",
        scope: "global",
        updatedAt: "2026-01-01T00:00:00.000Z"
      }),
      authoredBundleRecord({
        id: "project",
        workspaceId: WORKSPACE,
        bundleKey: "k",
        projectId: PROJECT,
        scope: "project",
        updatedAt: "2026-06-01T00:00:00.000Z"
      })
    ];

    expect(selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE })?.id).toBe("global");
  });

  it("never returns a bundle from another workspace", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({ id: "other", workspaceId: "ffffffff-ffff-ffff-ffff-ffffffffffff", bundleKey: "k" })
    ];
    expect(selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE })).toBeUndefined();
  });

  it("breaks specificity ties by most-recent updatedAt", () => {
    const bundles: PolicyBundleRecord[] = [
      authoredBundleRecord({ id: "old", workspaceId: WORKSPACE, bundleKey: "k", updatedAt: "2026-01-01T00:00:00.000Z" }),
      authoredBundleRecord({ id: "new", workspaceId: WORKSPACE, bundleKey: "k", updatedAt: "2026-06-01T00:00:00.000Z" })
    ];
    expect(selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE })?.id).toBe("new");
  });

  it("uses a deterministic ID tie for malformed stored times without inventing chronology", () => {
    const first = authoredBundleRecord({
      id: "bundle_A", workspaceId: WORKSPACE, bundleKey: "first", updatedAt: "z-invalid"
    });
    const second = authoredBundleRecord({
      id: "bundle_a", workspaceId: WORKSPACE, bundleKey: "second", updatedAt: "a-invalid"
    });
    for (const bundles of [[first, second], [second, first]]) {
      const selected = selectMostSpecificActiveBundle(bundles, { workspaceId: WORKSPACE });
      expect(selected?.id).toBe(second.id);
      expect(selected?.updatedAt).toBe("a-invalid");
    }
  });
});

describe("resolveAuthoredPolicyBundle", () => {
  it("returns the default-deny fallback when no active bundle exists", () => {
    const resolved = resolveAuthoredPolicyBundle({ bundles: [], rules: [], workspaceId: WORKSPACE });
    expect(resolved.defaultDeny).toBe(true);
    expect(resolved.activeRecord).toBeUndefined();
    expect(resolved.bundle.id).toBe("bundle_authored_default_deny_v1");
    expect(resolved.bundle.rules.every((rule) => rule.effect === "forbid")).toBe(true);
  });

  it("compiles only the rules belonging to the active bundle", () => {
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-default", version: "v7" });
    const rules: PolicyRuleRecord[] = [
      permitExecuteRule("b1"),
      permitExecuteRule("OTHER_BUNDLE", "authored.tool.execute.other")
    ];
    const resolved = resolveAuthoredPolicyBundle({ bundles: [bundle], rules, workspaceId: WORKSPACE });
    expect(resolved.defaultDeny).toBe(false);
    expect(resolved.activeRecord?.id).toBe("b1");
    expect(resolved.bundle.id).toBe("ws-default");
    expect(resolved.bundle.version).toBe("v7");
    expect(resolved.bundle.rules.map((rule) => rule.id)).toEqual(["authored.tool.execute.permit"]);
  });

  it("uses default-deny when only a project-scoped bundle exists and no project is requested", () => {
    const projectBundle = authoredBundleRecord({
      id: "project",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      scope: "project",
      bundleKey: "project-policy",
      version: "v2"
    });

    const resolved = resolveAuthoredPolicyBundle({
      bundles: [projectBundle],
      rules: [permitExecuteRule("project")],
      workspaceId: WORKSPACE
    });

    expect(resolved.defaultDeny).toBe(true);
    expect(resolved.activeRecord).toBeUndefined();
    expect(resolved.bundle.id).toBe("bundle_authored_default_deny_v1");
  });

  it("uses the global bundle without a project and the project bundle with a matching project", () => {
    const global = authoredBundleRecord({
      id: "global",
      workspaceId: WORKSPACE,
      scope: "global",
      bundleKey: "global-policy",
      version: "v1"
    });
    const project = authoredBundleRecord({
      id: "project",
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      scope: "project",
      bundleKey: "project-policy",
      version: "v2"
    });
    const rules: PolicyRuleRecord[] = [
      permitExecuteRule("global", "authored.global.execute.permit"),
      permitExecuteRule("project", "authored.project.execute.permit")
    ];

    const workspaceResolved = resolveAuthoredPolicyBundle({
      bundles: [global, project],
      rules,
      workspaceId: WORKSPACE
    });
    const projectResolved = resolveAuthoredPolicyBundle({
      bundles: [global, project],
      rules,
      workspaceId: WORKSPACE,
      projectId: PROJECT
    });

    expect(workspaceResolved.activeRecord?.id).toBe("global");
    expect(workspaceResolved.bundle.id).toBe("global-policy");
    expect(workspaceResolved.bundle.rules.map((rule) => rule.id)).toEqual(["authored.global.execute.permit"]);
    expect(projectResolved.activeRecord?.id).toBe("project");
    expect(projectResolved.bundle.id).toBe("project-policy");
    expect(projectResolved.bundle.rules.map((rule) => rule.id)).toEqual(["authored.project.execute.permit"]);
  });
});

describe("evaluateAuthoredPolicy", () => {
  it.each([
    ["offset chronology", "2026-06-21T12:30:00+02:00", "2026-06-21T11:00:00Z"],
    ["nanosecond chronology", "2026-06-21T15:00:00.000400001+03:00", "2026-06-21T12:00:00.000400002Z"],
    ["equal instants with different offsets", "2026-06-21T15:00:00+03:00", "2026-06-21T12:00:00Z"],
    ["equal timestamp strings", "2026-06-21T12:00:00Z", "2026-06-21T12:00:00Z"],
    ["valid instant versus malformed stored timestamp", "not-an-instant", "2026-06-21T12:00:00Z"]
  ])("selects actual restricting law by %s independently of row order", (_label, permitAt, forbidAt) => {
    const permit = authoredBundleRecord({
      id: "bundle_A", workspaceId: WORKSPACE, bundleKey: "permissive", updatedAt: permitAt
    });
    const forbid = authoredBundleRecord({
      id: "bundle_a", workspaceId: WORKSPACE, bundleKey: "restrictive", updatedAt: forbidAt
    });
    const restriction = authoredRuleRecord({
      id: "restrict_execute", workspaceId: WORKSPACE, bundleId: forbid.id,
      ruleKey: "authored.restrict.execute", effect: "forbid", resourceKind: "Tool", actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
    });
    const rules = [permitExecuteRule(permit.id), permitExecuteWithoutApprovalRule(permit.id), restriction];

    // Prove the two rows carry different live law, rather than only checking a selector label.
    expect(evaluateAuthoredPolicy({
      bundles: [permit], rules, request: executeRequest(), engine: freshEngine()
    }).decision).toBe("allow");
    for (const bundles of [[permit, forbid], [forbid, permit]]) {
      const result = evaluateAuthoredPolicy({ bundles, rules, request: executeRequest(), engine: freshEngine() });
      expect(result.activeBundleRecordId).toBe(forbid.id);
      expect(result.decision).toBe("block");
      expect(result.matchedRuleIds).toContain(restriction.ruleKey);
      expect(result.defaultDeny).toBe(false);
    }
  });

  it("does not let a newer global or foreign bundle override project-specific law", () => {
    const project = authoredBundleRecord({
      id: "project_restrict", workspaceId: WORKSPACE, projectId: PROJECT, scope: "project",
      bundleKey: "project-restrict", updatedAt: "2026-01-01T00:00:00Z"
    });
    const global = authoredBundleRecord({
      id: "global_permit", workspaceId: WORKSPACE, bundleKey: "global-permit", updatedAt: "2026-12-01T00:00:00Z"
    });
    const foreign = authoredBundleRecord({
      id: "foreign_permit", workspaceId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
      bundleKey: "foreign-permit", updatedAt: "2027-01-01T00:00:00Z"
    });
    const restriction = authoredRuleRecord({
      id: "project_restriction", workspaceId: WORKSPACE, projectId: PROJECT, scope: "project",
      bundleId: project.id, ruleKey: "authored.project.restrict", effect: "forbid",
      resourceKind: "Tool", actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
    });
    const rules = [permitExecuteRule(global.id), permitExecuteWithoutApprovalRule(global.id), restriction];
    for (const bundles of [[global, project, foreign], [foreign, project, global]]) {
      const result = evaluateAuthoredPolicy({
        bundles, rules, request: executeRequest({ projectId: PROJECT }), engine: freshEngine()
      });
      expect(result.activeBundleRecordId).toBe(project.id);
      expect(result.decision).toBe("block");
      expect(result.matchedRuleIds).toContain(restriction.ruleKey);
    }
    expect(evaluateAuthoredPolicy({
      bundles: [project, global, foreign], rules, request: executeRequest(), engine: freshEngine()
    }).decision).toBe("allow");
  });

  it("does not reinterpret unavailable authored facets as an absent overlay", () => {
    const dataset = createDemoDataset();
    dataset.policyBundles = [authoredBundleRecord({ id: "active", workspaceId: WORKSPACE, bundleKey: "active" })];
    dataset.policyRules = undefined as unknown as typeof dataset.policyRules;
    expect(() => authoredOverlayForScope({ dataset, request: executeRequest() })).toThrow();
    dataset.policyRules = [];
    dataset.policyBundles = undefined as unknown as typeof dataset.policyBundles;
    expect(() => authoredOverlayForScope({ dataset, request: executeRequest() })).toThrow();
    dataset.policyBundles = [];
    expect(authoredOverlayForScope({ dataset, request: executeRequest() })).toBeUndefined();
  });

  it("ALLOW: an active bundle that permits both passes returns allow with matched-rule identity", () => {
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-default" });
    const rules = [permitExecuteRule("b1"), permitExecuteWithoutApprovalRule("b1")];
    const decision = evaluateAuthoredPolicy({
      bundles: [bundle],
      rules,
      request: executeRequest(),
      engine: freshEngine()
    });
    expect(decision.decision).toBe("allow");
    expect(decision.defaultDeny).toBe(false);
    expect(decision.activeBundleRecordId).toBe("b1");
    expect(decision.bundleId).toBe("ws-default");
    // matched-rule identity: the verdict-driving permit rule key, resolved from
    // Cedar's positional id back to the authored rule key. (The two engine passes
    // each report their own positional "policy0"; the merged set deduplicates to
    // the execute-pass identity — see resolveMatchedRuleIds cross-pass note.)
    expect(decision.matchedRuleIds).toContain("authored.tool.execute.permit");
    // The raw Cedar ids are positional, not the authored keys.
    expect(decision.matchedPolicyIds.every((id) => /^policy\d+$/.test(id))).toBe(true);
  });

  it("DEFAULT-DENY (no active bundle): returns block via the forbid-only fallback", () => {
    const decision = evaluateAuthoredPolicy({
      bundles: [],
      rules: [],
      request: executeRequest(),
      engine: freshEngine()
    });
    expect(decision.decision).toBe("block");
    expect(decision.defaultDeny).toBe(true);
    expect(decision.activeBundleRecordId).toBeUndefined();
    expect(decision.bundleId).toBe("bundle_authored_default_deny_v1");
  });

  it("DEFAULT-DENY (active bundle, no matching permit): empty slice denies", () => {
    // Active bundle exists but authored only a Memory rule — nothing permits Tool execute.
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-default" });
    const memoryOnly = authoredRuleRecord({
      id: "m1",
      workspaceId: WORKSPACE,
      bundleId: "b1",
      ruleKey: "authored.memory.read.permit",
      effect: "permit",
      resourceKind: "Memory",
      actionFamily: "read",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"read", resource);'
    });
    const decision = evaluateAuthoredPolicy({
      bundles: [bundle],
      rules: [memoryOnly],
      request: executeRequest(),
      engine: freshEngine()
    });
    expect(decision.decision).toBe("block");
    expect(decision.defaultDeny).toBe(false);
    expect(decision.reason).toMatch(/No sliced policy matched/i);
    expect(decision.matchedPolicyIds).toEqual([]);
  });

  it("DENY-OVERRIDES: a forbid rule beats a permit rule in the same active bundle", () => {
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-default" });
    const forbid = authoredRuleRecord({
      id: "f1",
      workspaceId: WORKSPACE,
      bundleId: "b1",
      ruleKey: "authored.tool.execute.forbid_destructive",
      effect: "forbid",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: [
        'forbid(principal, action == Vegrun::Action::"execute", resource)',
        'when { context.riskLevel == "destructive" };'
      ].join("\n")
    });
    const rules = [permitExecuteRule("b1"), permitExecuteWithoutApprovalRule("b1"), forbid];
    const decision = evaluateAuthoredPolicy({
      bundles: [bundle],
      rules,
      request: executeRequest({
        resource: { kind: "Tool", id: "shell.rm_rf", riskLevel: "destructive" }
      }),
      engine: freshEngine()
    });
    expect(decision.decision).toBe("block");
    // The forbid rule is the matched-rule identity that drove the deny.
    expect(decision.matchedRuleIds).toContain("authored.tool.execute.forbid_destructive");
  });

  it("NEEDS_APPROVAL: execute permitted but execute_without_approval not permitted", () => {
    // Permit execute only; omit the without-approval permit so the second pass denies.
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-default" });
    const decision = evaluateAuthoredPolicy({
      bundles: [bundle],
      rules: [permitExecuteRule("b1")],
      request: executeRequest(),
      engine: freshEngine()
    });
    expect(decision.decision).toBe("needs_approval");
    expect(decision.matchedRuleIds).toContain("authored.tool.execute.permit");
  });

  it("retains the binding approval forbid when both Cedar passes reuse policy0", () => {
    const bundle = authoredBundleRecord({ id: "b_two_pass", workspaceId: WORKSPACE, bundleKey: "two-pass" });
    const forbid = authoredRuleRecord({
      id: "f_approval",
      workspaceId: WORKSPACE,
      bundleId: bundle.id,
      ruleKey: "authored.tool.approval.forbid",
      effect: "forbid",
      resourceKind: "Tool",
      actionFamily: "execute_without_approval",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute_without_approval", resource);'
    });
    const result = evaluateAuthoredPolicy({
      bundles: [bundle],
      rules: [permitExecuteRule(bundle.id), forbid],
      request: executeRequest(),
      engine: freshEngine()
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.matchedRuleIds).toEqual(["authored.tool.execute.permit", "authored.tool.approval.forbid"]);
  });

  it("resolveMatchedRuleIds maps positional ids back and passes through non-positional", () => {
    expect(resolveMatchedRuleIds(["policy0", "policy2"], ["a", "b", "c"])).toEqual(["a", "c"]);
    // out-of-range and non-positional ids pass through unchanged
    expect(resolveMatchedRuleIds(["policy9", "custom.id"], ["a"])).toEqual(["policy9", "custom.id"]);
  });
});

describe("policyDecisionCacheKey", () => {
  it("is stable for identical inputs", () => {
    const args = { bundleId: "ws-default", bundleVersion: "v1", request: executeRequest() };
    expect(policyDecisionCacheKey(args)).toBe(policyDecisionCacheKey(args));
  });

  it("changes when the bundle version changes (activation invalidates prior keys)", () => {
    const request = executeRequest();
    const a = policyDecisionCacheKey({ bundleId: "ws-default", bundleVersion: "v1", request });
    const b = policyDecisionCacheKey({ bundleId: "ws-default", bundleVersion: "v2", request });
    expect(a).not.toBe(b);
  });

  it("changes when an observable request facet changes", () => {
    const base = { bundleId: "ws-default", bundleVersion: "v1" };
    const baseline = policyDecisionCacheKey({ ...base, request: executeRequest() });
    expect(policyDecisionCacheKey({ ...base, request: executeRequest({ actorRole: "viewer" }) })).not.toBe(baseline);
    expect(policyDecisionCacheKey({ ...base, request: executeRequest({ ownerLevelAction: true }) })).not.toBe(baseline);
    expect(
      policyDecisionCacheKey({ ...base, request: executeRequest({ ownerElevationGranted: true }) })
    ).not.toBe(baseline);
    expect(policyDecisionCacheKey({ ...base, request: executeRequest({ projectId: PROJECT }) })).not.toBe(baseline);
  });
});

describe("createDefaultDenyBundle", () => {
  it("contains only forbid rules", () => {
    expect(createDefaultDenyBundle().rules.every((rule) => rule.effect === "forbid")).toBe(true);
  });
});
