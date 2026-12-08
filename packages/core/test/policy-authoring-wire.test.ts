import { describe, expect, it } from "vitest";
import {
  CedarPolicyEngine,
  PolicyDecisionCache,
  applyAuthoredDenyOverlay,
  authoredOverlayForScope,
  authoredBundleRecord,
  authoredPolicyDecisionCache,
  authoredRuleRecord,
  createDemoDataset,
  createDefaultDenyBundle,
  evaluateToolPolicy,
  mostRestrictiveDecision,
  policyDecisionCacheKey,
  policyRuleRecordToRule,
  resolveAuthoredPolicyBundle,
  resolveMatchedRuleIds,
  selectMostSpecificActiveBundle,
  InMemoryHubStore,
  type AuthoredPolicyDecisionInput,
  type PolicyBundleRecord,
  type PolicyDecision,
  type PolicyResourceRef,
  type PolicyRuleRecord,
  type ToolCatalogEntry
} from "../src/index.js";

const WORKSPACE = "11111111-1111-1111-1111-111111111111";
const ACTOR = "33333333-3333-3333-3333-333333333333";

function freshEngine(): CedarPolicyEngine {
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

// An authored bundle whose only rule FORBIDS executing the target tool — the canonical
// "operator-authored deny that should additionally block" fixture.
function denyToolBundle(): { bundles: PolicyBundleRecord[]; rules: PolicyRuleRecord[] } {
  const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-deny", version: "v1" });
  const forbid = authoredRuleRecord({
    id: "f1",
    workspaceId: WORKSPACE,
    bundleId: "b1",
    ruleKey: "authored.tool.execute.forbid_target",
    effect: "forbid",
    resourceKind: "Tool",
    actionFamily: "execute",
    cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
  });
  return { bundles: [bundle], rules: [forbid] };
}

describe("authored policy bundle helpers", () => {
  it("selects the most specific active bundle and ignores inactive or foreign rows", () => {
    const globalOld = authoredBundleRecord({
      id: "bundle_global_old",
      workspaceId: WORKSPACE,
      bundleKey: "global-old",
      updatedAt: "2026-06-20T00:00:00.000Z"
    });
    const globalNew = authoredBundleRecord({
      id: "bundle_global_new",
      workspaceId: WORKSPACE,
      bundleKey: "global-new",
      updatedAt: "2026-06-21T00:00:00.000Z"
    });
    const project = authoredBundleRecord({
      id: "bundle_project",
      workspaceId: WORKSPACE,
      projectId: "project-a",
      bundleKey: "project",
      updatedAt: "2026-06-19T00:00:00.000Z"
    });
    const inactive = authoredBundleRecord({
      id: "bundle_draft",
      workspaceId: WORKSPACE,
      projectId: "project-a",
      bundleKey: "draft",
      status: "draft",
      updatedAt: "2026-06-22T00:00:00.000Z"
    });
    const foreign = authoredBundleRecord({
      id: "bundle_foreign",
      workspaceId: "workspace-foreign",
      projectId: "project-a",
      bundleKey: "foreign",
      updatedAt: "2026-06-23T00:00:00.000Z"
    });

    expect(selectMostSpecificActiveBundle([globalOld, globalNew, project, inactive, foreign], {
      workspaceId: WORKSPACE,
      projectId: "project-a"
    })?.id).toBe("bundle_project");
    expect(selectMostSpecificActiveBundle([globalOld, globalNew, inactive, foreign], { workspaceId: WORKSPACE })?.id).toBe(
      "bundle_global_new"
    );
    expect(selectMostSpecificActiveBundle([inactive, foreign], { workspaceId: WORKSPACE, projectId: "project-a" })).toBeUndefined();
  });

  it("maps authored rule records into runtime rules, preserving wildcard and project semantics", () => {
    const mapped = policyRuleRecordToRule(authoredRuleRecord({
      id: "rule_record",
      workspaceId: WORKSPACE,
      projectId: "project-a",
      bundleId: "bundle_project",
      ruleKey: "authored.project.wildcard",
      effect: "permit",
      resourceKind: "*",
      actionFamily: "*",
      cedarPolicy: "permit(principal, action, resource);",
      metadata: { description: "Project wildcard permit", ticket: "POL-1" }
    }));

    expect(mapped).toMatchObject({
      id: "authored.project.wildcard",
      description: "Project wildcard permit",
      effect: "permit",
      policyText: "permit(principal, action, resource);",
      workspaceId: WORKSPACE,
      projectId: "project-a",
      metadata: { description: "Project wildcard permit", ticket: "POL-1" }
    });
    expect(mapped.resourceKinds).toBeUndefined();
    expect(mapped.actionFamilies).toBeUndefined();
  });

  it("resolves authored bundles with only their own rules and falls back to default-deny", () => {
    const active = authoredBundleRecord({ id: "bundle_active", workspaceId: WORKSPACE, bundleKey: "active", version: "v2" });
    const activeRule = authoredRuleRecord({
      id: "rule_active",
      workspaceId: WORKSPACE,
      bundleId: "bundle_active",
      ruleKey: "authored.active.rule",
      effect: "forbid",
      cedarPolicy: "forbid(principal, action, resource);"
    });
    const otherRule = authoredRuleRecord({
      id: "rule_other",
      workspaceId: WORKSPACE,
      bundleId: "bundle_other",
      ruleKey: "authored.other.rule",
      effect: "permit",
      cedarPolicy: "permit(principal, action, resource);"
    });

    const resolved = resolveAuthoredPolicyBundle({
      bundles: [active],
      rules: [activeRule, otherRule],
      workspaceId: WORKSPACE
    });
    expect(resolved.defaultDeny).toBe(false);
    expect(resolved.activeRecord?.id).toBe("bundle_active");
    expect(resolved.bundle).toMatchObject({ id: "active", version: "v2", description: "active" });
    expect(resolved.bundle.rules.map((rule) => rule.id)).toEqual(["authored.active.rule"]);

    const fallback = resolveAuthoredPolicyBundle({ bundles: [], rules: [activeRule], workspaceId: WORKSPACE });
    expect(fallback.defaultDeny).toBe(true);
    expect(fallback.activeRecord).toBeUndefined();
    expect(fallback.bundle).toEqual(createDefaultDenyBundle());
  });

  it("resolves Cedar positional matched ids back to authored rule ids", () => {
    expect(resolveMatchedRuleIds(["policy0", "policy2", "external_rule", "policy9"], ["rule-a", "rule-b", "rule-c"])).toEqual([
      "rule-a",
      "rule-c",
      "external_rule",
      "policy9"
    ]);
  });

  it("keys authored decision cache entries by every policy-relevant request facet", () => {
    const base = { bundleId: "active", bundleVersion: "v2", request: executeRequest({ context: { region: "eu" } }) };
    const baseKey = policyDecisionCacheKey(base);
    expect(policyDecisionCacheKey(base)).toBe(baseKey);

    const variants = [
      policyDecisionCacheKey({ ...base, bundleVersion: "v3" }),
      policyDecisionCacheKey({ ...base, request: executeRequest({ projectId: "project-a", context: { region: "eu" } }) }),
      policyDecisionCacheKey({ ...base, request: executeRequest({ actorRole: "viewer", context: { region: "eu" } }) }),
      policyDecisionCacheKey({ ...base, request: executeRequest({ approvalPresent: true, context: { region: "eu" } }) }),
      policyDecisionCacheKey({ ...base, request: executeRequest({ context: { region: "us" } }) })
    ];

    expect(new Set([baseKey, ...variants]).size).toBe(variants.length + 1);
  });
});

describe("mostRestrictiveDecision", () => {
  const ladder: PolicyDecision[] = ["allow", "needs_approval", "block"];

  it.each([
    ["allow", "allow", "allow"],
    ["allow", "needs_approval", "needs_approval"],
    ["allow", "block", "block"],
    ["needs_approval", "allow", "needs_approval"],
    ["needs_approval", "block", "block"],
    ["block", "allow", "block"],
    ["block", "needs_approval", "block"]
  ] as const)("base=%s authored=%s -> %s (never relaxes)", (base, authored, expected) => {
    expect(mostRestrictiveDecision(base, authored)).toBe(expected);
  });

  it("is monotonic: result is always >= base on the restrictiveness ladder", () => {
    for (const base of ladder) {
      for (const authored of ladder) {
        const out = mostRestrictiveDecision(base, authored);
        expect(ladder.indexOf(out)).toBeGreaterThanOrEqual(ladder.indexOf(base));
      }
    }
  });
});

describe("PolicyDecisionCache", () => {
  const cacheArgs = { bundleId: "ws-deny", bundleVersion: "v1", request: executeRequest() };
  const value = {
    decision: "block" as PolicyDecision,
    reason: "denied",
    bundleId: "ws-deny",
    bundleVersion: "v1",
    matchedRuleIds: ["authored.tool.execute.forbid_target"],
    defaultDeny: false,
    activeBundleRecordId: "b1"
  };

  it("MISS then HIT: get returns undefined before set, the stored value after", () => {
    const cache = new PolicyDecisionCache();
    expect(cache.get(cacheArgs)).toBeUndefined();
    cache.set(cacheArgs, value);
    expect(cache.get(cacheArgs)).toEqual(value);
    expect(cache.stats()).toEqual({ size: 1, hits: 1, misses: 1 });
  });

  it("does not collide across differing request facets", () => {
    const cache = new PolicyDecisionCache();
    cache.set(cacheArgs, value);
    // A different actorRole is a different policy-relevant facet => independent key => miss.
    expect(cache.get({ ...cacheArgs, request: executeRequest({ actorRole: "viewer" }) })).toBeUndefined();
  });

  it("INVALIDATION by bundle identity drops exactly that bundle's entries", () => {
    const cache = new PolicyDecisionCache();
    cache.set(cacheArgs, value);
    cache.set({ bundleId: "other", bundleVersion: "v1", request: executeRequest() }, { ...value, bundleId: "other" });
    const removed = cache.invalidateBundle("ws-deny", "v1");
    expect(removed).toBe(1);
    expect(cache.get(cacheArgs)).toBeUndefined();
    // The unrelated bundle's entry survives.
    expect(cache.get({ bundleId: "other", bundleVersion: "v1", request: executeRequest() })).toBeDefined();
  });

  it("invalidateBundle on an unknown bundle removes nothing", () => {
    const cache = new PolicyDecisionCache();
    cache.set(cacheArgs, value);
    expect(cache.invalidateBundle("ghost", "v9")).toBe(0);
    expect(cache.get(cacheArgs)).toEqual(value);
  });

  it("invalidateAll clears every entry", () => {
    const cache = new PolicyDecisionCache();
    cache.set(cacheArgs, value);
    cache.set({ bundleId: "other", bundleVersion: "v1", request: executeRequest() }, { ...value, bundleId: "other" });
    cache.invalidateAll();
    expect(cache.stats().size).toBe(0);
  });

  it("a new bundleVersion produces a fresh key (activation invalidation via versioning)", () => {
    const cache = new PolicyDecisionCache();
    cache.set(cacheArgs, value);
    expect(cache.get({ ...cacheArgs, bundleVersion: "v2" })).toBeUndefined();
  });
});

describe("applyAuthoredDenyOverlay", () => {
  it("DEFAULT OFF: disabled overlay is a pure no-op returning base, never touching the engine", () => {
    // A deliberately throwing engine proves the disabled path never evaluates.
    const explodingEngine = {
      evaluate() {
        throw new Error("engine must not be called when overlay is disabled");
      }
    } as unknown as CedarPolicyEngine;
    const { bundles, rules } = denyToolBundle();
    const result = applyAuthoredDenyOverlay("allow", {
      bundles,
      rules,
      request: executeRequest(),
      engine: explodingEngine
      // enabled omitted => OFF
    });
    expect(result.enabled).toBe(false);
    expect(result.decision).toBe("allow");
    expect(result.overridden).toBe(false);
    expect(result.authored).toBeUndefined();
  });

  it("ENABLED + authored forbid: tightens allow -> block (deny-overrides adds a denial)", () => {
    const { bundles, rules } = denyToolBundle();
    const result = applyAuthoredDenyOverlay("allow", {
      bundles,
      rules,
      request: executeRequest(),
      engine: freshEngine(),
      enabled: true
    });
    expect(result.decision).toBe("block");
    expect(result.overridden).toBe(true);
    expect(result.authored?.decision).toBe("block");
  });

  it("ENABLED but authored less restrictive: never relaxes an existing block", () => {
    // Authored bundle would PERMIT, but the base is already block; deny-overrides keeps block.
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-permit" });
    const permit = authoredRuleRecord({
      id: "p1",
      workspaceId: WORKSPACE,
      bundleId: "b1",
      ruleKey: "authored.tool.execute.permit",
      effect: "permit",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"execute", resource);'
    });
    const result = applyAuthoredDenyOverlay("block", {
      bundles: [bundle],
      rules: [permit],
      request: executeRequest(),
      engine: freshEngine(),
      enabled: true
    });
    expect(result.decision).toBe("block");
    expect(result.overridden).toBe(false);
  });

  it("uses the cache: second call is a HIT and does not re-evaluate", () => {
    const { bundles, rules } = denyToolBundle();
    const cache = new PolicyDecisionCache();
    const first = applyAuthoredDenyOverlay("allow", { bundles, rules, request: executeRequest(), engine: freshEngine(), enabled: true, cache });
    expect(first.cacheHit).toBe(false);
    expect(first.decision).toBe("block");

    // Second call with a throwing engine — must be served from cache, proving no re-eval.
    const explodingEngine = {
      evaluate() {
        throw new Error("must be served from cache");
      }
    } as unknown as CedarPolicyEngine;
    const second = applyAuthoredDenyOverlay("allow", { bundles, rules, request: executeRequest(), engine: explodingEngine, enabled: true, cache });
    expect(second.cacheHit).toBe(true);
    expect(second.decision).toBe("block");
    expect(cache.stats().hits).toBe(1);
  });

  it("invalidating the cached bundle forces a re-evaluation on the next call", () => {
    const { bundles, rules } = denyToolBundle();
    const cache = new PolicyDecisionCache();
    applyAuthoredDenyOverlay("allow", { bundles, rules, request: executeRequest(), engine: freshEngine(), enabled: true, cache });
    // The authored default-deny fallback / active bundle id is the bundleKey "ws-deny" @ v1.
    expect(cache.invalidateBundle("ws-deny", "v1")).toBe(1);
    const after = applyAuthoredDenyOverlay("allow", { bundles, rules, request: executeRequest(), engine: freshEngine(), enabled: true, cache });
    expect(after.cacheHit).toBe(false);
    expect(after.decision).toBe("block");
  });
});

describe("authoredOverlayForScope live gate", () => {
  it("returns undefined for empty, active-but-ruleless, draft-only, and foreign-scope rows", () => {
    const dataset = createDemoDataset();
    const request = executeRequest({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    expect(authoredOverlayForScope({ dataset, request, engine: freshEngine() })).toBeUndefined();

    dataset.policyBundles.push(authoredBundleRecord({
      id: "bundle_active_empty",
      workspaceId: "ws_demo",
      bundleKey: "active-empty"
    }));
    expect(authoredOverlayForScope({ dataset, request, engine: freshEngine() })).toBeUndefined();
    dataset.policyBundles[0]!.status = "archived";

    dataset.policyBundles.push(authoredBundleRecord({
      id: "bundle_draft",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      bundleKey: "draft-only",
      status: "draft"
    }));
    dataset.policyBundles.push(authoredBundleRecord({
      id: "bundle_foreign",
      workspaceId: "ws_other",
      bundleKey: "foreign"
    }));
    expect(authoredOverlayForScope({ dataset, request, engine: freshEngine() })).toBeUndefined();
  });

  it("enables only for an active covering bundle and exposes matched authored rule provenance", () => {
    const dataset = createDemoDataset();
    const bundle = authoredBundleRecord({ id: "bundle_live", workspaceId: "ws_demo", bundleKey: "live-deny" });
    const rule = authoredRuleRecord({
      id: "rule_live",
      workspaceId: "ws_demo",
      bundleId: bundle.id,
      ruleKey: "authored.live.deny",
      effect: "forbid",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(rule);
    const override = authoredOverlayForScope({
      dataset,
      request: executeRequest({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }),
      engine: freshEngine(),
      cache: new PolicyDecisionCache()
    });

    expect(override).toBeDefined();
    expect(override?.("allow")).toBe("block");
    expect(override?.lastResult()?.authored?.matchedRuleIds).toEqual(["authored.live.deny"]);
  });

  it("store rule and status mutators invalidate the shared cache and make activation data-driven", () => {
    authoredPolicyDecisionCache.invalidateAll();
    const store = new InMemoryHubStore(createDemoDataset());
    const bundle = store.appendPolicyBundle(authoredBundleRecord({
      id: "bundle_mutable",
      workspaceId: "ws_demo",
      bundleKey: "mutable-deny"
    }));
    const rule = store.upsertPolicyRule(authoredRuleRecord({
      id: "rule_mutable",
      workspaceId: "ws_demo",
      bundleId: bundle.id,
      ruleKey: "authored.mutable.deny",
      effect: "forbid",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
    }));
    const request = executeRequest({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    const override = authoredOverlayForScope({ dataset: store.snapshot(), request, engine: freshEngine() });
    expect(override?.("allow")).toBe("block");
    expect(authoredPolicyDecisionCache.stats().size).toBe(1);

    store.upsertPolicyRule({ ...rule, metadata: { revision: 2 } });
    expect(authoredPolicyDecisionCache.stats().size).toBe(0);

    store.setPolicyBundleStatus({ workspaceId: "ws_demo", bundleId: bundle.id, status: "draft" });
    expect(authoredOverlayForScope({ dataset: store.snapshot(), request, engine: freshEngine() })).toBeUndefined();
  });
});

// The representative authz path: evaluateToolPolicy is what the tool-router orchestrator,
// harness, and trust-presets all call to compute a real allow/deny/needs_approval verdict.
describe("evaluateToolPolicy wired with authoredDenyOverride", () => {
  const tool: ToolCatalogEntry = {
    id: "tool_github_push",
    workspaceId: WORKSPACE,
    scope: "global",
    provider: "native",
    name: "github.push_branch",
    namespace: "test",
    description: "Push a branch.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {}
  };

  function baseInput() {
    return {
      workspaceId: WORKSPACE,
      actorId: ACTOR,
      actorRole: "owner" as const,
      tool,
      engine: freshEngine()
    };
  }

  it("REGRESSION: omitting the override yields the SAME decision as before (no loosening)", () => {
    const withoutOverride = evaluateToolPolicy(baseInput());
    // An override that does nothing (identity) must produce a byte-identical decision.
    const identityOverride = evaluateToolPolicy({ ...baseInput(), authoredDenyOverride: (base) => base });
    expect(identityOverride.decision).toBe(withoutOverride.decision);
    expect(identityOverride.executeAllowed).toBe(withoutOverride.executeAllowed);
    expect(identityOverride.executeWithoutApprovalAllowed).toBe(withoutOverride.executeWithoutApprovalAllowed);
  });

  it("an authored deny rule now ADDITIONALLY blocks a call the base policy permitted", () => {
    const base = evaluateToolPolicy(baseInput());
    // Sanity: the base decision is NOT already a block (so the override is what changes it).
    expect(base.decision).not.toBe("block");

    const { bundles, rules } = denyToolBundle();
    const cache = new PolicyDecisionCache();
    const overrideEngine = freshEngine();
    const wired = evaluateToolPolicy({
      ...baseInput(),
      authoredDenyOverride: (baseDecision) =>
        applyAuthoredDenyOverlay(baseDecision, {
          bundles,
          rules,
          request: executeRequest({ actorRole: "owner" }),
          engine: overrideEngine,
          enabled: true,
          cache
        }).decision
    });

    expect(wired.decision).toBe("block");
    expect(wired.executeAllowed).toBe(false);
    expect(wired.executeWithoutApprovalAllowed).toBe(false);
    expect(wired.reason).toMatch(/authored policy rule additionally denies/i);
  });

  it("refuses a relaxing override even when the callback violates its tighten-only contract", () => {
    const blockedInput = { ...baseInput(), ownerLevelAction: true, ownerElevationGranted: false };
    const blocked = evaluateToolPolicy(blockedInput);
    expect(blocked.decision).toBe("block");
    for (const proposed of ["allow", "needs_approval"] as const) {
      const result = evaluateToolPolicy({ ...blockedInput, authoredDenyOverride: () => proposed });
      expect(result.decision).toBe("block");
      expect(result.executeAllowed).toBe(false);
      expect(result.executeWithoutApprovalAllowed).toBe(false);
      expect(result.reason).toBe(blocked.reason);
    }

    const gatedInput = { ...baseInput(), tool: { ...tool, requiresApproval: true } };
    expect(evaluateToolPolicy(gatedInput).decision).toBe("needs_approval");
    expect(evaluateToolPolicy({ ...gatedInput, authoredDenyOverride: () => "allow" })).toMatchObject({
      decision: "needs_approval", executeAllowed: true, executeWithoutApprovalAllowed: false
    });
  });

  it("an authored overlay can only ADD denial — the wired decision is never looser than baseline", () => {
    const ladder: PolicyDecision[] = ["allow", "needs_approval", "block"];
    // A permit-only authored bundle (permits execute, NOT execute_without_approval) resolves to
    // needs_approval — itself an ADDED gate, never a relaxation. The key invariant: whatever the
    // overlay returns, it is >= baseline on the restrictiveness ladder. An authored permit can
    // never grant MORE access than the base Cedar verdict already allowed.
    const bundle = authoredBundleRecord({ id: "b1", workspaceId: WORKSPACE, bundleKey: "ws-permit" });
    const permit = authoredRuleRecord({
      id: "p1",
      workspaceId: WORKSPACE,
      bundleId: "b1",
      ruleKey: "authored.tool.execute.permit",
      effect: "permit",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"execute", resource);'
    });

    const wired = evaluateToolPolicy({
      ...baseInput(),
      authoredDenyOverride: (baseDecision) =>
        applyAuthoredDenyOverlay(baseDecision, {
          bundles: [bundle],
          rules: [permit],
          request: executeRequest({ actorRole: "owner" }),
          engine: freshEngine(),
          enabled: true
        }).decision
    });
    const baseline = evaluateToolPolicy(baseInput());
    // Never looser than baseline.
    expect(ladder.indexOf(wired.decision)).toBeGreaterThanOrEqual(ladder.indexOf(baseline.decision));
  });
});
