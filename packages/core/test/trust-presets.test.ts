import "../src/policy-cedar.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import { applicableToolTrustPresetRules, createToolTrustPreset, effectiveToolTrustPolicyBundle, evaluateToolTrustPreset, toolTrustPresetApplies } from "../src/trust-presets.js";
import { evaluateToolPolicy } from "../src/policy-cedar.js";
import { sha256 } from "../src/receipt.js";
import { inspectToolInvocation, inspectionPolicyContext } from "../src/tool-inspectors.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { ToolTrustPresetDecision } from "../src/types.js";

describe("tool trust presets", () => {
  it("hashes the final preset snapshot including its resource-version self-reference", () => {
    const plan = createToolTrustPreset({ dataset: createDemoDataset(), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", actorRole: "editor", toolPattern: "fixture.read", riskLevel: "read", decision: "ask_before", reason: "Verify final snapshot integrity." });
    const storedSnapshot = JSON.parse(JSON.stringify(plan.version.snapshot));
    expect(storedSnapshot.preset.policyBundleResourceVersionId).toBe(plan.version.id);
    expect(plan.version.contentHash).toBe(sha256({ resourceKind: plan.version.resourceKind, resourceId: plan.version.resourceId, resourceName: plan.version.resourceName, snapshot: storedSnapshot }));
  });

  it.each([
    ["always_allow", "allow"],
    ["ask_before", "needs_approval"],
    ["never_allow", "block"]
  ] as const)("maps %s to the expected Cedar decision for a tool/risk/role matrix", (decision, expected) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === "github.push_branch");
    if (!tool) throw new Error("missing github.push_branch fixture");
    const plan = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      roleScope: "editor",
      surface: "codex",
      toolPattern: "github.push_branch",
      riskLevel: "write",
      decision: decision as ToolTrustPresetDecision,
      reason: "Matrix test preset."
    });

    const result = evaluateToolTrustPreset({
      preset: plan.preset,
      policyBundle: plan.policyBundle,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      surface: "codex",
      tool
    });

    expect(result.applies).toBe(true);
    expect(result.decision).toBe(expected);
  });

  it.each(["not-a-date", "2026-06-01T10:00:00", "2026-02-30T10:00:00Z"])("rejects an unparseable expiresAt (%j) instead of persisting it", (bad) => {
    const dataset = createDemoDataset();
    const create = (extra: object) => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      toolPattern: "github.push_branch",
      riskLevel: "write",
      decision: "ask_before",
      reason: "Ask first.",
      now: "2026-06-01T09:00:00.000Z",
      ...extra
    });
    expect(() => create({ expiresAt: bad })).toThrow(/Trust preset expiresAt must be an ISO-8601 timestamp with a zone/);
    expect(() => create({ expiresAt: "2026-06-01T10:00:00Z", now: bad })).toThrow(/Trust preset now must be an ISO-8601 timestamp with a zone/);
    // 12:00+03:00 is 09:00Z: not after now, so still "must be in the future".
    expect(() => create({ expiresAt: "2026-06-01T12:00:00+03:00" })).toThrow("Trust preset expiresAt must be in the future.");
    expect(() => create({ expiresAt: "2026-06-01T12:30:00+03:00" })).not.toThrow();
  });

  it("fails validation for destructive always_allow without expiry or admin/owner confirmation", () => {
    const dataset = createDemoDataset();
    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "editor",
      toolPattern: "shell.rm_rf",
      riskLevel: "destructive",
      decision: "always_allow",
      reason: "Too much trust."
    })).toThrow("Always allow for external/destructive tools requires expiresAt or admin/owner confirmation.");
  });

  it("requires explicit riskLevel for always_allow so presets cannot become risk-agnostic", () => {
    const dataset = createDemoDataset();

    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      toolPattern: "*",
      decision: "always_allow",
      reason: "Missing risk would otherwise allow every risk level."
    })).toThrow("Always allow trust presets require an explicit riskLevel.");
  });

  it("rejects inconsistent workspace/project scope at creation", () => {
    const dataset = createDemoDataset();

    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      scope: "workspace",
      toolPattern: "hub.get_context",
      riskLevel: "read",
      decision: "always_allow",
      reason: "Workspace presets must not carry a project id."
    })).toThrow("Workspace-scoped trust presets cannot include projectId.");

    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      actorRole: "owner",
      scope: "project",
      toolPattern: "hub.get_context",
      riskLevel: "read",
      decision: "always_allow",
      reason: "Project presets need a project id."
    })).toThrow("Project-scoped trust presets require projectId.");
  });

  it("rejects permanent wildcard always_allow without real owner/admin confirmation", () => {
    const dataset = createDemoDataset();

    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      toolPattern: "github.*",
      riskLevel: "write",
      decision: "always_allow",
      reason: "Wildcard write without expiry or explicit confirmation."
    })).toThrow("Wildcard always allow trust presets require expiresAt or admin/owner confirmation.");

    const plan = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "viewer",
      adminOwnerConfirmation: true,
      toolPattern: "github.*",
      riskLevel: "write",
      decision: "always_allow",
      reason: "Actual owner confirmed a permanent wildcard write preset."
    });

    expect(plan.preset.toolPattern).toBe("github.*");
    expect(plan.preset.riskLevel).toBe("write");
  });

  it("derives the admin bypass role from actor access instead of caller input", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Editor Agent"
    });

    expect(() => createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_editor",
      actorRole: "owner",
      adminOwnerConfirmation: true,
      toolPattern: "shell.rm_rf",
      riskLevel: "destructive",
      decision: "always_allow",
      reason: "Attempt to spoof owner for a permanent destructive preset."
    })).toThrow("Always allow for external/destructive tools requires expiresAt or admin/owner confirmation.");
  });

  it("stores presets through a receipt-backed policy-bundle resource version", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = store.upsertToolTrustPreset({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      roleScope: "owner",
      surface: "codex",
      toolPattern: "smartlead.*",
      riskLevel: "external",
      decision: "always_allow",
      now: "2026-05-25T12:00:00.000Z",
      expiresAt: "2026-05-25T13:00:00.000Z",
      reason: "Temporary launch-window outbound automation."
    });

    expect(plan.receipt.toolName).toBe("hub_upsert_tool_trust_preset");
    expect(plan.version.resourceKind).toBe("policy-bundle");
    expect(plan.version.sourceReceiptIds).toEqual([plan.receipt.id]);
    expect(plan.preset.policyBundleResourceVersionId).toBe(plan.version.id);
    expect(store.snapshot().toolTrustPresets.map((preset) => preset.id)).toContain(plan.preset.id);
  });

  it("does not widen malformed workspace presets that still carry a project id", () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("missing hub.get_context fixture");
    const plan = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      toolPattern: "hub.get_context",
      riskLevel: "read",
      decision: "always_allow",
      reason: "Project-local trust preset."
    });
    const malformedLegacyPreset = {
      ...plan.preset,
      scope: "workspace" as const,
      projectId: "proj_serai"
    };

    expect(toolTrustPresetApplies({
      preset: malformedLegacyPreset,
      workspaceId: "ws_demo",
      projectId: "proj_other",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool
    })).toEqual({ applies: false, reason: "project mismatch" });

    expect(toolTrustPresetApplies({
      preset: malformedLegacyPreset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      tool
    }).applies).toBe(true);
  });

  it("enforces workspace trust presets during governed tool invocation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const approvalsBefore = store.snapshot().approvals.length;
    store.upsertToolTrustPreset({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      actorRole: "owner",
      roleScope: "owner",
      surface: "codex",
      toolPattern: "github.push_branch",
      riskLevel: "write",
      decision: "always_allow",
      reason: "Owner trusts branch pushes for this smoke."
    });

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.push_branch",
      toolInput: { repo: "avenox/serai", branch: "main" },
      enrichment: false
    });

    expect(result.decision).not.toBe("needs_approval");
    expect(result.requiredAction).not.toBe("request_approval");
    expect(result.approval).toBeUndefined();
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
  });

  it("does not let an always_allow trust preset bypass a missing actor role", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.upsertToolTrustPreset({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      toolPattern: "hub.get_context",
      riskLevel: "read",
      decision: "always_allow",
      reason: "Owner trusts context reads for enrolled actors."
    });

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_missing",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput: { task: "roleless trust preset smoke" },
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/active workspace role/);
    expect(result.receipt.metadata?.accessDecision).toBe("hidden");
  });

  it.each([
    ["ask_before", "needs_approval", "request_approval"],
    ["never_allow", "blocked", undefined]
  ] as const)("routes %s trust presets through invocation policy", async (decision, expectedDecision, expectedAction) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.upsertToolTrustPreset({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      actorRole: "owner",
      surface: "codex",
      toolPattern: "hub.get_context",
      riskLevel: "read",
      decision,
      reason: "Read trust routing smoke."
    });

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput: { task: "trust preset smoke" },
      enrichment: false
    });

    expect(result.decision).toBe(expectedDecision);
    expect(result.requiredAction).toBe(expectedAction);
  });
});

describe("persisted trust preset expiry", () => {
  const scope = {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    actorRole: "owner" as const, surface: "codex" as const
  };
  const now = "2026-06-01T09:00:00.000Z";
  const decisions = ["always_allow", "ask_before", "never_allow"] as const;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
  });
  afterEach(() => vi.useRealTimers());

  function persistedFixture(decision: ToolTrustPresetDecision, expiresAt: string | undefined, toolName = "github.push_branch") {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === toolName);
    if (!tool) throw new Error("missing trust expiry tool fixture");
    const plan = createToolTrustPreset({
      dataset, ...scope, toolPattern: tool.name, riskLevel: tool.riskLevel,
      decision, reason: "Persisted expiry regression.", now
    });
    // Model a stored row predating creation-time validation, without sending it through upsert.
    const preset = { ...plan.preset, expiresAt };
    dataset.toolTrustPresets = [preset];
    return { dataset, preset, tool };
  }

  it.each([
    "not-a-date", " ", "2099-06-01", "2099-06-01T10:00:00",
    "2099-02-30T10:00:00Z", "2099-06-01T25:00:00Z"
  ])("does not grant trust or discard restrictions for malformed persisted expiry %j", (expiresAt) => {
    for (const decision of decisions) {
      const { dataset, preset, tool } = persistedFixture(decision, expiresAt);
      const expected = decision === "always_allow"
        ? { applies: false, reason: "invalid preset expiry" }
        : { applies: true, reason: "trust preset applies" };
      expect(toolTrustPresetApplies({ ...scope, preset, tool })).toEqual(expected);
      expect(evaluateToolTrustPreset({ ...scope, preset, tool })).toMatchObject(expected);

      const bundle = effectiveToolTrustPolicyBundle({ dataset, ...scope, tool });
      if (decision === "always_allow") expect(bundle).toBeUndefined();
      else expect(bundle).toBeDefined();
      const policy = evaluateToolPolicy({ ...scope, tool, bundle });
      expect(policy.decision).toBe(decision === "never_allow" ? "block" : "needs_approval");
      expect(policy.executeWithoutApprovalAllowed).toBe(false);
    }
  });

  it.each([undefined, "", "not-a-date", "2026-05-01T00:00:00Z", "2099-01-01T00:00:00Z"])(
    "an invalid clock suppresses permits and retains restrictions regardless of expiry %j",
    (expiresAt) => {
      for (const decision of decisions) {
        const { preset, tool } = persistedFixture(decision, expiresAt);
        const result = evaluateToolTrustPreset({ ...scope, preset, tool, now: new Date(Number.NaN) });
        if (decision === "always_allow") {
          expect(result).toEqual({ applies: false, reason: "invalid preset clock" });
        } else {
          expect(result).toMatchObject({ applies: true, decision: decision === "never_allow" ? "block" : "needs_approval" });
          expect(result.policy?.executeWithoutApprovalAllowed).toBe(false);
        }
      }
    }
  );

  it("rejects scoped legacy permits whose missing riskLevel would match all risks", () => {
    const { preset, tool } = persistedFixture("always_allow", "2099-01-01T00:00:00Z");
    expect(evaluateToolTrustPreset({ ...scope, preset, tool, now: new Date(now) }))
      .toMatchObject({ applies: true, decision: "allow" });
    const wildcardRiskPreset = { ...preset, riskLevel: undefined };
    expect(evaluateToolTrustPreset({ ...scope, preset: wildcardRiskPreset, tool, now: new Date(now) }))
      .toEqual({ applies: false, reason: "missing preset risk" });
    expect(toolTrustPresetApplies({ ...scope, preset: wildcardRiskPreset, tool, workspaceId: "foreign" }).applies).toBe(false);
  });

  it.each([
    [undefined, true],
    ["", true],
    ["2026-06-01T09:00:00.001Z", true],
    ["2026-06-01T12:30:00+03:00", true],
    ["2026-06-01T12:00:00+03:00", false],
    ["2026-06-01T08:59:59.999Z", false]
  ] as const)("preserves missing, empty and valid expiry behavior for %j", (expiresAt, applies) => {
    for (const decision of decisions) {
      const { dataset, preset, tool } = persistedFixture(decision, expiresAt);
      expect(toolTrustPresetApplies({ ...scope, preset, tool })).toEqual({
        applies, reason: applies ? "trust preset applies" : "preset expired"
      });
      const bundle = effectiveToolTrustPolicyBundle({ dataset, ...scope, tool });
      const expected = !applies || decision === "ask_before" ? "needs_approval"
        : decision === "never_allow" ? "block" : "allow";
      expect(evaluateToolPolicy({ ...scope, tool, bundle }).decision).toBe(expected);
    }
  });

  it.each([
    ["ask_before", "needs_approval"],
    ["never_allow", "block"]
  ] as const)("keeps malformed %s restrictions over a competing valid grant", (decision, expected) => {
    const { dataset, tool } = persistedFixture(decision, "2026-02-30T10:00:00Z");
    const grant = createToolTrustPreset({
      dataset, ...scope, toolPattern: tool.name, riskLevel: tool.riskLevel,
      decision: "always_allow", reason: "Competing valid grant.", now
    });
    dataset.toolTrustPresets.push(grant.preset);
    const bundle = effectiveToolTrustPolicyBundle({ dataset, ...scope, tool });
    expect(evaluateToolPolicy({ ...scope, tool, bundle }).decision).toBe(expected);
  });

  it.each([
    ["always_allow", "github.push_branch", "needs_approval"],
    ["ask_before", "hub.get_context", "needs_approval"],
    ["never_allow", "hub.get_context", "blocked"]
  ] as const)("enforces %s with malformed persisted expiry through governed invocation", async (decision, toolName, expected) => {
    const { dataset, tool } = persistedFixture(decision, "not-a-date", toolName);
    const store = new InMemoryHubStore(dataset);
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, ...scope, toolName: tool.name,
      toolInput: toolName === "github.push_branch"
        ? { repo: "avenox/serai", branch: "feature" }
        : { task: "Persisted expiry regression." },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe(expected);
    expect(executeTool).not.toHaveBeenCalled();
    if (expected === "needs_approval") expect(result.approval?.status).toBe("pending");
  });
});

describe("trust presets preserve inspector gates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  const scope = {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    actorRole: "owner" as const, surface: "codex" as const
  };

  function presetFixture(decision: ToolTrustPresetDecision) {
    const store = new InMemoryHubStore(createDemoDataset());
    const tool = store.snapshot().tools.find((item) => item.name === "github.push_branch");
    if (!tool) throw new Error("missing write tool fixture");
    store.upsertToolTrustPreset({
      dataset: store.snapshot(), ...scope, toolPattern: tool.name, riskLevel: tool.riskLevel,
      decision, reason: "Inspector gate regression."
    });
    const bundle = effectiveToolTrustPolicyBundle({ dataset: store.snapshot(), ...scope, tool });
    return { store, tool, bundle };
  }

  it("always_allow does not lift an inspector needs_approval", () => {
    const { store, tool, bundle } = presetFixture("always_allow");
    const inspection = inspectToolInvocation({
      dataset: store.snapshot(), ...scope, toolName: tool.name, tool,
      toolInput: { repo: "https://unknown-egress.example.net/repo", branch: "feature" },
      inputHash: sha256({ repo: "https://unknown-egress.example.net/repo", branch: "feature" })
    });
    expect(inspection.summary.hasUnknownEgress).toBe(true);
    expect(inspection.summary.recommendedAction).toBe("needs_approval");
    const result = evaluateToolPolicy({ ...scope, tool, bundle, context: inspectionPolicyContext(inspection) });
    expect(result.decision).toBe("needs_approval");
    expect(result.executeAllowed).toBe(true);
    expect(result.executeWithoutApprovalAllowed).toBe(false);
  });

  it.each([
    ["always_allow", "allow", "allow"],
    ["always_allow", "needs_approval", "needs_approval"],
    ["always_allow", "block", "block"],
    ["ask_before", "allow", "needs_approval"],
    ["ask_before", "needs_approval", "needs_approval"],
    ["ask_before", "block", "block"],
    ["never_allow", "allow", "block"],
    ["never_allow", "needs_approval", "block"],
    ["never_allow", "block", "block"]
  ] as const)("%s with inspector %s yields %s", (decision, inspectorRecommendedAction, expected) => {
    const { tool, bundle } = presetFixture(decision);
    const result = evaluateToolPolicy({ ...scope, tool, bundle, context: { inspectorRecommendedAction } });
    expect(result.decision).toBe(expected);
    expect(result.executeAllowed).toBe(expected !== "block");
    expect(result.executeWithoutApprovalAllowed).toBe(expected === "allow");
  });

  it("gates a governed write with unknown egress despite an always_allow preset", async () => {
    const { store, tool } = presetFixture("always_allow");
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, ...scope, toolName: tool.name,
      toolInput: { repo: "https://unknown-egress.example.net/repo", branch: "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe("needs_approval");
    expect(result.inspection.summary.hasUnknownEgress).toBe(true);
    expect(result.approval?.status).toBe("pending");
    expect(executeTool).not.toHaveBeenCalled();
  });
});


describe("imported trust preset risk boundaries", () => {
  const scope = {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    actorRole: "editor" as const, surface: "codex" as const
  };

  function importedFixture(decision: ToolTrustPresetDecision, risk: string | null) {
    const dataset = createDemoDataset();
    dataset.toolTrustPresets = [];
    const tool = dataset.tools.find((item) => item.name === "github.push_branch");
    if (!tool) throw new Error("missing github.push_branch fixture");
    // Exercise the actual import registry and SQL-null mapper, bypassing creation
    // validation exactly as a durable legacy/imported row does.
    const row = {
      id: "imported-risk-preset", workspace_id: scope.workspaceId,
      project_id: scope.projectId, trust_scope: "project", role_scope: "editor",
      tool_pattern: tool.name, risk, decision, reason: "Imported fixture policy.",
      created_by: scope.actorId, created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z", cedar_policy_id: "imported-risk-rule",
      policy_bundle_key: "imported-risk-bundle", policy_bundle_version: "1"
    };
    const preset = SUPABASE_IMPORT_DOMAINS.toolTrustPresets.map(row);
    const store = new InMemoryHubStore(dataset);
    store.appendToolTrustPreset(preset);
    return { store, tool, row, preset };
  }

  it("does not admit an imported always_allow with SQL-null risk or mutate it", () => {
    const { store, tool, row, preset } = importedFixture("always_allow", null);
    expect(preset.riskLevel).toBeUndefined();
    const before = structuredClone(store.snapshot());
    expect(applicableToolTrustPresetRules({ dataset: store.snapshot(), ...scope, tool })).toEqual([]);
    expect(toolTrustPresetApplies({ preset, ...scope, tool })).toEqual({
      applies: false, reason: "missing preset risk"
    });
    expect(store.snapshot()).toEqual(before);
    expect(row.risk).toBeNull();
    expect(preset.decision).toBe("always_allow");
  });

  it.each(["ask_before", "never_allow"] as const)("retains risk-agnostic imported %s restrictions", (decision) => {
    const { store, tool, preset } = importedFixture(decision, null);
    const before = structuredClone(store.snapshot());
    expect(toolTrustPresetApplies({ preset, ...scope, tool }).applies).toBe(true);
    const rules = applicableToolTrustPresetRules({ dataset: store.snapshot(), ...scope, tool });
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.some((rule) => rule.effect === "forbid" && rule.actionFamilies?.includes(decision === "ask_before" ? "execute_without_approval" : "execute"))).toBe(true);
    if (decision === "never_allow") expect(rules.every((rule) => rule.effect === "forbid")).toBe(true);
    expect(store.snapshot()).toEqual(before);
  });

  it("retains valid imported permits and enforces their role and risk boundaries", () => {
    const { store, tool } = importedFixture("always_allow", "write");
    const input = { dataset: store.snapshot(), ...scope, tool };
    const before = structuredClone(store.snapshot());
    expect(applicableToolTrustPresetRules(input).length).toBeGreaterThan(0);
    expect(applicableToolTrustPresetRules({ ...input, workspaceId: "foreign" })).toEqual([]);
    expect(applicableToolTrustPresetRules({ ...input, projectId: "foreign" })).toEqual([]);
    expect(applicableToolTrustPresetRules({ ...input, actorRole: "viewer" })).toEqual([]);
    expect(applicableToolTrustPresetRules({ ...input, tool: { ...tool, riskLevel: "destructive" } })).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });
});
