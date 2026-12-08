import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_LIFETIME_METADATA_KEY, expiredApprovalCandidatesFromDataset } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  buildRecipeReadiness,
  exportRecipeManifestProjection,
  parseRecipeManifestProjection,
  resolveRecipe,
  validateRecipeManifest
} from "../src/recipes.js";
import type { RecipeManifest } from "../src/types.js";

function manifest(overrides: Partial<RecipeManifest> = {}): RecipeManifest {
  return {
    version: "serai.recipe.v1",
    title: "Release Review",
    description: "Review a release candidate through connected-agent execution.",
    purpose: "Create a governed review plan.",
    params: [{ name: "branch", type: "string", required: true }],
    requiredTools: [{ name: "hub.get_context", required: true }],
    approvalPolicy: { mode: "inherit" },
    receiptPolicy: { mode: "standard", required: true },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["codex", "cli"],
    steps: [{ id: "load", title: "Load context", type: "context" }],
    ...overrides
  };
}

describe("capability recipes", () => {
  it.each([
    { graph: [["a", ["a"]]] },
    { graph: [["a", ["b"]], ["b", ["a"]]] },
    { graph: [["a", ["b", "b"]], ["b", []]] }
  ])("rejects invalid declared dependency graphs $graph", ({ graph }) => {
    const source = manifest({ steps: graph.map(([id, dependsOn]) => ({
      id: id as string, title: id as string, type: "manual", dependsOn: dependsOn as string[]
    })) });
    const before = structuredClone(source);
    expect(validateRecipeManifest(source).valid).toBe(false);
    expect(source).toEqual(before);
  });

  it("blocks legacy cyclic recipes before planning without changing history", () => {
    const dataset = createDemoDataset();
    const version = dataset.recipeVersions[0]!;
    version.manifest = manifest({ params: [], requiredTools: [], steps: [
      { id: "a", title: "A", type: "manual", dependsOn: ["b"] },
      { id: "b", title: "B", type: "manual", dependsOn: ["a"] }
    ] });
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(buildRecipeReadiness({ dataset, workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", surface: "codex", manifest: version.manifest }).status).toBe("blocked");
    expect(() => store.planRecipeRun({ workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", surface: "codex", recipeId: version.recipeId, versionId: version.id
    })).toThrow(/dependency cycle/);
    expect(store.snapshot()).toEqual(before);
  });

  it("rejects malformed dependency arrays and null steps without throwing", () => {
    for (const steps of [[null], [{ id: "a", title: "A", type: "manual", dependsOn: 42 }],
      [{ id: "a", title: "A", type: "manual", dependsOn: [null] }]]) {
      expect(validateRecipeManifest({ ...manifest(), steps }).valid).toBe(false);
    }
  });

  it.each([
    { steps: [null] }, { steps: [{ id: "", title: "Empty", type: "manual" }] },
    { steps: [{ id: "a", title: "A", type: "manual" }, { id: "a", title: "Duplicate", type: "manual" }] }
  ])("refuses malformed legacy graphs before writing a run $steps", ({ steps }) => {
    const dataset = createDemoDataset();
    const version = dataset.recipeVersions[0]!;
    version.manifest = { ...manifest({ params: [], requiredTools: [] }), steps } as RecipeManifest;
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    expect(buildRecipeReadiness({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      surface: "codex", manifest: version.manifest }).status).toBe("blocked");
    expect(() => store.planRecipeRun({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      surface: "codex", recipeId: version.recipeId, versionId: version.id })).toThrow(/Invalid recipe dependencies/);
    expect(store.snapshot()).toEqual(before);
  });

  it("round-trips acyclic forward references and diamonds through both projections", () => {
    const source = manifest({ steps: [
      { id: "a", title: "A", type: "manual", dependsOn: ["b", "c"] },
      { id: "b", title: "B", type: "manual", dependsOn: ["d"] },
      { id: "c", title: "C", type: "manual", dependsOn: ["d"] },
      { id: "d", title: "D", type: "manual" },
      { id: "independent", title: "Independent", type: "manual" }
    ] });
    for (const format of ["json", "yaml"] as const) {
      const result = validateRecipeManifest(parseRecipeManifestProjection(exportRecipeManifestProjection(source, format), format));
      expect(result).toMatchObject({ valid: true, errors: [], manifest: source });
    }
  });

  it("rejects a non-object manifest with an exact error", () => {
    expect(validateRecipeManifest("not-json")).toEqual({
      valid: false,
      errors: ["manifest: expected object."]
    });
  });

  it("collects malformed manifest errors without returning a normalized manifest", () => {
    const result = validateRecipeManifest({
      version: "serai.recipe.v0",
      title: " ",
      description: "",
      purpose: "",
      params: [
        { name: "mode", type: "string" },
        { name: "mode", type: "bogus" },
        "not-a-param"
      ],
      requiredConnectors: [{ provider: "" }],
      requiredTools: [{ name: "" }],
      approvalPolicy: { mode: "sometimes" },
      receiptPolicy: { mode: "raw" },
      retryPolicy: { maxAttempts: 0 },
      targetSurfaces: ["pager" as never],
      steps: [
        { id: "load", title: "Load", type: "context" },
        { id: "load", title: "", type: "tool" },
        { id: "push", title: "Push", type: "tool", toolName: "github.push_branch", dependsOn: ["missing"] },
        { id: "shell", title: "Shell", type: "manual", command: "rm -rf /tmp/nope" },
        "not-a-step"
      ]
    });

    expect(result.valid).toBe(false);
    expect(result.manifest).toBeUndefined();
    expect(result.errors).toEqual([
      "version: expected serai.recipe.v1.",
      "title: required string.",
      "description: required string.",
      "purpose: required string.",
      "params[1].name: duplicate param name 'mode'.",
      "params[1].type: unsupported param type 'bogus'.",
      "params[2]: expected object.",
      "requiredConnectors[0].provider: required string.",
      "requiredTools[0].name: required string.",
      "approvalPolicy.mode: expected inherit, always, or never.",
      "receiptPolicy.mode: expected standard or verbose.",
      "retryPolicy.maxAttempts: integer >= 1 required.",
      "targetSurfaces: unsupported surface 'pager'.",
      "steps[1].id: duplicate step id 'load'.",
      "steps[1].title: required string.",
      "steps[1].toolName: tool steps require a toolName.",
      "steps[3].command: recipes cannot directly execute local commands.",
      "steps[4]: expected object.",
      "steps.push.dependsOn: unknown dependency 'missing'."
    ]);
  });

  it("rejects secret-shaped material anywhere in the manifest", () => {
    const result = validateRecipeManifest(manifest({
      metadata: { token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
    }));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("manifest: raw secret-looking material is not allowed.");
  });

  it("fails invalid param schema with an exact error", () => {
    const result = validateRecipeManifest(manifest({
      params: [{ name: "mode", type: "select", required: true }]
    }));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("params[0].options: select params require at least one option.");
  });

  it("rejects local-path defaults for file params unless explicitly allowed", () => {
    const result = validateRecipeManifest(manifest({
      params: [{ name: "report", type: "file", default: "./report.md" }]
    }));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("params[0].default: file params cannot default to a local path unless allowLocalPathDefault is true.");
    expect(validateRecipeManifest(manifest({
      params: [{ name: "report", type: "file", default: "./report.md", allowLocalPathDefault: true }]
    }))).toMatchObject({ valid: true });
  });

  it("reports missing connectors as blocked readiness", () => {
    const dataset = createDemoDataset();
    const ready = buildRecipeReadiness({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      manifest: manifest({
        requiredConnectors: [{ provider: "composio", appSlug: "linear", required: true }]
      }),
      paramValues: { branch: "main" }
    });

    expect(ready.status).toBe("blocked");
    expect(ready.missingConnectors).toEqual(["linear"]);
  });

  it("blocks readiness when a required tool is not allowed on the current surface", () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === "hub.get_context");
    expect(tool).toBeDefined();
    tool!.allowedSurfaces = ["cli"];

    const ready = buildRecipeReadiness({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      manifest: manifest(),
      paramValues: { branch: "main" }
    });

    expect(ready.status).toBe("blocked");
    expect(ready.missingTools).toEqual(["hub.get_context"]);
    expect(ready.checks).toContainEqual({
      status: "blocked",
      kind: "tool",
      ref: "hub.get_context",
      reason: "Required tool is not available on surface codex."
    });
  });

  it("prefers an active surface-eligible tool when an older duplicate is disabled", () => {
    const dataset = createDemoDataset();
    const active = dataset.tools.find((item) => item.name === "hub.get_context");
    expect(active).toBeDefined();
    dataset.tools.unshift({ ...active!, id: "tool_get_context_disabled_old", status: "disabled" });

    const ready = buildRecipeReadiness({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      manifest: manifest(),
      paramValues: { branch: "main" }
    });

    expect(ready.status).toBe("ready");
    expect(ready.missingTools).toEqual([]);
    expect(ready.checks).toContainEqual({
      status: "ready",
      kind: "tool",
      ref: "hub.get_context",
      reason: "Required tool is available."
    });
  });

  it("does not hard-block plan readiness on recipe targetSurfaces", () => {
    // Regression (R5 gate): recipes are planned from the managed-agent tunnel
    // (surface "claude-managed-agent"), an orchestration surface that legitimately plans
    // recipes targeting [codex,cli,mcp]. targetSurfaces is validated at recipe creation but is
    // NOT a plan-readiness hard-block; an earlier enforcement broke hub_plan_recipe_run over the
    // tunnel. Required-tool allowedSurfaces IS still enforced (see the tool test above).
    const ready = buildRecipeReadiness({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "web", // outside targetSurfaces, but must not be policy-blocked at readiness
      manifest: manifest({ targetSurfaces: ["codex", "cli"] }),
      paramValues: { branch: "main" }
    });

    expect(ready.policyBlocks ?? []).toEqual([]);
    expect(ready.checks).not.toContainEqual(expect.objectContaining({ kind: "policy" }));
  });

  it("fails closed for declared fact and memory prerequisites until their reference semantics exist", () => {
    const ready = buildRecipeReadiness({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      manifest: manifest({
        requiredFacts: ["confirmed-brand-voice"],
        requiredMemories: ["customer-preferences"],
        requiredTools: []
      }),
      paramValues: { branch: "main" }
    });

    expect(ready.status).toBe("blocked");
    expect(ready.policyBlocks).toEqual(["fact:confirmed-brand-voice", "memory:customer-preferences"]);
    expect(ready.checks).toEqual(expect.arrayContaining([
      {
        status: "blocked",
        kind: "policy",
        ref: "fact:confirmed-brand-voice",
        reason: "Required fact readiness is unsupported until fact reference semantics are defined."
      },
      {
        status: "blocked",
        kind: "policy",
        ref: "memory:customer-preferences",
        reason: "Required memory readiness is unsupported until memory reference semantics are defined."
      }
    ]));
  });

  it.each([
    {
      name: "missing required param",
      paramValues: {},
      expectedStatus: "blocked",
      expectedChecks: [
        {
          status: "blocked",
          kind: "param",
          ref: "branch",
          reason: "Required recipe param is missing."
        }
      ]
    },
    {
      name: "provided required param",
      paramValues: { branch: "main" },
      expectedStatus: "ready",
      expectedChecks: []
    },
    {
      name: "defaulted required param",
      paramValues: {},
      expectedStatus: "ready",
      expectedChecks: []
    }
  ] as const)("handles required param readiness: $name", ({ name, paramValues, expectedStatus, expectedChecks }) => {
    const ready = buildRecipeReadiness({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      manifest: manifest({
        params: [
          {
            name: "branch",
            type: "string",
            required: true,
            ...(name === "defaulted required param" ? { default: "main" } : {})
          }
        ],
        requiredTools: []
      }),
      paramValues
    });

    expect(ready.status).toBe(expectedStatus);
    expect(ready.checks).toEqual(expectedChecks);
  });

  it("keeps a published recipe version immutable when a new import updates the recipe", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({ title: "Immutable Recipe", description: "First version." }),
      publish: true
    });
    const second = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      recipeId: first.recipe.id,
      manifest: manifest({ title: "Immutable Recipe", description: "Second version." }),
      publish: true
    });

    expect(first.version.status).toBe("published");
    expect(second.version.versionNumber).toBe(first.version.versionNumber + 1);
    expect(store.snapshot().recipeVersions.find((item) => item.id === first.version.id)?.manifest.description).toBe("First version.");
    expect(store.snapshot().recipes.find((item) => item.id === first.recipe.id)?.currentVersionId).toBe(second.version.id);
  });

  it("does not let a recipeId import overwrite a recipe from another project", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(() =>
      store.importRecipe({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        actorId: "agent_codex",
        recipeId: "recipe_release_review",
        manifest: manifest({ title: "Cross Scope Rewrite", description: "Wrong project." }),
        publish: true
      })
    ).toThrow(/different workspace\/project scope/);

    expect(store.snapshot().recipes.find((item) => item.id === "recipe_release_review")).toMatchObject({
      projectId: "proj_serai",
      slug: "governed-release-review"
    });
  });

  it("rejects invalid imports before mutating recipe, version, receipt, or resource-version state", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot();

    expect(() =>
      store.importRecipe({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        manifest: manifest({ steps: [] }),
        publish: true,
        now: "2026-06-21T12:00:00.000Z"
      })
    ).toThrow(/Invalid recipe manifest: steps: at least one step is required\./);

    const after = store.snapshot();
    expect(after.recipes).toHaveLength(before.recipes.length);
    expect(after.recipeVersions).toHaveLength(before.recipeVersions.length);
    expect(after.receipts).toHaveLength(before.receipts.length);
    expect(after.resourceVersions).toHaveLength(before.resourceVersions.length);
  });

  describe.each(["branch", "constructor", "toString", "__proto__"])("parameter presence for %s", (name) => {
    const cases: {
      label: string;
      values?: () => Record<string, unknown>;
      required?: boolean;
      default?: unknown;
      blocked: boolean;
    }[] = [
      { label: "omitted paramValues", blocked: true },
      { label: "empty JSON values", values: () => JSON.parse("{}"), blocked: true },
      { label: "own undefined", values: () => Object.fromEntries([[name, undefined]]), blocked: true },
      { label: "own JSON value", values: () => JSON.parse(`{"${name}":"main"}`), blocked: false },
      { label: "own empty string", values: () => Object.fromEntries([[name, ""]]), blocked: false },
      { label: "own zero", values: () => Object.fromEntries([[name, 0]]), blocked: false },
      { label: "own false", values: () => Object.fromEntries([[name, false]]), blocked: false },
      { label: "own null", values: () => Object.fromEntries([[name, null]]), blocked: false },
      { label: "defined default", default: "main", blocked: false },
      { label: "false default with own undefined", default: false,
        values: () => Object.fromEntries([[name, undefined]]), blocked: false },
      { label: "optional parameter", required: false, blocked: false }
    ];

    it.each(cases)("preserves import and plan behavior with $label", ({ values, required = true, default: defaultValue, blocked }) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const source = manifest({
        params: [{ name, type: "json", required, default: defaultValue }],
        requiredTools: []
      });
      expect(validateRecipeManifest(source)).toMatchObject({ valid: true, errors: [] });
      const imported = store.importRecipe({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        manifest: source, publish: true
      });
      expect(imported.validation.valid).toBe(true);
      const paramValues = values?.();
      const result = store.planRecipeRun({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        surface: "codex", recipeId: imported.recipe.id,
        ...(values ? { paramValues } : {})
      });

      expect(result.plan.readiness.status).toBe(blocked ? "blocked" : "ready");
      expect(result.plan.readiness.checks).toEqual(blocked ? [{
        status: "blocked", kind: "param", ref: name, reason: "Required recipe param is missing."
      }] : []);
      expect(result.plan.status).toBe(blocked ? "blocked" : "waiting_agent");
      expect(result.receipt.status).toBe(blocked ? "blocked" : "planned");
      expect(result.plan.paramValues).toEqual(paramValues ?? {});
      expect(result.approval).toBeUndefined();
      const events = store.snapshot().runEvents.filter((event) => event.runId === result.run.id);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ eventType: "RecipeLoaded", status: blocked ? "blocked" : "running" }),
        expect.objectContaining({ eventType: "RecipeRunStarted", status: blocked ? "blocked" : "running" })
      ]));
    });
  });

  it("plans a recipe run with run events and approval when required tools are gated", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const imported = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({
        title: "Approval Recipe",
        requiredTools: [{ name: "github.push_branch", required: true, riskLevel: "write" }],
        steps: [
          { id: "load", title: "Load context", type: "context" },
          { id: "push", title: "Push branch", type: "tool", toolName: "github.push_branch", dependsOn: ["load"] }
        ]
      }),
      publish: true
    });

    const result = store.planRecipeRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      recipeId: imported.recipe.id,
      paramValues: { branch: "main" }
    });

    expect(result.plan.status).toBe("waiting_approval");
    expect(result.approval?.toolName).toBe("recipe.approval-recipe");
    expect(store.snapshot().runEvents.some((event) => event.eventType === "RecipeLoaded" && event.runId === result.run.id)).toBe(true);
    expect(store.snapshot().runEvents.some((event) => event.eventType === "RecipeRunStarted" && event.runId === result.run.id)).toBe(true);
    expect(store.snapshot().runEvents.some((event) => event.eventType === "ApprovalRequired" && event.approvalId === result.approval?.id)).toBe(true);
  });

  it("plans a recipe run with approval when the recipe policy always gates execution", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const imported = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({
        title: "Operator Gate Recipe",
        requiredTools: [],
        approvalPolicy: {
          mode: "always",
          reason: "Operator gate",
          riskLevel: "destructive"
        },
        steps: [
          { id: "approve", title: "Approve operation", type: "approval" },
          { id: "record", title: "Record result", type: "manual", dependsOn: ["approve"] }
        ]
      }),
      publish: true,
      now: "2026-06-21T12:00:00.000Z"
    });

    const result = store.planRecipeRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      recipeId: imported.recipe.id,
      paramValues: { branch: "main" },
      now: "2026-06-21T12:01:00.000Z"
    });

    expect(result.plan.status).toBe("waiting_approval");
    expect(result.plan.approvalId).toBe(result.approval?.id);
    expect(result.plan.readiness).toMatchObject({
      status: "needs_approval",
      approvalGates: ["Operator Gate Recipe"]
    });
    expect(result.plan.stepPlan).toEqual([
      expect.objectContaining({ id: "approve", status: "approval_required", type: "approval" }),
      expect.objectContaining({ id: "record", status: "pending_agent", dependsOn: ["approve"] })
    ]);
    expect(result.approval).toMatchObject({
      toolName: "recipe.operator-gate-recipe",
      reason: "Operator gate",
      riskLevel: "destructive",
      inputHash: sha256({
        recipeId: imported.recipe.id,
        versionId: imported.version.id,
        paramValues: { branch: "main" }
      }),
      metadata: {
        recipeId: imported.recipe.id,
        recipeVersionId: imported.version.id,
        readiness: expect.objectContaining({ status: "needs_approval" })
      }
    });
    expect(result.approvalReceipt).toMatchObject({
      toolName: "hub_request_approval",
      status: "blocked",
      riskLevel: "destructive"
    });
    expect(result.receipt).toMatchObject({
      toolName: "hub_plan_recipe_run",
      status: "planned",
      metadata: {
        recipeId: imported.recipe.id,
        recipeVersionId: imported.version.id,
        runId: result.run.id,
        readiness: "needs_approval",
        approvalId: result.approval?.id
      }
    });
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: result.run.id,
      eventType: "ApprovalRequired",
      status: "waiting_approval",
      approvalId: result.approval?.id,
      receiptId: result.approvalReceipt?.id
    }));
  });

  it("plans a blocked recipe run without requesting approval when readiness fails before gated tools", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const imported = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({
        title: "Blocked Param Recipe",
        requiredTools: [{ name: "github.push_branch", required: true, riskLevel: "write" }],
        steps: [
          { id: "load", title: "Load context", type: "context" },
          { id: "push", title: "Push branch", type: "tool", toolName: "github.push_branch", dependsOn: ["load"] }
        ]
      }),
      publish: true,
      now: "2026-06-21T12:00:00.000Z"
    });

    const result = store.planRecipeRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      recipeId: imported.recipe.id,
      now: "2026-06-21T12:01:00.000Z"
    });

    expect(result.plan.status).toBe("blocked");
    expect(result.plan.approvalId).toBeUndefined();
    expect(result.approval).toBeUndefined();
    expect(result.approvalReceipt).toBeUndefined();
    expect(result.plan.readiness.checks).toContainEqual({
      status: "blocked",
      kind: "param",
      ref: "branch",
      reason: "Required recipe param is missing."
    });
    expect(result.plan.readiness.approvalGates).toContain("github.push_branch");
    expect(result.plan.stepPlan).toEqual([
      expect.objectContaining({ id: "load", status: "blocked" }),
      expect.objectContaining({ id: "push", status: "blocked", dependsOn: ["load"], toolName: "github.push_branch" })
    ]);
    expect(result.receipt).toMatchObject({
      toolName: "hub_plan_recipe_run",
      status: "blocked",
      metadata: {
        recipeId: imported.recipe.id,
        recipeVersionId: imported.version.id,
        runId: result.run.id,
        readiness: "blocked",
        approvalId: undefined
      }
    });
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: result.run.id,
      eventType: "RecipeLoaded",
      status: "blocked"
    }));
    expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: result.run.id,
      eventType: "RecipeRunStarted",
      status: "blocked",
      receiptId: result.receipt.id
    }));
    expect(store.snapshot().runEvents).not.toContainEqual(expect.objectContaining({
      runId: result.run.id,
      eventType: "ApprovalRequired"
    }));
  });

  it("round-trips JSON and YAML projections", () => {
    const source = manifest({ title: "Projection Recipe" });
    const yaml = exportRecipeManifestProjection(source, "yaml");
    const json = exportRecipeManifestProjection(source, "json");

    expect(validateRecipeManifest(parseRecipeManifestProjection(yaml, "yaml"))).toMatchObject({ valid: true });
    expect(validateRecipeManifest(parseRecipeManifestProjection(json, "json"))).toMatchObject({ valid: true });
  });
});

describe("planRecipeRun — the approval it opens must be reachable by the expiry sweep", () => {
  const NOW = "2026-09-18T18:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function gatedRecipeRun() {
    const store = new InMemoryHubStore(createDemoDataset());
    const imported = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({
        title: "Sweepable Gate Recipe",
        requiredTools: [],
        approvalPolicy: { mode: "always", reason: "Operator gate", riskLevel: "destructive" },
        steps: [{ id: "approve", title: "Approve operation", type: "approval" }]
      }),
      publish: true,
      now: NOW
    });
    return {
      store,
      result: store.planRecipeRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        recipeId: imported.recipe.id,
        paramValues: { branch: "main" },
        now: NOW
      })
    };
  }

  it("stamps the default wait lifetime so the request cannot stay pending for ever", () => {
    const { result } = gatedRecipeRun();
    expect(result.approval?.expiresAt).toBe(new Date(Date.parse(NOW) + 7 * 24 * 3_600_000).toISOString());
  });

  it("carries no gate grant marker: this grant is consumed by the recipe runner, not the tool gate", () => {
    const { result } = gatedRecipeRun();
    expect(result.approval?.metadata?.[APPROVAL_LIFETIME_METADATA_KEY]).toBeUndefined();
  });

  it("is selected by the expiry sweep once its wait deadline has passed", () => {
    const { store, result } = gatedRecipeRun();
    const deadlineMs = Date.parse(NOW) + 7 * 24 * 3_600_000;

    expect(expiredApprovalCandidatesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: new Date(deadlineMs - 1).toISOString()
    }).map((item) => item.id)).not.toContain(result.approval!.id);

    expect(expiredApprovalCandidatesFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: new Date(deadlineMs).toISOString()
    }).map((item) => item.id)).toContain(result.approval!.id);
  });
});

describe("resolveRecipe — a slug is looked up the way import derives it", () => {
  function importedStore() {
    const store = new InMemoryHubStore(createDemoDataset());
    const { recipe } = store.importRecipe({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      manifest: manifest({ title: "Slug Lookup Review" }),
      publish: true
    });
    return { store, recipe };
  }
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

  it("derives the stored slug from the title", () => {
    expect(importedStore().recipe.slug).toBe("slug-lookup-review");
  });

  it.each(["slug-lookup-review", "  slug-lookup-review\n", "SLUG-LOOKUP-REVIEW", "Slug Lookup Review"])(
    "finds the recipe for %j",
    (slug) => {
      const { store, recipe } = importedStore();
      expect(resolveRecipe(store.snapshot(), { ...scope, slug })?.id).toBe(recipe.id);
    }
  );

  it.each(["", "   ", "!!!", "recipe", "other-recipe"])("finds nothing for %j", (slug) => {
    const { store } = importedStore();
    expect(resolveRecipe(store.snapshot(), { ...scope, slug })).toBeUndefined();
  });

  it("plans a run for the recipe named the way its title is written", () => {
    const { store, recipe } = importedStore();
    const plan = store.planRecipeRun({
      ...scope, actorId: "agent_codex", surface: "codex", slug: "Slug Lookup Review", paramValues: { branch: "main" }
    });
    expect(plan.recipe.id).toBe(recipe.id);
  });
});


describe("recipe reference precedence", () => {
  it("prefers an exact stored slug and recipe id over a normalized title match", () => {
    const dataset = createDemoDataset();
    const template = dataset.recipes[0]!;
    dataset.recipes = [
      { ...template, id: "normalized", title: "A normalized candidate", slug: "release-review" },
      { ...template, id: "exact", title: "Z exact candidate", slug: "Release Review" }
    ];
    const scope = { workspaceId: template.workspaceId, projectId: template.projectId };
    expect(resolveRecipe(dataset, { ...scope, slug: "Release Review" })?.id).toBe("exact");
    expect(resolveRecipe(dataset, { ...scope, slug: "  Release Review\n" })?.id).toBe("exact");
    expect(resolveRecipe(dataset, { ...scope, recipeId: "exact", slug: "release-review" })?.id).toBe("exact");
  });
});
