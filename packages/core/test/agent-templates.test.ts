import "../src/scheduler-runners.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resolveActorAccess } from "../src/access.js";
import * as templateLifecycle from "../src/agent-templates.js";
import {
  exportAgentTemplateManifestProjection,
  parseAgentTemplateManifestProjection,
  resolveAgentTemplate,
  validateAgentTemplateManifest,
  type AgentTemplateInstallPlanStep
} from "../src/agent-templates.js";
import { createDemoDataset } from "../src/fixtures.js";
import { effectiveModeEnforcement, type ModeName } from "../src/modes.js";
import { TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT } from "../src/sdk-evolution.js";
import { invokeToolThroughHub } from "../src/tool-router/orchestrator.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type {
  AgentTemplateManifest,
  AgentTemplateModeName,
  RecipeManifest,
  TemplateDatasetSpec,
  TemplateDocumentSpec,
  TemplateOperationSpec
} from "../src/types.js";

// AgentTemplateModeName (types/entities.ts) mirrors ModeName (modes.ts) because the
// types layer cannot import a runtime module. These pins fail tsc the moment either
// union gains or loses a member without the other.
type Extends<A, B> = A extends B ? true : false;
type Expect<T extends true> = T;
type _TemplateModeCoversModeName = Expect<Extends<ModeName, AgentTemplateModeName>>;
type _ModeNameCoversTemplateMode = Expect<Extends<AgentTemplateModeName, ModeName>>;
const mirroredTemplateMode: AgentTemplateModeName = "dogfood";

const inlineRecipe: RecipeManifest = {
  version: "serai.recipe.v1",
  title: "Morning briefing",
  description: "Compile the operator's morning briefing.",
  purpose: "Summarize overnight activity into a single brief.",
  params: [],
  steps: [
    { id: "collect", title: "Collect overnight runs", type: "context" },
    { id: "draft", title: "Draft the brief", type: "manual", dependsOn: ["collect"] }
  ]
};

function campaignDataset(overrides: Partial<TemplateDatasetSpec> = {}): TemplateDatasetSpec {
  return {
    name: "Campaign performance",
    slug: "campaign-performance",
    description: "Per-channel campaign observations.",
    rowSchema: {
      type: "object",
      properties: {
        impressions: { type: "integer" },
        spend: { type: "number" },
        creative: { type: "string" }
      },
      required: ["impressions", "spend"]
    },
    dims: ["channel", "campaign_id"],
    ...overrides
  };
}

function campaignRunbook(overrides: Partial<TemplateDocumentSpec> = {}): TemplateDocumentSpec {
  return {
    path: "runbooks/campaign-report.md",
    title: "Campaign report runbook",
    content: "# Campaign report\n\nUse the governed campaign dataset to compile the weekly report.\n",
    ...overrides
  };
}

function campaignOperation(overrides: Partial<TemplateOperationSpec> = {}): TemplateOperationSpec {
  return {
    name: "Campaign reporting",
    slug: "campaign-reporting",
    objective: "Review governed campaign performance and publish the weekly report.",
    status: "active",
    goalRef: "Ship the product",
    recipeRef: "morning-briefing",
    runbookDocumentRef: "runbooks/campaign-report.md",
    scheduleRef: "Weekly campaign operations",
    datasetLinks: [{ datasetRef: "campaign-performance", role: "read" }],
    kpis: [{
      key: "impressions",
      label: "Impressions",
      direction: "gte",
      target: 1_000,
      source: {
        dataset: "campaign-performance",
        aggregate: { fn: "sum", field: "values.impressions" },
        where: [
          { field: "observed_at", op: "gte", value: "$cycleStart" },
          { field: "observed_at", op: "lt", value: "$cycleEnd" }
        ]
      }
    }],
    ...overrides
  };
}

describe("AgentTemplateModeName mirror", () => {
  it("includes dogfood when ModeName does", () => {
    expect(mirroredTemplateMode).toBe("dogfood");
  });
});

function validManifest(): AgentTemplateManifest {
  return {
    version: "serai.template.v1",
    id: "solo-crypto-operator",
    templateVersion: "1.0.0",
    displayName: "Solo Crypto Operator",
    description: "An always-on operator agent for a solo crypto founder.",
    targetSurfaces: ["claude-code", "codex"],
    soul: {
      name: "Echo",
      summary: "Operational ghost for a solo founder.",
      body: "Direct, high-signal, opinions on, hedging off.",
      toneTags: ["direct", "dark-humor"],
      injectionMode: "session-start",
      appliesToSurfaces: ["claude-code"]
    },
    goal: {
      name: "Ship the product",
      description: "Bias retrieval toward shipping work.",
      sourceWeightOverrides: { repo_code: 2, docs: 1.5 },
      toolBoosts: { "github.push_branch": 1.5 },
      skillBoosts: { "deploy-runbook": 2 }
    },
    policy: {
      mode: "standard",
      seatTemplateKey: "operator",
      trustPresetOverrides: [
        { toolPattern: "github.*", riskLevel: "write", decision: "ask_before", reason: "Review pushes." }
      ]
    },
    connections: [
      {
        catalogEntrySlug: "github-composio",
        credentials: {
          provider: { credentialRef: "vault://test/github-provider" },
          webhookSecret: { prompt: true, key: "webhookSecret", label: "GitHub webhook secret" }
        },
        bindToProjectTools: true
      }
    ],
    recipes: [{ inline: inlineRecipe }, { ref: { slug: "weekly-report" } }],
    schedules: [
      { name: "Morning briefing", targetKind: "recipe", targetRef: "morning-briefing", intervalMinutes: 1440 }
    ],
    harness: {
      surface: "claude-code",
      rules: { requireHubForTools: true, enforcement: "binding", skillEveryNToolCalls: 25 }
    },
    metadata: { author: "serai" }
  };
}

describe("validateAgentTemplateManifest", () => {
  it("accepts a fully-populated manifest and returns it", () => {
    const result = validateAgentTemplateManifest(validManifest());
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.manifest).toMatchObject({ id: "solo-crypto-operator", templateVersion: "1.0.0" });
  });

  it.each([null, 0, true, {}, "archived", "ACTIVE"])("rejects invalid template operation status %j", (status) => {
    const manifest = { ...validManifest(), operations: [{ ...campaignOperation(), status }] };
    const result = validateAgentTemplateManifest(manifest);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("operations[0].status: expected one of draft, active, paused.");
  });

  it("accepts typed dataset containers without rows or ingest payloads", () => {
    const manifest = validManifest();
    manifest.datasets = [campaignDataset()];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.datasets).toEqual([campaignDataset()]);
  });

  it("accepts portable inline Markdown documents", () => {
    const manifest = validManifest();
    manifest.documents = [campaignRunbook()];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.documents).toEqual([campaignRunbook()]);
  });

  it("accepts operations with dataset links, computed KPIs, and an operation schedule", () => {
    const manifest = campaignOperationsManifest();

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.operations).toEqual([campaignOperation()]);
    expect(result.manifest?.schedules?.at(-1)).toMatchObject({
      targetKind: "operation",
      targetRef: "campaign-reporting"
    });
  });

  it("rejects unsafe operation lifecycle fields, duplicate links, unlinked KPI sources, and draft scheduled operations", () => {
    const manifest = campaignOperationsManifest();
    manifest.operations = [
      {
        ...campaignOperation({ status: "archived" as never }),
        ownerId: "agent_test",
        cycles: [],
        datasetLinks: [
          { datasetRef: "campaign-performance", role: "read" },
          { datasetRef: "campaign-performance", role: "write" }
        ]
      } as TemplateOperationSpec,
      campaignOperation({
        slug: "campaign-draft",
        status: "draft",
        scheduleRef: "Draft campaign operations",
        datasetLinks: [],
        kpis: campaignOperation().kpis
      })
    ];
    manifest.schedules = [
      { name: "Weekly campaign operations", targetKind: "operation", targetRef: "campaign-reporting", intervalMinutes: 60 },
      { name: "Draft campaign operations", targetKind: "operation", targetRef: "campaign-draft", intervalMinutes: 60 }
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "operations[0].cycles: unknown operation field.",
      "operations[0].ownerId: unknown operation field.",
      "operations[0].status: expected one of draft, active, paused.",
      "operations[0].datasetLinks[1].datasetRef: duplicate dataset link 'campaign-performance'.",
      "operations[1].kpis: computed KPI dataset 'campaign-performance' must also appear in datasetLinks.",
      "schedules[1].targetRef: template operation 'campaign-draft' must be active before it can be scheduled."
    ]));
  });

  it("rejects document lifecycle, source-binding, and secret-override fields", () => {
    const manifest = validManifest();
    manifest.documents = [{
      ...campaignRunbook(),
      sourceUri: "serai://operator-owned",
      contextSourceId: "source_test",
      rawContentRef: "vault://test/raw",
      acceptSecretRiskReason: "trust me",
      metadata: {}
    } as TemplateDocumentSpec];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "documents[0].acceptSecretRiskReason: unknown document field.",
      "documents[0].contextSourceId: unknown document field.",
      "documents[0].metadata: unknown document field.",
      "documents[0].rawContentRef: unknown document field.",
      "documents[0].sourceUri: unknown document field."
    ]));
  });

  it("rejects malformed, unsafe, non-Markdown, and duplicate document paths", () => {
    const manifest = validManifest();
    manifest.documents = [
      campaignRunbook({ path: "runbooks/campaign report.md" }),
      campaignRunbook({ path: "../campaign-report.md" }),
      campaignRunbook({ path: ".env" }),
      campaignRunbook({ path: "runbooks/campaign-report.txt" }),
      campaignRunbook()
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "documents[0].path: expected a canonical relative path.",
      "documents[1].path: expected a safe relative path without traversal segments.",
      "documents[2].path: expected a Markdown .md or .mdx path.",
      "documents[2].path: secret-bearing document paths are not allowed.",
      "documents[3].path: expected a Markdown .md or .mdx path.",
      "documents[4].path: duplicate document path 'runbooks/campaign-report.md'."
    ]));
  });

  it("rejects blank document fields and secret-looking inline content", () => {
    const manifest = validManifest();
    manifest.documents = [
      campaignRunbook({ title: " ", content: "" }),
      campaignRunbook({
        path: "runbooks/credential-check.md",
        content: "Use sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx directly."
      })
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "documents[0].title: required string.",
      "documents[0].content: required string.",
      "documents[1]: secret-looking title or content is not allowed.",
      "manifest: raw secret-looking material is not allowed."
    ]));
  });

  it("rejects rows, ingests, runtime state, and provenance fields at the dataset manifest boundary", () => {
    const manifest = validManifest();
    manifest.datasets = [
      { ...campaignDataset(), rows: [], status: "active", metadata: {} } as TemplateDatasetSpec,
      {
        ...campaignDataset({ slug: "campaign-ingests" }),
        ingests: [],
        ownerId: "agent_test",
        sourceReceiptId: "receipt_test"
      } as TemplateDatasetSpec
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "datasets[0].rows: unknown dataset field.",
      "datasets[0].status: unknown dataset field.",
      "datasets[0].metadata: unknown dataset field.",
      "datasets[1].ingests: unknown dataset field.",
      "datasets[1].ownerId: unknown dataset field.",
      "datasets[1].sourceReceiptId: unknown dataset field."
    ]));
  });

  it("rejects non-canonical, duplicate, malformed-schema, and unsafe-dimension dataset specs", () => {
    const manifest = validManifest();
    manifest.datasets = [
      campaignDataset({ slug: "Campaign Performance" }),
      campaignDataset({ name: "Duplicate" }),
      campaignDataset({
        name: "Broken shape",
        slug: "broken-shape",
        rowSchema: { type: "object", properties: {} }
      }),
      campaignDataset({ name: "Unsafe dims", slug: "unsafe-dims", dims: ["constructor"] })
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      "datasets[0].slug: expected a canonical lowercase slug.",
      "datasets[1].slug: duplicate dataset slug 'campaign-performance'.",
      "datasets[2].rowSchema: Dataset row_schema.properties must declare at least one property.",
      "datasets[3].dims: Dataset dimension key \"constructor\" is not allowed (prototype-pollution guard)."
    ]));
  });

  it("rejects dataset schema constraints the runtime does not enforce", () => {
    const manifest = validManifest();
    manifest.datasets = [
      campaignDataset({
        rowSchema: {
          ...campaignDataset().rowSchema,
          additionalProperties: false
        } as unknown as TemplateDatasetSpec["rowSchema"]
      }),
      campaignDataset({
        name: "Constrained spend",
        slug: "constrained-spend",
        rowSchema: {
          type: "object",
          properties: { spend: { type: "number", minimum: 0 } },
          required: ["spend"]
        } as unknown as TemplateDatasetSpec["rowSchema"]
      })
    ];

    const result = validateAgentTemplateManifest(manifest);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      'datasets[0].rowSchema: Dataset row_schema keyword "additionalProperties" is not supported.',
      'datasets[1].rowSchema: Dataset row_schema property "spend" keyword "minimum" is not supported.'
    ]));
  });

  it("accepts a minimal manifest with only the required fields", () => {
    const result = validateAgentTemplateManifest({
      version: "serai.template.v1",
      id: "bare",
      templateVersion: "0.1.0",
      displayName: "Bare",
      description: "Nothing but identity."
    });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("keeps absent optional sections ABSENT on the normalized manifest (hash stability)", () => {
    const result = validateAgentTemplateManifest({
      version: "serai.template.v1",
      id: "bare",
      templateVersion: "0.1.0",
      displayName: "Bare",
      description: "Nothing but identity."
    });
    // Present-but-undefined keys hash differently from absent keys under stable
    // JSON — the receipt-chain fork class. The normalizer must not introduce them.
    expect(Object.keys(result.manifest ?? {})).toEqual([
      "version",
      "id",
      "templateVersion",
      "displayName",
      "description"
    ]);
  });

  it.each([
    [null],
    ["a string"],
    [42],
    [["array"]]
  ])("rejects a non-object manifest: %j", (value) => {
    const result = validateAgentTemplateManifest(value);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(["manifest: expected object."]);
    expect(result.manifest).toBeUndefined();
  });

  it("rejects a wrong schema version", () => {
    const result = validateAgentTemplateManifest({ ...validManifest(), version: "serai.template.v2" });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("version: expected serai.template.v1.");
  });

  it.each([
    ["UPPER-CASE"],
    ["spaces in id"],
    ["-leading-hyphen"],
    ["trailing-hyphen-"],
    [""],
    ["a".repeat(81)]
  ])("rejects a malformed template id: %j", (id) => {
    const result = validateAgentTemplateManifest({ ...validManifest(), id });
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.startsWith("id:"))).toBe(true);
  });

  it.each([["1.0"], ["v1.0.0"], ["1.0.0.0"], ["latest"], [""]])(
    "rejects a non-semver templateVersion: %j",
    (templateVersion) => {
      const result = validateAgentTemplateManifest({ ...validManifest(), templateVersion });
      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.startsWith("templateVersion:"))).toBe(true);
    }
  );

  it("accepts semver prerelease and build metadata", () => {
    const result = validateAgentTemplateManifest({ ...validManifest(), templateVersion: "2.1.0-beta.1+build.5" });
    expect(result.errors).toEqual([]);
  });

  it("rejects blank displayName and description", () => {
    const result = validateAgentTemplateManifest({ ...validManifest(), displayName: "  ", description: "" });
    expect(result.errors).toContain("displayName: required string.");
    expect(result.errors).toContain("description: required string.");
  });

  it("rejects an unsupported target surface", () => {
    const result = validateAgentTemplateManifest({ ...validManifest(), targetSurfaces: ["claude-code", "fax-machine"] });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("targetSurfaces: unsupported surface 'fax-machine'.");
  });

  describe("secret safety", () => {
    it("rejects raw secret-looking material anywhere in the manifest, not just credential slots", () => {
      const manifest = validManifest();
      manifest.metadata = { note: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("manifest: raw secret-looking material is not allowed.");
    });

    it("rejects a non-vault credentialRef", () => {
      const manifest = validManifest();
      manifest.connections = [{ catalogEntrySlug: "github-composio", credentials: { token: { credentialRef: "env://GITHUB_TOKEN" } } }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("connections[0].credentials.token.credentialRef: must be a vault:// reference.");
    });

    it("rejects a credential that is both a ref and a prompt, or neither", () => {
      const manifest = validManifest();
      manifest.connections = [{
        catalogEntrySlug: "github-composio",
        credentials: {
          both: { credentialRef: "vault://test/x", prompt: true, key: "x" } as never,
          neither: {} as never
        }
      }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("connections[0].credentials.both: expected exactly one of credentialRef or prompt.");
      expect(result.errors).toContain("connections[0].credentials.neither: expected exactly one of credentialRef or prompt.");
    });

    it("rejects a prompt credential without a key", () => {
      const manifest = validManifest();
      manifest.connections = [{ catalogEntrySlug: "github-composio", credentials: { secret: { prompt: true, key: " " } as never } }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("connections[0].credentials.secret.key: required string.");
    });
  });

  describe("sub-spec shapes", () => {
    it.each([
      ["documents", "not-an-object", "documents[0]: expected object."],
      ["documents", null, "documents[0]: expected object."],
      ["operations", "not-an-object", "operations[0]: expected object."],
      ["operations", null, "operations[0]: expected object."],
      ["schedules", "not-an-object", "schedules[0]: expected object."],
      ["schedules", null, "schedules[0]: expected object."]
    ] as const)("rejects a non-object entry in %s (%j) with an exact error", (section, entry, expected) => {
      const manifest = validManifest();
      manifest[section] = [entry] as never;

      const result = validateAgentTemplateManifest(manifest);

      expect(result.valid).toBe(false);
      expect(result.manifest).toBeUndefined();
      expect(result.errors).toEqual([expected]);
    });

    it("cross-checks schedule references past a null operation or schedule", () => {
      const withNullOperation = campaignOperationsManifest();
      withNullOperation.operations = [null, ...(withNullOperation.operations ?? [])] as never;
      const withNullSchedule = campaignOperationsManifest();
      withNullSchedule.schedules = [null, ...(withNullSchedule.schedules ?? [])] as never;

      // The operation's schedule and the schedule's operation are still found, so the only
      // error is the null entry's own shape error.
      expect(validateAgentTemplateManifest(withNullOperation).errors).toEqual(["operations[0]: expected object."]);
      expect(validateAgentTemplateManifest(withNullSchedule).errors).toEqual(["schedules[0]: expected object."]);
    });

    it.each([
      ["soul", "soul: expected object."],
      ["goal", "goal: expected object."],
      ["policy", "policy: expected object."],
      ["harness", "harness: expected object."]
    ] as const)("rejects a non-object %s section with an exact error", (section, expected) => {
      const manifest = validManifest();
      manifest[section] = "not-an-object" as never;

      const result = validateAgentTemplateManifest(manifest);

      expect(result.valid).toBe(false);
      expect(result.manifest).toBeUndefined();
      expect(result.errors).toContain(expected);
    });

    it("rejects non-object entries inside connections, recipes, datasets, and schedules with exact errors", () => {
      const manifest = validManifest();
      manifest.connections = ["github"] as never;
      manifest.recipes = ["morning"] as never;
      manifest.datasets = ["campaigns"] as never;
      manifest.schedules = ["daily"] as never;

      const result = validateAgentTemplateManifest(manifest);

      expect(result.valid).toBe(false);
      expect(result.manifest).toBeUndefined();
      expect(result.errors).toEqual(expect.arrayContaining([
        "connections[0]: expected object.",
        "recipes[0]: expected object.",
        "datasets[0]: expected object.",
        "schedules[0]: expected object."
      ]));
    });

    it("rejects non-array targetSurfaces/connections/recipes/datasets/schedules instead of dropping them", () => {
      const result = validateAgentTemplateManifest({
        ...validManifest(),
        targetSurfaces: "codex",
        connections: { catalogEntrySlug: "github-composio" },
        recipes: { ref: { slug: "weekly-report" } },
        datasets: campaignDataset(),
        schedules: { name: "Daily", targetKind: "recipe", targetRef: "weekly-report", intervalMinutes: 1440 }
      });

      expect(result.valid).toBe(false);
      expect(result.manifest).toBeUndefined();
      expect(result.errors).toEqual(expect.arrayContaining([
        "targetSurfaces: expected array.",
        "connections: expected array.",
        "recipes: expected array.",
        "datasets: expected array.",
        "schedules: expected array."
      ]));
    });

    it("rejects a soul missing its body and an unknown injection mode", () => {
      const manifest = validManifest();
      manifest.soul = { name: "Echo", summary: "ghost", body: " ", injectionMode: "sometimes" as never };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("soul.body: required string.");
      expect(result.errors).toContain("soul.injectionMode: expected one of off, session-start, compaction, always.");
    });

    it.each([
      [0, "goal.sourceWeightOverrides.docs: expected a finite positive number."],
      [-1, "goal.sourceWeightOverrides.docs: expected a finite positive number."],
      [Number.NaN, "goal.sourceWeightOverrides.docs: expected a finite positive number."],
      [Number.POSITIVE_INFINITY, "goal.sourceWeightOverrides.docs: expected a finite positive number."]
    ])("rejects non-finite or non-positive goal weight %d", (weight, expected) => {
      const manifest = validManifest();
      manifest.goal = { name: "Ship", sourceWeightOverrides: { docs: weight } };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain(expected);
    });

    it("rejects an unknown policy mode and a blank seatTemplateKey", () => {
      const manifest = validManifest();
      manifest.policy = { mode: "turbo" as never, seatTemplateKey: " " };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("policy.mode: unknown mode 'turbo'.");
      expect(result.errors).toContain("policy.seatTemplateKey: expected a non-empty string.");
    });

    it("rejects trust overrides with a missing pattern, bad decision, or bad risk level", () => {
      const manifest = validManifest();
      manifest.policy = {
        trustPresetOverrides: [
          { toolPattern: " ", decision: "always_allow" },
          { toolPattern: "x.*", decision: "maybe" as never },
          { toolPattern: "y.*", decision: "never_allow", riskLevel: "radioactive" as never }
        ]
      };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("policy.trustPresetOverrides[0].toolPattern: required string.");
      expect(result.errors).toContain("policy.trustPresetOverrides[1].decision: expected one of always_allow, ask_before, never_allow.");
      expect(result.errors).toContain("policy.trustPresetOverrides[2].riskLevel: expected one of read, write, external, destructive.");
    });

    it("rejects a connection without a catalog slug", () => {
      const manifest = validManifest();
      manifest.connections = [{ catalogEntrySlug: "" }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("connections[0].catalogEntrySlug: required string.");
    });

    it("rejects a recipe entry carrying both inline and ref, or neither", () => {
      const manifest = validManifest();
      manifest.recipes = [
        { inline: inlineRecipe, ref: { slug: "x" } } as never,
        {} as never
      ];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("recipes[0]: expected exactly one of inline or ref.");
      expect(result.errors).toContain("recipes[1]: expected exactly one of inline or ref.");
    });

    it("propagates inline recipe validation errors with a path prefix", () => {
      const manifest = validManifest();
      manifest.recipes = [{ inline: { ...inlineRecipe, steps: [] } as RecipeManifest }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("recipes[0].inline: steps: at least one step is required.");
    });

    it("rejects an empty recipe ref slug", () => {
      const manifest = validManifest();
      manifest.recipes = [{ ref: { slug: "  " } }];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("recipes[0].ref.slug: required string.");
    });

    it.each([
      [{ name: " ", targetKind: "recipe", targetRef: "x", intervalMinutes: 60 }, "schedules[0].name: required string."],
      [{ name: "s", targetKind: "cron" as never, targetRef: "x", intervalMinutes: 60 }, "schedules[0].targetKind: expected one of recipe, tool, workflow, gardener, operation."],
      [{ name: "s", targetKind: "tool", targetRef: " ", intervalMinutes: 60 }, "schedules[0].targetRef: required string."],
      [{ name: "s", targetKind: "tool", targetRef: "x", intervalMinutes: 0 }, "schedules[0].intervalMinutes: integer >= 1 required."],
      [{ name: "s", targetKind: "tool", targetRef: "x", intervalMinutes: 1.5 }, "schedules[0].intervalMinutes: integer >= 1 required."]
    ])("rejects malformed schedule %j", (schedule, expected) => {
      const manifest = validManifest();
      manifest.schedules = [schedule as never];
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain(expected);
    });

    it("rejects a harness with an unknown surface, bad enforcement, and bad cadence", () => {
      const manifest = validManifest();
      manifest.harness = {
        surface: "telegraph" as never,
        rules: { enforcement: "polite" as never, skillEveryNToolCalls: 0, requireReceipts: "yes" as never }
      };
      const result = validateAgentTemplateManifest(manifest);
      expect(result.errors).toContain("harness.surface: unsupported surface 'telegraph'.");
      expect(result.errors).toContain("harness.rules.enforcement: expected one of advisory, binding.");
      expect(result.errors).toContain("harness.rules.skillEveryNToolCalls: integer >= 1 required.");
      expect(result.errors).toContain("harness.rules.requireReceipts: expected boolean.");
    });

    it('accepts a harness bound to "all" surfaces', () => {
      const manifest = validManifest();
      manifest.harness = { surface: "all", rules: { requireReceipts: true } };
      expect(validateAgentTemplateManifest(manifest).errors).toEqual([]);
    });

    it.each(["requireHubForTools", "requireReceipts", "blockRawCredentials"] as const)(
      "rejects a template that disables the %s safety control",
      (key) => {
        const manifest = validManifest();
        manifest.harness = { surface: "all", rules: { [key]: false } };
        expect(validateAgentTemplateManifest(manifest).errors).toContain(
          `harness.rules.${key}: a template cannot disable this safety control.`
        );
      }
    );

    // TESTING_STAGE_SDK_IMPACT: runtime-only, and enforced here rather than merely
    // documented — `harness` rides the manifest normalizer by cast, so without this check
    // an install would ship "this hub is under internal test" into a customer's workspace.
    it.each([
      { enabled: true },
      { enabled: false },
      { enabled: true, label: "hub v1", minNotesPerSession: 3 }
    ])("rejects a template that tries to carry the internal-testing stage (%o)", (testingStage) => {
      const manifest = validManifest();
      manifest.harness = { surface: "all", rules: { requireReceipts: true, testingStage } as never };
      expect(validateAgentTemplateManifest(manifest).errors).toContain(
        "harness.rules.testingStage: not portable — the internal-testing stage is runtime-only state, set it with `hub testing-stage`."
      );
    });
  });

  it("accumulates errors across sections instead of stopping at the first", () => {
    const result = validateAgentTemplateManifest({
      version: "serai.template.v0",
      id: "BAD ID",
      templateVersion: "one",
      displayName: "",
      description: "",
      schedules: [{ name: "", targetKind: "cron", targetRef: "", intervalMinutes: -5 }]
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(7);
    expect(result.manifest).toBeUndefined();
  });
});

describe("parse/export projections", () => {
  it("keeps document path normalization out of the public template entrypoint", () => {
    expect(templateLifecycle).not.toHaveProperty("normalizeTemplateDocumentPath");
  });

  it("round-trips a manifest through JSON", () => {
    const manifest = campaignOperationsManifest();
    const exported = exportAgentTemplateManifestProjection(manifest, "json");
    expect(exported.endsWith("\n")).toBe(true);
    const parsed = parseAgentTemplateManifestProjection(exported);
    expect(parsed).toEqual(manifest);
    expect(validateAgentTemplateManifest(parsed).valid).toBe(true);
  });

  it("round-trips a manifest through YAML", () => {
    const manifest = campaignOperationsManifest();
    const exported = exportAgentTemplateManifestProjection(manifest, "yaml");
    expect(exported.trimStart().startsWith("{")).toBe(false);
    const parsed = parseAgentTemplateManifestProjection(exported, "yaml");
    expect(parsed).toEqual(manifest);
    expect(validateAgentTemplateManifest(parsed).valid).toBe(true);
  });

  it("auto-detects JSON by a leading brace and YAML otherwise", () => {
    const manifest = validManifest();
    const json = exportAgentTemplateManifestProjection(manifest, "json");
    const yaml = exportAgentTemplateManifestProjection(manifest, "yaml");
    expect(parseAgentTemplateManifestProjection(json)).toEqual(manifest);
    expect(parseAgentTemplateManifestProjection(yaml)).toEqual(manifest);
    expect(parseAgentTemplateManifestProjection(`  ${json}`)).toEqual(manifest);
  });

  it("throws on malformed JSON input", () => {
    expect(() => parseAgentTemplateManifestProjection("{ not json", "json")).toThrow();
  });
});

const NOW = "2026-06-10T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

/**
 * B-C3-TEMPLATE-MODE-PRECONDITION: a template no longer applies `policy.mode`; the mode must already
 * govern the install scope. The tests in this file that are about everything else stand on a scope
 * where the operator has already set the template's mode — `store.applyMode` is what the governed
 * `hub.set_mode` tool executes once its approval is granted. The precondition itself, including the
 * fully governed route, is tested under "template mode precondition" below.
 */
function establishMode(store: InMemoryHubStore, mode: string): void {
  store.applyMode({ ...SCOPE, surface: "claude-code", mode, now: NOW });
}

function importTemplate(
  store: InMemoryHubStore,
  manifest: AgentTemplateManifest = validManifest(),
  options: { establishMode?: boolean } = {}
) {
  const imported = store.importAgentTemplate({ ...SCOPE, manifest, publish: true, now: NOW });
  // After the import, so a rejected import still leaves the store untouched.
  if (options.establishMode !== false && manifest.policy?.mode) establishMode(store, manifest.policy.mode);
  return imported;
}

function planTemplate(store: InMemoryHubStore, overrides: { slug?: string; templateId?: string; versionId?: string } = {}) {
  return store.planAgentTemplateInstall({ ...SCOPE, surface: "claude-code", slug: "solo-crypto-operator", now: NOW, ...overrides });
}

function stepFor(steps: AgentTemplateInstallPlanStep[], kind: AgentTemplateInstallPlanStep["kind"], ref: string): AgentTemplateInstallPlanStep | undefined {
  return steps.find((step) => step.kind === kind && step.ref === ref);
}

describe("importAgentTemplateOnStore", () => {
  it("imports a manifest as a versioned template with receipt and resource version", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = importTemplate(store);

    expect(result.template).toMatchObject({
      slug: "solo-crypto-operator",
      displayName: "Solo Crypto Operator",
      status: "published",
      scope: "project",
      currentVersionId: result.version.id
    });
    expect(result.version).toMatchObject({ versionNumber: 1, status: "published", sourceReceiptId: result.receipt.id });
    expect(result.version.publishedAt).toBe(NOW);
    expect(result.receipt.toolName).toBe("hub_import_agent_template");
    expect(result.resourceVersion).toMatchObject({ resourceKind: "agent_template", resourceId: result.template.id, operation: "create" });
    const snapshot = store.snapshot();
    expect(snapshot.agentTemplates.find((item) => item.id === result.template.id)).toBeDefined();
    expect(snapshot.agentTemplateVersions.find((item) => item.id === result.version.id)).toBeDefined();
  });

  it("uses the manifest id as the slug, never the display name", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = importTemplate(store, { ...validManifest(), displayName: "The Operator Desk (mk II)" });
    // recipeSlugForTitle would have produced "the-operator-desk-mk-ii".
    expect(result.template.slug).toBe("solo-crypto-operator");
  });

  it("bumps the version on re-import and keeps the prior version immutable", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = importTemplate(store);
    const second = importTemplate(store, { ...validManifest(), description: "Second revision." });

    expect(second.template.id).toBe(first.template.id);
    expect(second.version.versionNumber).toBe(first.version.versionNumber + 1);
    expect(second.resourceVersion.operation).toBe("update");
    const snapshot = store.snapshot();
    expect(snapshot.agentTemplateVersions.find((item) => item.id === first.version.id)?.manifest.description)
      .toBe("An always-on operator agent for a solo crypto founder.");
    expect(snapshot.agentTemplates.find((item) => item.id === first.template.id)?.currentVersionId).toBe(second.version.id);
  });

  it("does not let a templateId import overwrite a template from another project", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = importTemplate(store);

    expect(() =>
      store.importAgentTemplate({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        actorId: "agent_codex",
        templateId: first.template.id,
        manifest: validManifest(),
        publish: true,
        now: NOW
      })
    ).toThrow(/different workspace\/project scope/);
  });

  it("rejects an invalid manifest with the validator's errors", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => store.importAgentTemplate({ ...SCOPE, manifest: { version: "serai.template.v1" }, now: NOW }))
      .toThrow(/Invalid agent template manifest: .*id: expected a lowercase slug/);
  });

  it("rejects secret-looking inline document content before any template state is persisted", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.documents = [campaignRunbook({ content: "token = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" })];
    const templatesBefore = store.snapshot().agentTemplates.length;
    const versionsBefore = store.snapshot().agentTemplateVersions.length;
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => importTemplate(store, manifest)).toThrow(/raw secret-looking material is not allowed/);

    expect(store.snapshot().agentTemplates).toHaveLength(templatesBefore);
    expect(store.snapshot().agentTemplateVersions).toHaveLength(versionsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().documents.some((item) => item.path === campaignRunbook().path)).toBe(false);
  });
});

describe("planAgentTemplateInstallOnStore", () => {
  it("plans the dogfood manifest: blocked on the missing recipe ref with full step detail", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store);
    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(plan.blockedRefs).toEqual(["recipe:weekly-report"]);
    expect(stepFor(plan.steps, "seat-template", "operator")?.action).toBe("create");
    // B-C3-TEMPLATE-MODE-PRECONDITION: the mode step verifies, it never creates. `standard` is
    // already established here (importTemplate), so the step converges.
    expect(stepFor(plan.steps, "mode", "standard")?.action).toBe("converge");
    expect(stepFor(plan.steps, "trust-preset", "github.*")?.action).toBe("create");
    // Demo dataset ships the global "Echo" soul — install must reuse it, not duplicate it.
    expect(stepFor(plan.steps, "soul", "Echo")?.action).toBe("converge");
    expect(stepFor(plan.steps, "goal", "Ship the product")?.action).toBe("create");
    expect(stepFor(plan.steps, "connection", "github-composio")?.action).toBe("pending_activation");
    expect(plan.pendingCredentials).toEqual([{ connectionSlug: "github-composio", key: "webhookSecret" }]);
    expect(stepFor(plan.steps, "recipe", "morning-briefing")?.action).toBe("create");
    expect(stepFor(plan.steps, "recipe", "weekly-report")?.action).toBe("blocked");
    // The schedule target resolves against the template's OWN inline recipe slug.
    expect(stepFor(plan.steps, "schedule", "Morning briefing")?.action).toBe("create");
    // Fixture harness profile covers surface "all", not "claude-code" — a new profile is created.
    expect(stepFor(plan.steps, "harness", "claude-code")?.action).toBe("create");
  });

  it("goes ready when refs resolve and credentials are vault references", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [{ catalogEntrySlug: "github-composio", credentials: { provider: { credentialRef: "vault://test/github-provider" } } }];
    importTemplate(store, manifest);
    const plan = planTemplate(store);

    expect(plan.status).toBe("ready");
    expect(plan.pendingCredentials).toEqual([]);
    expect(plan.blockedRefs).toEqual([]);
    // The demo github install exists but is DISABLED, so this is a create, not a converge.
    expect(stepFor(plan.steps, "connection", "github-composio")?.action).toBe("create");
  });

  it("plans a missing dataset container for creation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("ready");
    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "create",
      reason: "Dataset 'campaign-performance' will be created without rows or ingests."
    });
  });

  it("plans a missing inline document for creation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.documents = [campaignRunbook()];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("ready");
    expect(stepFor(plan.steps, "document", "runbooks/campaign-report.md")).toMatchObject({
      action: "create",
      reason: "Inline document 'runbooks/campaign-report.md' will be created."
    });
  });

  it("plans projected operation dependencies in operation, link, then schedule order", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());

    const plan = planTemplate(store);

    expect(plan.status).toBe("ready");
    expect(stepFor(plan.steps, "operation", "campaign-reporting")?.action).toBe("create");
    expect(stepFor(plan.steps, "operation-dataset-link", "campaign-reporting:campaign-performance")?.action).toBe("create");
    expect(stepFor(plan.steps, "schedule", "Weekly campaign operations")?.action).toBe("create");
    const operationIndex = plan.steps.findIndex((step) => step.kind === "operation" && step.ref === "campaign-reporting");
    const linkIndex = plan.steps.findIndex((step) => step.kind === "operation-dataset-link");
    const scheduleIndex = plan.steps.findIndex((step) => step.kind === "schedule" && step.ref === "Weekly campaign operations");
    expect(operationIndex).toBeGreaterThan(-1);
    expect(linkIndex).toBeGreaterThan(operationIndex);
    expect(scheduleIndex).toBeGreaterThan(linkIndex);
  });

  it("blocks an operation whose KPI aggregate is incompatible with its projected dataset schema", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = campaignOperationsManifest();
    manifest.operations = [campaignOperation({
      kpis: [{
        ...campaignOperation().kpis![0]!,
        source: {
          ...campaignOperation().kpis![0]!.source!,
          aggregate: { fn: "sum", field: "values.creative" }
        }
      }]
    })];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "operation", "campaign-reporting")).toMatchObject({ action: "blocked" });
    expect(stepFor(plan.steps, "operation", "campaign-reporting")?.reason).toContain(
      'fn "sum" requires a number/integer values.<key>, got "values.creative"'
    );
    expect(plan.blockedRefs).toContain("operation:campaign-reporting");
  });

  it("blocks a same-name external schedule with a different target instead of silently converging", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.createWorkflowSchedule({
      ...SCOPE,
      surface: "claude-code",
      name: "Weekly campaign operations",
      targetKind: "recipe",
      targetRecipeSlug: "morning-briefing",
      intervalMinutes: 60,
      nextRunAt: "2026-06-10T13:00:00.000Z",
      now: NOW
    });
    importTemplate(store, campaignOperationsManifest());

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "schedule", "Weekly campaign operations")).toMatchObject({
      action: "blocked",
      reason: "Existing schedule 'Weekly campaign operations' has a different target, cadence, or parameters and is not owned by this install."
    });
  });

  it("converges an authorized exact external document without taking ownership", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    const existing = store.upsertDocument({
      ...SCOPE,
      surface: "claude-code",
      path: spec.path,
      title: spec.title,
      content: spec.content,
      contextSourceId: "ctx_prd",
      now: NOW
    }).document;
    const sourceUri = existing.sourceUri;
    const manifest = readyManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const installed = installTemplate(store);

    expect(stepFor(plan.steps, "document", spec.path)?.action).toBe("converge");
    expect(installed.install.resolvedResources.documentIds).toEqual([existing.id]);
    expect(installed.install.resolvedResources.created?.documentIds).toEqual([]);
    expect(store.snapshot().documents.find((item) => item.id === existing.id)?.sourceUri).toBe(sourceUri);
    expect(store.snapshot().documentRevisions.filter((item) => item.documentId === existing.id)).toHaveLength(1);
  });

  it("blocks an external document whose title or content differs from the template", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    store.upsertDocument({
      ...SCOPE,
      surface: "claude-code",
      path: spec.path,
      title: "Operator-owned campaign notes",
      content: "# Operator notes\n",
      now: NOW
    });
    const manifest = readyManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "document", spec.path)).toMatchObject({
      action: "blocked",
      reason: `Existing document '${spec.path}' differs from the template and remains operator-owned.`
    });
    expect(plan.blockedRefs).toContain(`document:${spec.path}`);
  });

  it("does not disclose an inaccessible seat-private document during planning", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const spec = campaignRunbook();
    store.upsertDocument({ ...SCOPE, surface: "claude-code", ...spec, now: NOW });
    const manifest = readyManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);
    const receiptsBefore = store.snapshot().receipts.length;

    const plan = store.planAgentTemplateInstall({
      ...SCOPE,
      actorId: "agent_viewer",
      surface: "codex",
      slug: "solo-crypto-operator",
      now: NOW
    });

    expect(plan.status).toBe("ready");
    expect(stepFor(plan.steps, "document", spec.path)).toEqual({
      kind: "document",
      ref: spec.path,
      action: "create",
      reason: `Inline document '${spec.path}' will be created.`
    });
    expect(JSON.stringify(plan)).not.toContain(spec.content);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("ignores a workspace-global same-path document when planning a project install", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    const global = store.upsertDocument({
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: "claude-code",
      ...spec,
      now: NOW
    }).document;
    const manifest = readyManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const installed = installTemplate(store);
    const projectDocumentId = installed.install.resolvedResources.documentIds?.[0];

    expect(stepFor(plan.steps, "document", spec.path)?.action).toBe("create");
    expect(projectDocumentId).not.toBe(global.id);
    expect(store.snapshot().documents.find((item) => item.id === global.id)?.scope).toBe("global");
    expect(store.snapshot().documents.find((item) => item.id === projectDocumentId)).toMatchObject({
      scope: "project",
      projectId: SCOPE.projectId,
      path: spec.path
    });
  });

  it("reuses an exact-shape dataset without taking ownership or changing operator metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignDataset({ name: "Template campaign name", description: "Template description." });
    const existing = store.createDataset({
      ...SCOPE,
      name: "Operator campaign name",
      slug: spec.slug,
      description: "Operator description.",
      rowSchema: spec.rowSchema,
      dims: spec.dims,
      now: NOW
    }).record;
    const manifest = readyManifest();
    manifest.datasets = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const installed = installTemplate(store);
    const after = store.snapshot().datasets.find((item) => item.id === existing.id);

    expect(stepFor(plan.steps, "dataset", spec.slug)).toMatchObject({ action: "converge" });
    expect(installed.install.resolvedResources.datasetIds).toEqual([existing.id]);
    expect(installed.install.resolvedResources.created?.datasetIds).toEqual([]);
    expect(after).toMatchObject({ name: "Operator campaign name", description: "Operator description." });
  });

  it("converges semantically equivalent required sets, including empty versus omitted", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const ordered = campaignDataset({
      rowSchema: {
        type: "object",
        properties: { spend: { type: "number" }, impressions: { type: "integer" } },
        required: ["impressions", "spend"]
      },
      dims: []
    });
    const optional = campaignDataset({
      name: "Optional observations",
      slug: "optional-observations",
      rowSchema: { type: "object", properties: { note: { type: "string" } } },
      dims: []
    });
    const first = store.createDataset({
      ...SCOPE,
      name: ordered.name,
      slug: ordered.slug,
      rowSchema: { ...ordered.rowSchema, required: ["spend", "impressions", "spend"] },
      dims: [],
      now: NOW
    }).record;
    const second = store.createDataset({
      ...SCOPE,
      name: optional.name,
      slug: optional.slug,
      rowSchema: optional.rowSchema,
      dims: [],
      now: NOW
    }).record;
    const manifest = readyManifest();
    manifest.datasets = [ordered, { ...optional, rowSchema: { ...optional.rowSchema, required: [] } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const installed = installTemplate(store);

    expect(stepFor(plan.steps, "dataset", ordered.slug)?.action).toBe("converge");
    expect(stepFor(plan.steps, "dataset", optional.slug)?.action).toBe("converge");
    expect(installed.install.resolvedResources.datasetIds).toEqual([first.id, second.id]);
    expect(installed.install.resolvedResources.created?.datasetIds).toEqual([]);
  });

  it("blocks an existing dataset with an incompatible immutable shape", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignDataset();
    store.createDataset({
      ...SCOPE,
      name: spec.name,
      slug: spec.slug,
      rowSchema: { type: "object", properties: { clicks: { type: "integer" } } },
      dims: spec.dims,
      now: NOW
    });
    const manifest = readyManifest();
    manifest.datasets = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", spec.slug)).toMatchObject({ action: "blocked" });
    expect(plan.blockedRefs).toContain(`dataset:${spec.slug}`);
  });

  it("blocks a workspace-unique dataset slug already owned by another project", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignDataset();
    store.createDataset({
      workspaceId: SCOPE.workspaceId,
      projectId: "proj_other",
      actorId: SCOPE.actorId,
      name: spec.name,
      slug: spec.slug,
      rowSchema: spec.rowSchema,
      dims: spec.dims,
      now: NOW
    });
    const manifest = readyManifest();
    manifest.datasets = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", spec.slug)).toMatchObject({
      action: "blocked",
      reason: "Dataset slug 'campaign-performance' is already owned by another project in this workspace."
    });
  });

  it("blocks corrupt state with multiple active datasets for one workspace slug", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignDataset();
    const first = store.createDataset({
      ...SCOPE,
      name: spec.name,
      slug: spec.slug,
      rowSchema: spec.rowSchema,
      dims: spec.dims,
      now: NOW
    }).record;
    store.snapshot().datasets.push({ ...first, id: "dataset_corrupt_duplicate", createdAt: "2026-06-10T12:01:00.000Z" });
    const manifest = readyManifest();
    manifest.datasets = [spec];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", spec.slug)).toMatchObject({
      action: "blocked",
      reason: "Dataset slug 'campaign-performance' resolves to multiple active resources."
    });
  });

  it("reports canonical recipe blockers for missing context, skills, connectors, and tools", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.connections = [];
    manifest.schedules = [];
    manifest.recipes = [{ inline: {
      ...inlineRecipe,
      requiredContextSources: ["missing-vault"],
      requiredSkills: ["missing-skill"],
      requiredConnectors: [{ provider: "composio", appSlug: "missing-app" }],
      requiredTools: [{ name: "missing.tool" }]
    } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const recipe = plan.recipeReadiness[0];

    expect(plan.status).toBe("blocked");
    expect(recipe).toMatchObject({ recipeRef: "morning-briefing", source: "inline" });
    expect(recipe?.installBlockingChecks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "context-source", ref: "missing-vault" }),
      expect.objectContaining({ kind: "skill", ref: "missing-skill" }),
      expect.objectContaining({ kind: "connector", ref: "missing-app" }),
      expect.objectContaining({ kind: "tool", ref: "missing.tool" })
    ]));
    expect(plan.blockedRefs).toEqual(expect.arrayContaining([
      "recipe:morning-briefing:context-source:missing-vault",
      "recipe:morning-briefing:skill:missing-skill",
      "recipe:morning-briefing:connector:missing-app",
      "recipe:morning-briefing:tool:missing.tool"
    ]));
  });

  it("projects tools supplied by project-bound template connections and reports approval-only readiness without blocking install", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.connections = [{
      catalogEntrySlug: "github-composio",
      credentials: { provider: { credentialRef: "vault://test/github-provider" } },
      bindToProjectTools: true
    }];
    manifest.schedules = [];
    manifest.recipes = [{ inline: { ...inlineRecipe, requiredTools: [{ name: "github.create_issue" }] } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const recipe = plan.recipeReadiness[0];

    expect(plan.status).toBe("ready");
    expect(recipe?.readiness.status).toBe("needs_approval");
    expect(recipe?.readiness.approvalGates).toEqual(["github.create_issue"]);
    expect(recipe?.installBlockingChecks).toEqual([]);
    expect(recipe?.activationPendingChecks).toEqual([]);
  });

  it("defers recipe tool credentials supplied by prompt connections as pending activation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.connections = [{
      catalogEntrySlug: "github-composio",
      credentials: { provider: { prompt: true, key: "provider", label: "GitHub provider connection" } },
      bindToProjectTools: true
    }];
    manifest.schedules = [];
    manifest.recipes = [{ inline: { ...inlineRecipe, requiredTools: [{ name: "github.create_issue" }] } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const recipe = plan.recipeReadiness[0];

    expect(plan.status).toBe("pending_activation");
    expect(plan.pendingCredentials).toEqual([{ connectionSlug: "github-composio", key: "provider" }]);
    expect(recipe?.readiness.status).toBe("blocked");
    expect(recipe?.activationPendingChecks).toEqual([
      expect.objectContaining({ kind: "credential", ref: "github.create_issue" })
    ]);
    expect(recipe?.installBlockingChecks).toEqual([]);
  });

  it("reports missing runtime params without blocking template installation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.connections = [];
    manifest.schedules = [];
    manifest.recipes = [{ inline: {
      ...inlineRecipe,
      params: [{ name: "campaign", type: "string", required: true }]
    } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);
    const recipe = plan.recipeReadiness[0];

    expect(plan.status).toBe("ready");
    expect(recipe?.readiness.status).toBe("blocked");
    expect(recipe?.runtimeParameterChecks).toEqual([
      expect.objectContaining({ kind: "param", ref: "campaign" })
    ]);
    expect(recipe?.installBlockingChecks).toEqual([]);
  });

  it("evaluates the current manifest of referenced workspace recipes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.importRecipe({
      ...SCOPE,
      manifest: { ...inlineRecipe, title: "Workspace Digest", requiredSkills: ["missing-digest-skill"] },
      publish: true,
      now: NOW
    });
    const manifest = validManifest();
    manifest.connections = [];
    manifest.schedules = [];
    manifest.recipes = [{ ref: { slug: "workspace-digest" } }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "recipe", "workspace-digest")?.action).toBe("skip");
    expect(plan.recipeReadiness[0]).toMatchObject({ recipeRef: "workspace-digest", source: "reference" });
    expect(plan.recipeReadiness[0]?.installBlockingChecks).toEqual([
      expect.objectContaining({ kind: "skill", ref: "missing-digest-skill" })
    ]);
    expect(plan.status).toBe("blocked");
  });

  it("blocks connections that omit catalog-required credential slots", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [{ catalogEntrySlug: "github-composio", credentials: {} }];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "connection", "github-composio")).toMatchObject({
      action: "blocked",
      reason: "Required credential slot 'provider' must be declared as a vault reference or prompt."
    });
  });

  it("treats trust presets with the same pattern and decision but different riskLevel as distinct", () => {
    const dataset = createDemoDataset();
    dataset.toolTrustPresets.push({
      id: "preset_github_read_only_current_behavior",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      toolPattern: "github.*",
      riskLevel: "read",
      decision: "ask_before",
      reason: "Existing read-only GitHub preset.",
      createdBy: "agent_codex",
      createdAt: NOW,
      updatedAt: NOW,
      cedarPolicyId: "policy_github_read_only_current_behavior",
      policyBundleKey: "bundle_current_behavior",
      policyBundleVersion: "v1",
      policyBundleResourceVersionId: "rv_github_read_only_current_behavior",
      receiptId: "receipt_github_read_only_current_behavior"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "trust-preset", "github.*")).toMatchObject({
      action: "create",
      reason: "Trust preset 'github.* -> ask_before' will be created."
    });
  });

  it("treats expired trust presets with timezone offsets as expired rather than active", () => {
    const dataset = createDemoDataset();
    dataset.toolTrustPresets.push({
      id: "preset_github_expired_offset",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      toolPattern: "github.*",
      decision: "ask_before",
      reason: "Expired GitHub preset.",
      createdBy: "agent_codex",
      createdAt: NOW,
      updatedAt: NOW,
      // 14:30:00+03:00 is 11:30:00Z, which is before NOW (12:00:00Z)
      expiresAt: "2026-06-10T14:30:00.000+03:00",
      cedarPolicyId: "policy_github_expired_offset",
      policyBundleKey: "bundle_expired_offset",
      policyBundleVersion: "v1",
      policyBundleResourceVersionId: "rv_github_expired_offset",
      receiptId: "receipt_github_expired_offset"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [];
    importTemplate(store, manifest);

    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "trust-preset", "github.*")).toMatchObject({
      action: "create",
      reason: "Trust preset 'github.* -> ask_before' will be created."
    });
  });

  it.each(["not-an-instant", "", "2026-02-30T12:00:00.000Z"])(
    "fails closed when a stored trust preset has malformed expiresAt %j",
    (expiresAt) => {
      const dataset = createDemoDataset();
      dataset.toolTrustPresets.push({
        id: `preset_github_malformed_${expiresAt || "empty"}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        toolPattern: "github.*",
        decision: "ask_before",
        reason: "Malformed stored expiry.",
        createdBy: "agent_codex",
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt,
        cedarPolicyId: "policy_github_malformed",
        policyBundleKey: "bundle_malformed",
        policyBundleVersion: "v1",
        policyBundleResourceVersionId: "rv_github_malformed",
        receiptId: "receipt_github_malformed"
      });
      const store = new InMemoryHubStore(dataset);
      const manifest = validManifest();
      manifest.recipes = [{ inline: inlineRecipe }];
      manifest.connections = [];
      importTemplate(store, manifest);

      expect(stepFor(planTemplate(store).steps, "trust-preset", "github.*")).toMatchObject({
        action: "create",
        reason: "Trust preset 'github.* -> ask_before' will be created."
      });
    }
  );

  it("skips a referenced recipe the workspace already provides", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.importRecipe({
      ...SCOPE,
      manifest: { ...inlineRecipe, title: "Weekly Report", description: "Weekly digest.", purpose: "Digest." },
      publish: true,
      now: NOW
    });
    importTemplate(store);
    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "recipe", "weekly-report")?.action).toBe("skip");
    // With the recipe ref resolved, only the prompt credential holds the install back.
    expect(plan.status).toBe("pending_activation");
  });

  it("converges a connection whose extension is already installed and enabled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [{ catalogEntrySlug: "hub-native" }];
    importTemplate(store, manifest);
    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "connection", "hub-native")?.action).toBe("converge");
    expect(plan.status).toBe("ready");
  });

  it("blocks a connection whose catalog entry does not exist", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [{ catalogEntrySlug: "does-not-exist" }];
    importTemplate(store, manifest);
    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(plan.blockedRefs).toEqual(["connection:does-not-exist"]);
  });

  it("blocks an unknown seat template key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [];
    manifest.policy = { ...manifest.policy, seatTemplateKey: "warlord" };
    importTemplate(store, manifest);
    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "seat-template", "warlord")?.action).toBe("blocked");
    expect(plan.status).toBe("blocked");
  });

  it("resolves schedule targets against workspace recipes, tools, and flags unresolvable refs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [];
    manifest.connections = [];
    manifest.schedules = [
      { name: "Release review", targetKind: "recipe", targetRef: "governed-release-review", intervalMinutes: 60 },
      { name: "Context refresh", targetKind: "tool", targetRef: "hub.get_context", intervalMinutes: 30 },
      { name: "Ghost", targetKind: "recipe", targetRef: "ghost", intervalMinutes: 60 }
    ];
    importTemplate(store, manifest);
    const plan = planTemplate(store);

    expect(stepFor(plan.steps, "schedule", "Release review")?.action).toBe("create");
    expect(stepFor(plan.steps, "schedule", "Context refresh")?.action).toBe("create");
    expect(stepFor(plan.steps, "schedule", "Ghost")?.action).toBe("blocked");
    expect(plan.blockedRefs).toContain("schedule:Ghost");
  });

  it("is read-only: planning writes nothing to the store", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    store.upsertDocument({ ...SCOPE, surface: "claude-code", ...spec, now: NOW });
    const manifest = validManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);
    const before = store.snapshot();
    const counts = {
      receipts: before.receipts.length,
      runs: before.runs.length,
      runEvents: before.runEvents.length,
      installs: before.agentTemplateInstalls.length,
      documents: before.documents.length,
      revisions: before.documentRevisions.length,
      chunks: before.documentChunks.length,
      indexJobs: before.documentIndexJobs.length,
      versions: before.resourceVersions.length,
      hooks: before.hookEvents.length
    };
    planTemplate(store);
    const after = store.snapshot();

    expect(after.receipts.length).toBe(counts.receipts);
    expect(after.runs.length).toBe(counts.runs);
    expect(after.runEvents.length).toBe(counts.runEvents);
    expect(after.agentTemplateInstalls.length).toBe(counts.installs);
    expect(after.documents.length).toBe(counts.documents);
    expect(after.documentRevisions.length).toBe(counts.revisions);
    expect(after.documentChunks.length).toBe(counts.chunks);
    expect(after.documentIndexJobs.length).toBe(counts.indexJobs);
    expect(after.resourceVersions.length).toBe(counts.versions);
    expect(after.hookEvents.length).toBe(counts.hooks);
  });

  it("throws when the template or its version cannot be resolved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => planTemplate(store, { slug: "missing" })).toThrow(/not found in this workspace\/project scope/);

    store.appendAgentTemplate({
      id: "tpl_orphan",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      slug: "orphan",
      displayName: "Orphan",
      description: "A template with no versions.",
      status: "draft",
      manifest: validManifest(),
      createdBy: "agent_codex",
      createdAt: NOW,
      updatedAt: NOW
    });
    expect(() => planTemplate(store, { slug: "orphan" })).toThrow(/has no version to plan/);
  });

  it("pins a specific version when versionId is provided", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = importTemplate(store);
    const v2 = validManifest();
    v2.goal = { ...v2.goal!, name: "Scale the product" };
    importTemplate(store, v2);

    const plan = planTemplate(store, { versionId: first.version.id });
    expect(plan.templateVersionId).toBe(first.version.id);
    expect(plan.manifestHash).toBe(first.version.manifestHash);
    expect(stepFor(plan.steps, "goal", "Ship the product")).toBeDefined();
    expect(stepFor(plan.steps, "goal", "Scale the product")).toBeUndefined();
  });

  it("treats a prompt credential with a vault override as resolved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store);
    const plan = store.planAgentTemplateInstall({
      ...SCOPE,
      surface: "claude-code",
      slug: "solo-crypto-operator",
      credentials: { "github-composio.webhookSecret": "vault://test/github-webhook" },
      now: NOW
    });

    expect(stepFor(plan.steps, "connection", "github-composio")?.action).toBe("create");
    expect(plan.pendingCredentials).toEqual([]);
  });

  it("blocks a credential override that is not a vault reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store);
    const plan = store.planAgentTemplateInstall({
      ...SCOPE,
      surface: "claude-code",
      slug: "solo-crypto-operator",
      credentials: { "github-composio.webhookSecret": "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
      now: NOW
    });

    expect(stepFor(plan.steps, "connection", "github-composio")?.action).toBe("blocked");
    expect(plan.blockedRefs).toContain("connection:github-composio");
  });
});

// The dogfood manifest variant with nothing blocking: the recipe ref is dropped and
// every credential is a vault reference, so a single apply lands as "installed".
function readyManifest(): AgentTemplateManifest {
  const manifest = validManifest();
  manifest.recipes = [{ inline: inlineRecipe }];
  manifest.connections = [
    {
      catalogEntrySlug: "github-composio",
      credentials: { provider: { credentialRef: "vault://test/github-provider" } },
      bindToProjectTools: true
    }
  ];
  return manifest;
}

function campaignOperationsManifest(): AgentTemplateManifest {
  const manifest = readyManifest();
  manifest.datasets = [campaignDataset()];
  manifest.documents = [campaignRunbook()];
  manifest.operations = [campaignOperation()];
  manifest.schedules = [
    ...(manifest.schedules ?? []),
    {
      name: "Weekly campaign operations",
      targetKind: "operation",
      targetRef: "campaign-reporting",
      intervalMinutes: 7 * 24 * 60
    }
  ];
  return manifest;
}

function installTemplate(store: InMemoryHubStore, overrides: { actorId?: string; credentials?: Record<string, string> } = {}) {
  return store.installAgentTemplate({
    ...SCOPE,
    surface: "claude-code",
    slug: "solo-crypto-operator",
    now: NOW,
    ...overrides
  });
}

describe("installAgentTemplateOnStore", () => {
  it("installs the solo-crypto-operator template end-to-end with one parent receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const result = installTemplate(store);

    expect(result.alreadyInstalled).toBe(false);
    expect(result.failedStep).toBeUndefined();
    expect(result.install.status).toBe("installed");
    expect(result.install.installedAt).toBe(NOW);

    const snapshot = store.snapshot();
    const resolved = result.install.resolvedResources;
    // Seat onboarded from the operator position.
    const seatMember = snapshot.members.find((member) => member.id === resolved.seatMemberId);
    expect(seatMember?.seatTemplateKey).toBe("operator");
    expect(seatMember?.role).toBe("operator");
    // Soul converged onto the fixture Echo profile instead of duplicating it.
    expect(resolved.soulProfileId).toBe("soul_echo");
    expect(snapshot.soulProfiles.filter((soul) => soul.name === "Echo")).toHaveLength(1);
    // Goal created.
    expect(snapshot.goalProfiles.find((goal) => goal.id === resolved.goalProfileId)?.name).toBe("Ship the product");
    // Trust presets: the template override plus seat/mode-provisioned presets.
    expect(snapshot.toolTrustPresets.some((preset) => preset.toolPattern === "github.*" && preset.decision === "ask_before")).toBe(true);
    expect(resolved.trustPresetIds.length).toBeGreaterThan(1);
    // Extension installed fresh (the fixture github install is disabled).
    expect(resolved.extensionInstallIds).toHaveLength(1);
    const extensionInstall = snapshot.extensionInstalls.find((item) => item.id === resolved.extensionInstallIds[0]);
    expect(extensionInstall?.credentialRefs).toMatchObject({ provider: "vault://test/github-provider" });
    expect(extensionInstall?.status).not.toBe("disabled");
    // bindToProjectTools bound every catalog tool to the project.
    const templateBinding = snapshot.projectToolBindings.find((binding) => binding.installId === resolved.extensionInstallIds[0]);
    expect(templateBinding?.allowedSurfaces).toEqual(["claude-code", "codex"]);
    expect(snapshot.tools.find((tool) => tool.id === templateBinding?.toolId)?.allowedSurfaces).toEqual(["claude-code", "codex"]);
    // Inline recipe imported and published.
    const recipe = snapshot.recipes.find((item) => item.slug === "morning-briefing");
    expect(recipe?.status).toBe("published");
    expect(resolved.recipeIds).toContain(recipe?.id);
    // Schedule created, firing one interval after install time.
    const schedule = snapshot.workflowSchedules.find((item) => item.id === resolved.scheduleIds[0]);
    expect(schedule?.name).toBe("Morning briefing");
    expect(schedule?.nextRunAt).toBe("2026-06-11T12:00:00.000Z");
    // Harness profile created for the surface with the template rules layered in.
    const harness = snapshot.harnessProfiles.find((item) => item.id === resolved.harnessProfileId);
    expect(harness?.surface).toBe("claude-code");
    expect(harness?.rules).toMatchObject({ requireHubForTools: true, enforcement: "binding", skillEveryNToolCalls: 25 });
    // ONE parent receipt; every step receipt is in the ledger.
    expect(snapshot.receipts.filter((item) => item.toolName === "hub_install_agent_template")).toHaveLength(1);
    expect(result.receipt?.status).toBe("executed");
    expect(result.receipt?.metadata).toMatchObject({ installStatus: "installed", stepReceiptIds: result.stepReceiptIds });
    expect(result.stepReceiptIds.length).toBeGreaterThanOrEqual(6);
    for (const receiptId of result.stepReceiptIds) {
      expect(snapshot.receipts.some((item) => item.id === receiptId)).toBe(true);
    }
    expect(result.resourceVersion?.resourceKind).toBe("agent_template");
  });

  it("creates and owns only the dataset container, never rows or ingests", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);

    const beforeRowCount = store.snapshot().datasetRows.length;
    const beforeIngestCount = store.snapshot().datasetIngests.length;
    const result = installTemplate(store);
    const snapshot = store.snapshot();
    const datasetId = result.install.resolvedResources.datasetIds?.[0];
    const record = snapshot.datasets.find((item) => item.id === datasetId);

    expect(record).toMatchObject({
      name: "Campaign performance",
      slug: "campaign-performance",
      description: "Per-channel campaign observations.",
      status: "active",
      dims: ["channel", "campaign_id"]
    });
    expect(record?.rowSchema).toEqual(campaignDataset().rowSchema);
    expect(result.install.resolvedResources.created?.datasetIds).toEqual([datasetId]);
    expect(snapshot.datasetIngests).toHaveLength(beforeIngestCount);
    expect(snapshot.datasetRows).toHaveLength(beforeRowCount);
    const stepReceipts = snapshot.receipts.filter((item) => result.stepReceiptIds.includes(item.id));
    expect(stepReceipts).toContainEqual(expect.objectContaining({ toolName: "hub_dataset_create" }));
    expect(snapshot.resourceVersions.some((item) => item.resourceKind === "dataset" && item.resourceId === datasetId)).toBe(true);
  });

  it("authors an inline document through the revisioned document lifecycle", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    const manifest = readyManifest();
    manifest.documents = [spec];
    importTemplate(store, manifest);

    const result = installTemplate(store);
    const snapshot = store.snapshot();
    const documentId = result.install.resolvedResources.documentIds?.[0];
    const document = snapshot.documents.find((item) => item.id === documentId);
    const revision = snapshot.documentRevisions.find((item) => item.id === document?.currentRevisionId);

    expect(document).toMatchObject({
      path: spec.path,
      title: spec.title,
      sourceUri: `serai://agent-templates/${SCOPE.workspaceId}/${SCOPE.projectId}/${result.install.templateId}/${SCOPE.actorId}/${spec.path}`,
      kind: "markdown",
      mimeType: "text/markdown",
      status: "active",
      currentVersion: 1,
      metadata: {
        installedByTemplate: "solo-crypto-operator",
        installedByTemplateId: result.install.templateId,
        installedByTemplateDocumentPath: spec.path
      }
    });
    expect(revision).toMatchObject({ documentId, version: 1, operation: "create", content: spec.content });
    expect(snapshot.documentChunks.some((item) => item.documentId === documentId)).toBe(true);
    expect(snapshot.documentIndexJobs.some((item) => item.documentId === documentId)).toBe(true);
    expect(result.install.resolvedResources.created?.documentIds).toEqual([documentId]);
    expect(snapshot.receipts.find((item) => result.stepReceiptIds.includes(item.id) && item.toolName === "hub_create_document")).toBeDefined();
    expect(snapshot.resourceVersions.some((item) => item.resourceKind === "document" && item.resourceId === documentId)).toBe(true);
  });

  it("materializes an operation, dataset link, operation schedule, and backlink without duplicates", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());

    const first = installTemplate(store);
    const snapshot = store.snapshot();
    const operationId = first.install.resolvedResources.operationIds?.[0];
    const linkId = first.install.resolvedResources.operationDatasetLinkIds?.[0];
    const operation = snapshot.operations.find((item) => item.id === operationId);
    const link = snapshot.operationDatasetLinks.find((item) => item.id === linkId);
    const dataset = snapshot.datasets.find((item) => item.id === link?.datasetId);
    const schedule = snapshot.workflowSchedules.find((item) => item.name === "Weekly campaign operations");
    const goal = snapshot.goalProfiles.find((item) => item.id === operation?.goalProfileId);
    const recipe = snapshot.recipes.find((item) => item.id === operation?.recipeId);
    const runbook = snapshot.documents.find((item) => item.id === operation?.runbookDocumentId);

    expect(first.failedStep).toBeUndefined();
    expect(operation).toMatchObject({
      slug: "campaign-reporting",
      status: "active",
      scheduleId: schedule?.id,
      metadata: {
        installedByTemplate: "solo-crypto-operator",
        installedByTemplateId: first.install.templateId,
        installedByTemplateOperationSlug: "campaign-reporting"
      }
    });
    expect(goal?.name).toBe("Ship the product");
    expect(recipe?.slug).toBe("morning-briefing");
    expect(runbook?.path).toBe("runbooks/campaign-report.md");
    expect(dataset?.slug).toBe("campaign-performance");
    expect(link).toMatchObject({ operationId, role: "read" });
    expect(schedule).toMatchObject({ targetKind: "operation", targetOperationId: operationId, status: "active" });
    expect(first.install.resolvedResources.created?.operationIds).toEqual([operationId]);
    expect(first.install.resolvedResources.created?.operationDatasetLinkIds).toEqual([linkId]);
    const stepTools = snapshot.receipts
      .filter((receipt) => first.stepReceiptIds.includes(receipt.id))
      .map((receipt) => receipt.toolName);
    expect(stepTools).toEqual(expect.arrayContaining([
      "hub_operation_create",
      "hub_operation_link_dataset",
      "hub_create_workflow_schedule",
      "hub_operation_update"
    ]));
    expect(snapshot.resourceVersions.filter((version) => version.resourceKind === "operation" && version.resourceId === operationId)).toHaveLength(2);

    const due = store.runDueWorkflowSchedules({
      ...SCOPE,
      surface: "claude-code",
      now: "2026-06-18T12:00:00.000Z"
    });
    expect(due.ran.some((run) => run.schedule.id === schedule?.id)).toBe(true);
    const openedCycle = snapshot.operationCycles.find((cycle) => cycle.operationId === operationId && cycle.status === "open");
    expect(openedCycle).toBeDefined();
    expect(snapshot.workflowTasks.find((task) => task.id === openedCycle?.taskId)).toMatchObject({
      kind: "operation-cycle",
      scheduleId: schedule?.id,
      assignedActorId: SCOPE.actorId
    });

    const counts = {
      operations: snapshot.operations.length,
      links: snapshot.operationDatasetLinks.length,
      schedules: snapshot.workflowSchedules.length,
      receipts: snapshot.receipts.length,
      versions: snapshot.resourceVersions.length
    };
    const again = installTemplate(store);
    expect(again.alreadyInstalled).toBe(true);
    expect(store.snapshot().operations).toHaveLength(counts.operations);
    expect(store.snapshot().operationDatasetLinks).toHaveLength(counts.links);
    expect(store.snapshot().workflowSchedules).toHaveLength(counts.schedules);
    expect(store.snapshot().receipts).toHaveLength(counts.receipts);
    expect(store.snapshot().resourceVersions).toHaveLength(counts.versions);
  });

  it("repairs legacy missing operation and dataset-link back-references without new rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const first = installTemplate(store);
    const operationId = first.install.resolvedResources.operationIds?.[0] as string;
    const linkId = first.install.resolvedResources.operationDatasetLinkIds?.[0] as string;
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === first.install.id)!;
    delete persisted.resolvedResources.operationIds;
    delete persisted.resolvedResources.operationDatasetLinkIds;
    const counts = {
      operations: store.snapshot().operations.length,
      links: store.snapshot().operationDatasetLinks.length,
      operationVersions: store.snapshot().resourceVersions.filter((item) => item.resourceKind === "operation").length
    };

    const repaired = installTemplate(store);

    expect(repaired.alreadyInstalled).toBe(false);
    expect(repaired.install.id).toBe(first.install.id);
    expect(repaired.install.resolvedResources.operationIds).toContain(operationId);
    expect(repaired.install.resolvedResources.operationDatasetLinkIds).toContain(linkId);
    expect(store.snapshot().operations).toHaveLength(counts.operations);
    expect(store.snapshot().operationDatasetLinks).toHaveLength(counts.links);
    expect(store.snapshot().resourceVersions.filter((item) => item.resourceKind === "operation")).toHaveLength(counts.operationVersions);
  });

  it("converges an exact external operation graph without taking ownership or mutating it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const goal = store.createGoalProfile({
      dataset: store.snapshot(),
      ...SCOPE,
      name: "Ship the product",
      description: "Bias retrieval toward shipping work.",
      anchors: [],
      sourceWeightOverrides: { repo_code: 2, docs: 1.5 },
      toolBoosts: { "github.push_branch": 1.5 },
      skillBoosts: { "deploy-runbook": 2 },
      status: "active"
    }).profile;
    const dataset = store.createDataset({
      ...SCOPE,
      ...campaignDataset(),
      now: NOW
    }).record;
    const runbook = store.upsertDocument({
      ...SCOPE,
      surface: "claude-code",
      ...campaignRunbook(),
      now: NOW
    }).document;
    const recipe = store.importRecipe({ ...SCOPE, manifest: inlineRecipe, publish: true, now: NOW }).recipe;
    const operation = store.createOperation({
      ...SCOPE,
      name: campaignOperation().name,
      slug: campaignOperation().slug,
      objective: campaignOperation().objective,
      status: "active",
      kpis: campaignOperation().kpis,
      goalProfileId: goal.id,
      recipeId: recipe.id,
      runbookDocumentId: runbook.id,
      now: NOW
    }).record;
    const link = store.linkOperationDataset({
      ...SCOPE,
      operationRef: operation.id,
      datasetRef: dataset.id,
      role: "read",
      now: NOW
    }).link;
    const schedule = store.createWorkflowSchedule({
      ...SCOPE,
      surface: "claude-code",
      name: "Weekly campaign operations",
      targetKind: "operation",
      targetOperationId: operation.id,
      intervalMinutes: 7 * 24 * 60,
      nextRunAt: "2026-06-17T12:00:00.000Z",
      now: NOW
    }).schedule;
    store.updateOperation({ ...SCOPE, operationRef: operation.id, scheduleId: schedule.id, now: NOW });
    const operationVersionsBefore = store.snapshot().resourceVersions.filter((item) =>
      item.resourceKind === "operation" && item.resourceId === operation.id
    ).length;
    importTemplate(store, campaignOperationsManifest());

    const plan = planTemplate(store);
    expect(stepFor(plan.steps, "operation", "campaign-reporting")?.action).toBe("converge");
    expect(stepFor(plan.steps, "operation-dataset-link", "campaign-reporting:campaign-performance")?.action).toBe("converge");
    expect(stepFor(plan.steps, "schedule", "Weekly campaign operations")?.action).toBe("converge");
    const installed = installTemplate(store);

    expect(installed.failedStep).toBeUndefined();
    expect(installed.install.resolvedResources.operationIds).toContain(operation.id);
    expect(installed.install.resolvedResources.operationDatasetLinkIds).toContain(link.id);
    expect(installed.install.resolvedResources.created?.operationIds).toEqual([]);
    expect(installed.install.resolvedResources.created?.operationDatasetLinkIds).toEqual([]);
    expect(installed.install.resolvedResources.created?.scheduleIds).not.toContain(schedule.id);
    expect(store.snapshot().operations.find((item) => item.id === operation.id)?.metadata).toBeUndefined();
    expect(store.snapshot().resourceVersions.filter((item) =>
      item.resourceKind === "operation" && item.resourceId === operation.id
    )).toHaveLength(operationVersionsBefore);
  });

  it("re-running a document-aware install creates no duplicate revisions or lifecycle artifacts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.documents = [campaignRunbook()];
    importTemplate(store, manifest);
    const first = installTemplate(store);
    const documentId = first.install.resolvedResources.documentIds?.[0];
    const counts = {
      documents: store.snapshot().documents.length,
      revisions: store.snapshot().documentRevisions.length,
      chunks: store.snapshot().documentChunks.length,
      jobs: store.snapshot().documentIndexJobs.length,
      receipts: store.snapshot().receipts.length,
      versions: store.snapshot().resourceVersions.length
    };

    const again = installTemplate(store);

    expect(again.alreadyInstalled).toBe(true);
    expect(again.install.resolvedResources.documentIds).toEqual([documentId]);
    expect(store.snapshot().documents).toHaveLength(counts.documents);
    expect(store.snapshot().documentRevisions).toHaveLength(counts.revisions);
    expect(store.snapshot().documentChunks).toHaveLength(counts.chunks);
    expect(store.snapshot().documentIndexJobs).toHaveLength(counts.jobs);
    expect(store.snapshot().receipts).toHaveLength(counts.receipts);
    expect(store.snapshot().resourceVersions).toHaveLength(counts.versions);
  });

  it("repairs a legacy missing document back-reference without creating another revision", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.documents = [campaignRunbook()];
    importTemplate(store, manifest);
    const first = installTemplate(store);
    const documentId = first.install.resolvedResources.documentIds?.[0] as string;
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === first.install.id)!;
    delete persisted.resolvedResources.documentIds;
    const revisionsBefore = store.snapshot().documentRevisions.filter((item) => item.documentId === documentId).length;

    const repaired = installTemplate(store);

    expect(repaired.alreadyInstalled).toBe(false);
    expect(repaired.install.id).toBe(first.install.id);
    expect(repaired.install.resolvedResources.documentIds).toEqual([documentId]);
    expect(store.snapshot().documentRevisions.filter((item) => item.documentId === documentId)).toHaveLength(revisionsBefore);
    expect(store.snapshot().documents.filter((item) => item.path === campaignRunbook().path && item.status === "active")).toHaveLength(1);
  });

  it("records a document authorization failure and recovers without duplication", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = readyManifest();
    delete manifest.policy;
    delete manifest.soul;
    delete manifest.goal;
    delete manifest.connections;
    delete manifest.recipes;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.documents = [campaignRunbook()];
    importTemplate(store, manifest);

    const failed = installTemplate(store, { actorId: "agent_viewer" });
    expect(failed.install.status).toBe("failed");
    expect(failed.failedStep).toMatchObject({ kind: "document", ref: campaignRunbook().path });
    expect(failed.failedStep?.error).toBe("Document step failed authorization, ownership, or validation checks.");
    expect(failed.install.resolvedResources.documentIds).toEqual([]);
    expect(store.snapshot().documents.filter((item) => item.path === campaignRunbook().path)).toHaveLength(0);

    const recovered = installTemplate(store);
    expect(recovered.install.id).toBe(failed.install.id);
    expect(recovered.install.status).toBe("installed");
    expect(recovered.install.resolvedResources.documentIds).toHaveLength(1);
    expect(store.snapshot().documents.filter((item) => item.path === campaignRunbook().path && item.status === "active")).toHaveLength(1);
  });

  it("separates private template documents by installer actor during apply", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_ayse",
      surface: "codex",
      label: "Editor Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Editor Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const spec = campaignRunbook();
    const manifest = readyManifest();
    delete manifest.policy;
    delete manifest.soul;
    delete manifest.goal;
    delete manifest.connections;
    delete manifest.recipes;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.documents = [spec];
    importTemplate(store, manifest);

    const first = installTemplate(store);
    const firstDocumentId = first.install.resolvedResources.documentIds?.[0] as string;
    const plan = store.planAgentTemplateInstall({
      ...SCOPE,
      actorId: "agent_editor",
      surface: "codex",
      slug: "solo-crypto-operator",
      now: NOW
    });
    const second = installTemplate(store, { actorId: "agent_editor" });
    const activeDocuments = store.snapshot().documents.filter((item) =>
      item.path === spec.path && item.status === "active"
    );

    expect(stepFor(plan.steps, "document", spec.path)).toEqual({
      kind: "document",
      ref: spec.path,
      action: "create",
      reason: `Inline document '${spec.path}' will be created.`
    });
    expect(second.install.status).toBe("installed");
    expect(second.failedStep).toBeUndefined();
    expect(second.install.resolvedResources.documentIds).not.toContain(firstDocumentId);
    expect(second.install.resolvedResources.created?.documentIds).not.toContain(firstDocumentId);
    expect(JSON.stringify(second.resourceVersion?.snapshot)).not.toContain(firstDocumentId);
    expect(activeDocuments).toHaveLength(2);
    expect(activeDocuments.map((item) => item.sourceUri)).toEqual(expect.arrayContaining([
      `serai://agent-templates/${SCOPE.workspaceId}/${SCOPE.projectId}/${first.install.templateId}/${SCOPE.actorId}/${spec.path}`,
      `serai://agent-templates/${SCOPE.workspaceId}/${SCOPE.projectId}/${first.install.templateId}/agent_editor/${spec.path}`
    ]));
    const firstMarking = store.snapshot().resourceMarkings.find((item) =>
      item.resourceKind === "document" && item.resourceId === firstDocumentId
    );
    const secondDocumentId = activeDocuments.find((item) => item.id !== firstDocumentId)?.id;
    const secondMarking = store.snapshot().resourceMarkings.find((item) =>
      item.resourceKind === "document" && item.resourceId === secondDocumentId
    );
    expect(firstMarking).toMatchObject({
      audience: "seat-private",
      seatOwnerId: "user_avenox"
    });
    expect(secondMarking).toMatchObject({
      audience: "seat-private",
      seatOwnerId: "user_ayse"
    });
    const internalInstall = store.snapshot().agentTemplateInstalls.find((item) => item.id === second.install.id);
    expect(internalInstall?.resolvedResources.documentIds).toHaveLength(2);
    expect(internalInstall?.resolvedResources.created?.documentIds).toHaveLength(2);
  });

  it("a project install never mutates a workspace-global harness profile (T1-16)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // The demo fixture ships harness_global_mcp: a workspace-GLOBAL profile for surface
    // "mcp". A project-scoped install whose manifest targets that same surface must
    // create its own project profile, not layer rules onto the global one.
    const manifest = readyManifest();
    manifest.harness = { surface: "mcp", rules: { requireHubForTools: true, skillEveryNToolCalls: 25 } };
    const globalBefore = store.snapshot().harnessProfiles.find((item) => item.id === "harness_global_mcp");
    expect(globalBefore?.scope).toBe("global");
    const globalRulesBefore = JSON.stringify(globalBefore?.rules);

    importTemplate(store, manifest);
    const result = installTemplate(store);
    expect(result.install.status).toBe("installed");

    const snapshot = store.snapshot();
    const globalAfter = snapshot.harnessProfiles.find((item) => item.id === "harness_global_mcp");
    expect(JSON.stringify(globalAfter?.rules)).toBe(globalRulesBefore);
    const created = snapshot.harnessProfiles.find((item) => item.id === result.install.resolvedResources.harnessProfileId);
    expect(created?.id).not.toBe("harness_global_mcp");
    expect(created?.scope).toBe("project");
    expect(created?.projectId).toBe("proj_serai");
    expect(created?.surface).toBe("mcp");
    expect(created?.rules.skillEveryNToolCalls).toBe(25);
  });

  it("re-running an installed template is an idempotent no-op", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const first = installTemplate(store);
    const receiptsAfterFirst = store.snapshot().receipts.length;

    const again = installTemplate(store);

    expect(again.alreadyInstalled).toBe(true);
    expect(again.install.id).toBe(first.install.id);
    expect(again.receipt?.id).toBe(first.receipt?.id);
    expect(store.snapshot().receipts.length).toBe(receiptsAfterFirst);
    expect(store.snapshot().goalProfiles.filter((goal) => goal.name === "Ship the product")).toHaveLength(1);
    expect(store.snapshot().agentTemplateInstalls).toHaveLength(1);
  });

  it("repairs a legacy same-version install whose dataset back-reference is missing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);
    const first = installTemplate(store);
    const datasetId = first.install.resolvedResources.datasetIds?.[0] as string;
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === first.install.id)!;
    delete persisted.resolvedResources.datasetIds;

    const repaired = installTemplate(store);

    expect(repaired.alreadyInstalled).toBe(false);
    expect(repaired.install.id).toBe(first.install.id);
    expect(repaired.install.resolvedResources.datasetIds).toContain(datasetId);
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance")).toHaveLength(1);
  });

  it("recreates a missing active dataset while repairing a legacy same-version back-reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);
    const first = installTemplate(store);
    const oldId = first.install.resolvedResources.datasetIds?.[0] as string;
    store.updateDataset({ ...SCOPE, datasetRef: oldId, status: "archived", now: "2026-06-10T13:00:00.000Z" });
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === first.install.id)!;
    delete persisted.resolvedResources.datasetIds;

    const repaired = installTemplate(store);
    const newId = repaired.install.resolvedResources.datasetIds?.find((id) => id !== oldId);

    expect(newId).toBeDefined();
    expect(store.snapshot().datasets.find((item) => item.id === oldId)?.status).toBe("archived");
    expect(store.snapshot().datasets.find((item) => item.id === newId)?.status).toBe("active");
  });

  it("defers prompt credentials as pending_activation, then converges on activation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = validManifest();
    manifest.recipes = [{ inline: inlineRecipe }];
    importTemplate(store, manifest);

    const first = installTemplate(store);
    expect(first.install.status).toBe("pending_activation");
    expect(first.receipt?.metadata?.installStatus).toBe("pending_activation");
    expect(first.install.installedAt).toBeUndefined();
    expect(first.install.pendingCredentials).toEqual([{ connectionSlug: "github-composio", key: "webhookSecret" }]);
    expect(first.install.resolvedResources.extensionInstallIds).toEqual([]);
    // Everything else still materialized.
    expect(first.install.resolvedResources.goalProfileId).toBeDefined();
    expect(first.install.resolvedResources.recipeIds).toHaveLength(1);

    const second = installTemplate(store, { credentials: { "github-composio.webhookSecret": "vault://test/github-webhook" } });
    expect(second.alreadyInstalled).toBe(false);
    expect(second.install.id).toBe(first.install.id);
    expect(second.install.status).toBe("installed");
    expect(second.receipt?.id).not.toBe(first.receipt?.id);
    expect(second.receipt?.metadata?.installStatus).toBe("installed");
    expect(second.resourceVersion?.sourceReceiptIds).toEqual([second.receipt?.id]);
    expect(second.install.pendingCredentials).toEqual([]);
    expect(second.install.resolvedResources.extensionInstallIds).toHaveLength(1);
    const extensionInstall = store.snapshot().extensionInstalls.find((item) => item.id === second.install.resolvedResources.extensionInstallIds[0]);
    expect(extensionInstall?.credentialRefs).toMatchObject({
      provider: "vault://test/github-provider",
      webhookSecret: "vault://test/github-webhook"
    });
    // Converge, not duplicate: same goal, one recipe, one imported recipe version.
    expect(second.install.resolvedResources.goalProfileId).toBe(first.install.resolvedResources.goalProfileId);
    expect(store.snapshot().goalProfiles.filter((goal) => goal.name === "Ship the product")).toHaveLength(1);
    const recipes = store.snapshot().recipes.filter((item) => item.slug === "morning-briefing");
    expect(recipes).toHaveLength(1);
    expect(store.snapshot().recipeVersions.filter((item) => item.recipeId === recipes[0]?.id)).toHaveLength(1);
  });

  it("refuses to write anything when the plan is blocked", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store); // full manifest: the weekly-report recipe ref is missing
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => installTemplate(store)).toThrow(/blocked: recipe:weekly-report.*Nothing was written/);

    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
    expect(store.snapshot().agentTemplateInstalls).toHaveLength(0);
  });

  it.each([
    ["manual reference", "manual-vault-reference", undefined],
    ["declared-only backend", "hub-native", "daytona"]
  ] as const)("preflights a historical %s binding before any template resource is written", (_label, catalogSlug, executorBackend) => {
    const dataset = createDemoDataset();
    const catalog = dataset.extensionCatalog.find((entry) => entry.slug === catalogSlug);
    if (!catalog) throw new Error(`fixture missing ${catalogSlug}`);
    catalog.tools.push({
      slug: "legacy-run",
      name: "legacy.run",
      namespace: "legacy",
      description: "Historical unwired template-binding fixture.",
      riskLevel: "write",
      requiresApproval: true,
      inputSchema: {},
      ...(executorBackend ? { executorBackend } : {})
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = readyManifest();
    manifest.connections = [{ catalogEntrySlug: catalogSlug, bindToProjectTools: true }];
    manifest.recipes = [];
    manifest.schedules = [];
    importTemplate(store, manifest);
    const before = store.snapshot();
    const countsBefore = {
      receipts: before.receipts.length,
      installs: before.agentTemplateInstalls.length,
      extensionInstalls: before.extensionInstalls.length,
      bindings: before.projectToolBindings.length,
      tools: before.tools.length,
      goals: before.goalProfiles.length
    };

    const plan = planTemplate(store);
    expect(stepFor(plan.steps, "connection", catalogSlug)).toMatchObject({ action: "blocked" });
    expect(stepFor(plan.steps, "connection", catalogSlug)?.reason).toMatch(/reference-only or not-executable/i);
    expect(() => installTemplate(store)).toThrow(new RegExp(`blocked: connection:${catalogSlug}.*Nothing was written`));

    const after = store.snapshot();
    expect({
      receipts: after.receipts.length,
      installs: after.agentTemplateInstalls.length,
      extensionInstalls: after.extensionInstalls.length,
      bindings: after.projectToolBindings.length,
      tools: after.tools.length,
      goals: after.goalProfiles.length
    }).toEqual(countsBefore);
  });

  it("rejects a blocked durable install before acquiring a database claim", async () => {
    const seedStore = new InMemoryHubStore(createDemoDataset());
    importTemplate(seedStore); // full manifest: the weekly-report recipe ref is missing
    let databaseCalls = 0;
    const client = {
      from: () => {
        databaseCalls += 1;
        throw new Error("blocked installation must not flush pending writes");
      },
      rpc: async () => {
        databaseCalls += 1;
        return { data: null, error: null };
      }
    } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(seedStore.snapshot(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(store.installAgentTemplateAtomic({
      ...SCOPE,
      surface: "claude-code",
      slug: "solo-crypto-operator",
      now: NOW
    })).rejects.toThrow(/blocked: recipe:weekly-report.*Nothing was written/);

    expect(databaseCalls).toBe(0);
    expect(store.snapshot().agentTemplateInstalls).toHaveLength(0);
  });

  it("records a hard mid-apply failure as failed with partial resources, then a re-run converges forward", () => {
    const dataset = createDemoDataset();
    // user_ayse is an editor: write-capable (souls, goals) but NOT admin-capable, so
    // the extension install step is the first to hard-fail.
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_ayse",
      surface: "claude-code",
      label: "Editor Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Editor Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = validManifest();
    delete manifest.policy;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.soul = { ...manifest.soul!, name: "Echo Variant" };
    manifest.datasets = [campaignDataset()];
    manifest.recipes = [{ inline: inlineRecipe }];
    manifest.connections = [{ catalogEntrySlug: "github-composio", credentials: { provider: { credentialRef: "vault://test/github-provider" } } }];
    importTemplate(store, manifest);

    const failed = installTemplate(store, { actorId: "agent_editor" });
    expect(failed.install.status).toBe("failed");
    expect(failed.failedStep).toMatchObject({ kind: "connection", ref: "github-composio" });
    expect(failed.receipt?.status).toBe("failed");
    // Steps before the failure landed; steps after it never ran.
    expect(failed.install.resolvedResources.soulProfileId).toBeDefined();
    expect(failed.install.resolvedResources.goalProfileId).toBeDefined();
    expect(failed.install.resolvedResources.datasetIds).toHaveLength(1);
    expect(failed.install.resolvedResources.recipeIds).toEqual([]);

    // Forward-only recovery: an admin-capable actor re-runs the SAME install.
    const recovered = installTemplate(store);
    expect(recovered.install.id).toBe(failed.install.id);
    expect(recovered.install.status).toBe("installed");
    expect(recovered.failedStep).toBeUndefined();
    expect(recovered.install.resolvedResources.soulProfileId).toBe(failed.install.resolvedResources.soulProfileId);
    expect(recovered.install.resolvedResources.extensionInstallIds).toHaveLength(1);
    expect(recovered.install.resolvedResources.datasetIds).toEqual(failed.install.resolvedResources.datasetIds);
    expect(recovered.install.resolvedResources.recipeIds).toHaveLength(1);
    expect(store.snapshot().soulProfiles.filter((soul) => soul.name === "Echo Variant")).toHaveLength(1);
    expect(store.snapshot().goalProfiles.filter((goal) => goal.name === "Ship the product")).toHaveLength(1);
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance")).toHaveLength(1);
  });

  it("records a dataset authorization failure and retries the same install without duplication", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = readyManifest();
    delete manifest.policy;
    delete manifest.soul;
    delete manifest.goal;
    delete manifest.connections;
    delete manifest.recipes;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);

    const failed = installTemplate(store, { actorId: "agent_viewer" });
    const recovered = installTemplate(store);

    expect(failed.install.status).toBe("failed");
    expect(failed.failedStep).toMatchObject({ kind: "dataset", ref: "campaign-performance" });
    expect(failed.failedStep?.error).toMatch(/editor-capable/);
    expect(recovered.install.id).toBe(failed.install.id);
    expect(recovered.install.status).toBe("installed");
    expect(recovered.install.resolvedResources.datasetIds).toHaveLength(1);
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance")).toHaveLength(1);
  });

  it("records an operation authorization failure and retries without duplicating external dependencies", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    store.createGoalProfile({
      dataset: store.snapshot(),
      ...SCOPE,
      name: "Ship the product",
      description: "External goal.",
      status: "active"
    });
    store.createDataset({ ...SCOPE, ...campaignDataset(), now: NOW });
    store.importRecipe({ ...SCOPE, manifest: inlineRecipe, publish: true, now: NOW });
    const manifest: AgentTemplateManifest = {
      version: "serai.template.v1",
      id: "solo-crypto-operator",
      templateVersion: "1.0.0",
      displayName: "Solo Crypto Operator",
      description: "Operation authorization retry fixture.",
      recipes: [{ ref: { slug: "morning-briefing" } }],
      operations: [campaignOperation({ runbookDocumentRef: undefined, scheduleRef: undefined })]
    };
    importTemplate(store, manifest);

    const failed = installTemplate(store, { actorId: "agent_viewer" });
    const recovered = installTemplate(store);

    expect(failed.install.status).toBe("failed");
    expect(failed.failedStep).toMatchObject({ kind: "operation", ref: "campaign-reporting" });
    expect(failed.failedStep?.error).toMatch(/editor-capable/);
    expect(recovered.install.id).toBe(failed.install.id);
    expect(recovered.install.status).toBe("installed");
    expect(recovered.install.resolvedResources.operationIds).toHaveLength(1);
    expect(recovered.install.resolvedResources.operationDatasetLinkIds).toHaveLength(1);
    expect(store.snapshot().operations.filter((item) => item.slug === "campaign-reporting" && item.status !== "archived")).toHaveLength(1);
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance" && item.status !== "archived")).toHaveLength(1);
  });

  it("tracks created provenance separately from converged resources", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const result = installTemplate(store);
    const resolved = result.install.resolvedResources;
    const created = resolved.created!;

    // The fixture Echo soul was converged onto, never created.
    expect(resolved.soulProfileId).toBe("soul_echo");
    expect(created.soulProfileId).toBeUndefined();
    // The goal, recipe, schedule, extension, and seat were all created.
    expect(created.goalProfileId).toBe(resolved.goalProfileId);
    expect(created.seatMemberId).toBe(resolved.seatMemberId);
    // B3 (all-surface modes): the mode step now owns the `all`-surface profile, so the
    // harness step CREATES the exact-surface claude-code profile — template lifecycle owns
    // it (created), and it must INHERIT the active mode's rules instead of shadowing them.
    expect(resolved.harnessProfileId).toBeDefined();
    expect(created.harnessProfileId).toBe(resolved.harnessProfileId);
    const mintedProfile = store.snapshot().harnessProfiles.find((item) => item.id === resolved.harnessProfileId);
    expect(mintedProfile?.surface).toBe("claude-code");
    expect(mintedProfile?.rules.mode).toBe("standard");
    expect(mintedProfile?.rules.enforcement).toBe("binding");
    expect(created.recipeIds).toEqual(resolved.recipeIds);
    expect(created.scheduleIds).toEqual(resolved.scheduleIds);
    expect(created.extensionInstallIds).toEqual(resolved.extensionInstallIds);
    // created.trustPresetIds carries ONLY the explicit template override —
    // seat/mode-provisioned presets belong to the seat/mode lifecycle.
    expect(created.trustPresetIds).toHaveLength(1);
    expect(resolved.trustPresetIds.length).toBeGreaterThan(created.trustPresetIds!.length);
    const overridePreset = store.snapshot().toolTrustPresets.find((preset) => preset.id === created.trustPresetIds![0]);
    expect(overridePreset?.toolPattern).toBe("github.*");
  });

  it("creates a requested trust preset when an existing one only covers a different risk level", () => {
    const dataset = createDemoDataset();
    dataset.toolTrustPresets.push({
      id: "preset_github_read_only_current_behavior",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      toolPattern: "github.*",
      riskLevel: "read",
      decision: "ask_before",
      reason: "Existing read-only GitHub preset.",
      createdBy: "agent_codex",
      createdAt: NOW,
      updatedAt: NOW,
      cedarPolicyId: "policy_github_read_only_current_behavior",
      policyBundleKey: "bundle_current_behavior",
      policyBundleVersion: "v1",
      policyBundleResourceVersionId: "rv_github_read_only_current_behavior",
      receiptId: "receipt_github_read_only_current_behavior"
    });
    const store = new InMemoryHubStore(dataset);
    importTemplate(store, readyManifest());

    const result = installTemplate(store);
    const createdPresetId = result.install.resolvedResources.created?.trustPresetIds?.[0];
    const createdPreset = store.snapshot().toolTrustPresets.find((preset) => preset.id === createdPresetId);

    expect(createdPreset).toMatchObject({
      toolPattern: "github.*",
      riskLevel: "write",
      decision: "ask_before"
    });
    expect(store.snapshot().toolTrustPresets.filter((preset) => preset.toolPattern === "github.*")).toEqual(expect.arrayContaining([
      expect.objectContaining({ riskLevel: "read" }),
      expect.objectContaining({ riskLevel: "write" })
    ]));
  });

  it("upgrades onto the same install record and flags dropped sections as orphans", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const v1 = installTemplate(store);
    const v1Snapshot = store.snapshot();
    const v1RecipeId = v1.install.resolvedResources.recipeIds[0];
    const v1RecipeVersionCount = v1Snapshot.recipeVersions.filter((item) => item.recipeId === v1RecipeId).length;
    const v1SoulReceiptIds = v1Snapshot.soulProfiles.find(
      (item) => item.id === v1.install.resolvedResources.soulProfileId
    )?.sourceReceiptIds;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    delete v2.schedules;
    const imported = importTemplate(store, v2);

    const upgraded = installTemplate(store);
    expect(upgraded.alreadyInstalled).toBe(false);
    expect(upgraded.install.id).toBe(v1.install.id);
    expect(upgraded.install.templateVersionId).toBe(imported.version.id);
    expect(upgraded.install.status).toBe("installed");
    expect(upgraded.orphans).toEqual([{ kind: "schedule", ref: "Morning briefing" }]);
    // The orphaned schedule is flagged, never removed or paused.
    const schedule = store.snapshot().workflowSchedules.find((item) => item.name === "Morning briefing");
    expect(schedule?.status).toBe("active");
    // Converge: nothing duplicated by the upgrade pass.
    expect(store.snapshot().goalProfiles.filter((goal) => goal.name === "Ship the product")).toHaveLength(1);
    expect(store.snapshot().toolTrustPresets.filter((preset) => preset.toolPattern === "github.*")).toHaveLength(1);
    expect(store.snapshot().recipeVersions.filter((item) => item.recipeId === v1RecipeId)).toHaveLength(v1RecipeVersionCount);
    expect(store.snapshot().soulProfiles.find(
      (item) => item.id === v1.install.resolvedResources.soulProfileId
    )?.sourceReceiptIds).toEqual(v1SoulReceiptIds);
    expect(store.snapshot().agentTemplateInstalls).toHaveLength(1);
  });

  it("three-way converges changed template-owned resources in place during an upgrade", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1Manifest = readyManifest();
    v1Manifest.soul = {
      ...v1Manifest.soul!,
      name: "Template Upgrade Soul",
      summary: "Version one soul.",
      body: "Version one body.",
      toneTags: ["v1"],
      boundaries: ["old-boundary"],
      anchors: ["old-anchor"]
    };
    v1Manifest.goal = {
      ...v1Manifest.goal!,
      name: "Template Upgrade Goal",
      description: "Version one goal.",
      anchors: ["old-goal-anchor"],
      sourceWeightOverrides: { repo_code: 2, docs: 1.5 },
      toolBoosts: { "hub.get_context": 2 },
      skillBoosts: { "old-skill": 2 }
    };
    v1Manifest.recipes = [{ inline: { ...inlineRecipe, title: "Template Upgrade Briefing" } }];
    v1Manifest.schedules = [{
      name: "Template upgrade briefing schedule",
      targetKind: "recipe",
      targetRef: "template-upgrade-briefing",
      intervalMinutes: 1440
    }];
    importTemplate(store, v1Manifest);
    const v1 = installTemplate(store);
    const ids = { ...v1.install.resolvedResources };

    const v2Manifest = readyManifest();
    v2Manifest.templateVersion = "1.1.0";
    v2Manifest.soul = {
      ...v2Manifest.soul!,
      name: "Template Upgrade Soul",
      summary: "Version two soul.",
      body: "Version two body.",
      toneTags: ["v2"],
      boundaries: [],
      anchors: ["new-anchor"],
      injectionMode: "always",
      appliesToSurfaces: ["codex"]
    };
    v2Manifest.goal = {
      ...v2Manifest.goal!,
      name: "Template Upgrade Goal",
      description: "Version two goal.",
      anchors: ["new-goal-anchor"],
      sourceWeightOverrides: { docs: 1.25 },
      toolBoosts: {},
      skillBoosts: { "new-skill": 1.75 }
    };
    v2Manifest.recipes = [{ inline: {
      ...inlineRecipe,
      title: "Template Upgrade Briefing",
      description: "Version two recipe.",
      purpose: "Compile the upgraded briefing."
    } }];
    v2Manifest.schedules = [{
      name: "Template upgrade briefing schedule",
      targetKind: "recipe",
      targetRef: "template-upgrade-briefing",
      intervalMinutes: 720,
      paramValues: { edition: "v2" }
    }];
    v2Manifest.harness = {
      surface: "claude-code",
      rules: { requireHubForTools: true, enforcement: "binding", skillEveryNToolCalls: 50 }
    };
    const imported = importTemplate(store, v2Manifest);

    const upgraded = installTemplate(store);
    const snapshot = store.snapshot();

    expect(upgraded.install.templateVersionId).toBe(imported.version.id);
    expect(upgraded.install.resolvedResources).toMatchObject({
      soulProfileId: ids.soulProfileId,
      goalProfileId: ids.goalProfileId,
      harnessProfileId: ids.harnessProfileId,
      recipeIds: ids.recipeIds,
      scheduleIds: ids.scheduleIds
    });
    expect(snapshot.soulProfiles.find((item) => item.id === ids.soulProfileId)).toMatchObject({
      summary: "Version two soul.",
      body: "Version two body.",
      toneTags: ["v2"],
      boundaries: [],
      anchors: ["new-anchor"],
      injectionMode: "always",
      appliesToSurfaces: ["codex"]
    });
    expect(snapshot.goalProfiles.find((item) => item.id === ids.goalProfileId)).toMatchObject({
      description: "Version two goal.",
      anchors: ["new-goal-anchor"],
      sourceWeightOverrides: { docs: 1.25 },
      toolBoosts: {},
      skillBoosts: { "new-skill": 1.75 }
    });
    const recipe = snapshot.recipes.find((item) => item.id === ids.recipeIds[0]);
    expect(recipe?.manifest.description).toBe("Version two recipe.");
    expect(snapshot.recipeVersions.filter((item) => item.recipeId === recipe?.id)).toHaveLength(2);
    expect(snapshot.workflowSchedules.find((item) => item.id === ids.scheduleIds[0])).toMatchObject({
      intervalMinutes: 720,
      paramValues: { edition: "v2" }
    });
    expect(snapshot.harnessProfiles.find((item) => item.id === ids.harnessProfileId)?.rules).toMatchObject({
      requireHubForTools: true,
      enforcement: "binding",
      skillEveryNToolCalls: 50
    });
  });

  it("three-way upgrades an owned operation, link role, and operation schedule in place", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = campaignOperationsManifest();
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const operationId = installed.install.resolvedResources.operationIds?.[0] as string;
    const linkId = installed.install.resolvedResources.operationDatasetLinkIds?.[0] as string;
    const scheduleId = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly campaign operations")!.id;

    const v2 = campaignOperationsManifest();
    v2.templateVersion = "1.1.0";
    const nextKpis = campaignOperation().kpis!.map((kpi) => ({ ...kpi, target: 2_000 }));
    v2.operations = [campaignOperation({
      objective: "Optimize governed campaign performance and publish the weekly report.",
      kpis: nextKpis,
      datasetLinks: [{ datasetRef: "campaign-performance", role: "write" }]
    })];
    v2.schedules = v2.schedules?.map((schedule) => schedule.name === "Weekly campaign operations"
      ? { ...schedule, intervalMinutes: 3 * 24 * 60, paramValues: { edition: "v2" } }
      : schedule);
    importTemplate(store, v2);

    const plan = planTemplate(store);
    expect(stepFor(plan.steps, "operation", "campaign-reporting")?.action).toBe("converge");
    expect(stepFor(plan.steps, "operation-dataset-link", "campaign-reporting:campaign-performance")?.action).toBe("converge");
    expect(stepFor(plan.steps, "schedule", "Weekly campaign operations")?.action).toBe("converge");
    const upgraded = installTemplate(store);
    const snapshot = store.snapshot();

    expect(upgraded.failedStep).toBeUndefined();
    expect(upgraded.install.resolvedResources.operationIds).toContain(operationId);
    expect(upgraded.install.resolvedResources.operationDatasetLinkIds).toContain(linkId);
    expect(snapshot.operations.find((item) => item.id === operationId)).toMatchObject({
      objective: "Optimize governed campaign performance and publish the weekly report.",
      scheduleId,
      kpis: [expect.objectContaining({ key: "impressions", target: 2_000 })]
    });
    expect(snapshot.operationDatasetLinks.find((item) => item.id === linkId)?.role).toBe("write");
    expect(snapshot.workflowSchedules.find((item) => item.id === scheduleId)).toMatchObject({
      intervalMinutes: 3 * 24 * 60,
      paramValues: { edition: "v2" },
      targetOperationId: operationId,
      version: 2
    });
  });

  it("blocks an operation upgrade after operator drift instead of overwriting it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const installed = installTemplate(store);
    const operationId = installed.install.resolvedResources.operationIds?.[0] as string;
    store.updateOperation({
      ...SCOPE,
      operationRef: operationId,
      objective: "Operator-owned objective drift.",
      now: "2026-06-10T13:00:00.000Z"
    });
    const v2 = campaignOperationsManifest();
    v2.templateVersion = "1.1.0";
    v2.operations = [campaignOperation({ objective: "Template version two objective." })];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "operation", "campaign-reporting")).toMatchObject({
      action: "blocked",
      reason: "Template-owned resource has manual drift; refusing to overwrite operator changes."
    });
    expect(store.snapshot().operations.find((item) => item.id === operationId)?.objective).toBe("Operator-owned objective drift.");
  });

  it("three-way updates an owned inline document in place with immutable revision history", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const documentId = installed.install.resolvedResources.documentIds?.[0] as string;
    const v1Revision = store.snapshot().documentRevisions.find((item) => item.documentId === documentId)!;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook({
      title: "Campaign reporting playbook",
      content: "# Campaign reporting\r\n\r\nCompile the governed weekly KPI narrative.\r\n"
    })];
    importTemplate(store, v2);

    const plan = planTemplate(store);
    const upgraded = installTemplate(store);
    const snapshot = store.snapshot();
    const document = snapshot.documents.find((item) => item.id === documentId);
    const revisions = snapshot.documentRevisions
      .filter((item) => item.documentId === documentId)
      .sort((left, right) => left.version - right.version);

    expect(stepFor(plan.steps, "document", campaignRunbook().path)).toMatchObject({
      action: "converge",
      reason: "Template-owned document will be updated in place."
    });
    expect(upgraded.install.resolvedResources.documentIds).toEqual([documentId]);
    expect(document).toMatchObject({ id: documentId, title: "Campaign reporting playbook", currentVersion: 2 });
    expect(revisions).toHaveLength(2);
    expect(revisions[0]).toMatchObject({ id: v1Revision.id, version: 1, content: campaignRunbook().content });
    expect(revisions[1]).toMatchObject({
      version: 2,
      parentRevisionId: v1Revision.id,
      operation: "update",
      content: "# Campaign reporting\n\nCompile the governed weekly KPI narrative.\n"
    });
    expect(snapshot.receipts.filter((item) => item.toolName === "hub_update_document")).toHaveLength(1);
    expect(snapshot.resourceVersions.filter((item) => item.resourceKind === "document" && item.resourceId === documentId)).toHaveLength(2);
  });

  it("blocks a same-spec upgrade after a template-owned document is manually edited", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const documentId = installed.install.resolvedResources.documentIds?.[0] as string;
    const document = store.snapshot().documents.find((item) => item.id === documentId)!;
    store.upsertDocument({
      ...SCOPE,
      surface: "claude-code",
      documentId,
      parentRevisionId: document.currentRevisionId,
      path: document.path,
      title: document.title,
      content: "# Operator-owned revision\n",
      metadata: document.metadata,
      now: "2026-06-10T13:00:00.000Z"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook()];
    importTemplate(store, v2);
    const receiptsBefore = store.snapshot().receipts.length;

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "document", campaignRunbook().path)).toMatchObject({
      action: "blocked",
      reason: "Template-owned document has manual drift; refusing to overwrite operator changes."
    });
    expect(() => installTemplate(store)).toThrow(/blocked: document:runbooks\/campaign-report\.md.*Nothing was written/);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("blocks recreation when a template-owned document was manually moved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const documentId = installed.install.resolvedResources.documentIds?.[0] as string;
    const document = store.snapshot().documents.find((item) => item.id === documentId)!;
    store.moveDocument({
      ...SCOPE,
      actorId: SCOPE.actorId,
      documentId,
      parentRevisionId: document.currentRevisionId,
      path: "runbooks/operator-campaign-report.md",
      now: "2026-06-10T13:00:00.000Z"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook()];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "document", campaignRunbook().path)).toMatchObject({
      action: "blocked",
      reason: `Template-owned document '${campaignRunbook().path}' moved after install; refusing to recreate over operator changes.`
    });
    expect(store.snapshot().documents.filter((item) => item.status === "active" && item.path === campaignRunbook().path)).toHaveLength(0);
    expect(store.snapshot().documents.find((item) => item.id === documentId)?.path).toBe("runbooks/operator-campaign-report.md");
  });

  it("blocks a readable owned-document upgrade when the installer actor lacks mutation access", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_editor",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_ayse",
      surface: "codex",
      label: "Editor Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Editor Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const documentId = installed.install.resolvedResources.documentIds?.[0] as string;
    store.promoteResource({
      ...SCOPE,
      resourceKind: "document",
      resourceId: documentId,
      toAudience: "project-shared"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook({ content: "# Version two\n" })];
    importTemplate(store, v2);
    const receiptsBefore = store.snapshot().receipts.length;

    const plan = store.planAgentTemplateInstall({
      ...SCOPE,
      actorId: "agent_editor",
      surface: "codex",
      slug: "solo-crypto-operator",
      now: NOW
    });

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "document", campaignRunbook().path)).toMatchObject({
      action: "blocked",
      reason: "Template-owned document is readable but cannot be mutated by this installer actor."
    });
    expect(() => store.installAgentTemplate({
      ...SCOPE,
      actorId: "agent_editor",
      surface: "codex",
      slug: "solo-crypto-operator",
      now: NOW
    })).toThrow(/blocked: document:runbooks\/campaign-report\.md.*Nothing was written/);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("never overwrites an external document when a later template version changes it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    const external = store.upsertDocument({ ...SCOPE, surface: "claude-code", ...spec, now: NOW }).document;
    const v1 = readyManifest();
    v1.documents = [spec];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    expect(installed.install.resolvedResources.created?.documentIds).toEqual([]);
    // Even a corrupt same-scope created-id backref cannot confer ownership without
    // the install's durable template marker on the document itself.
    installed.install.resolvedResources.created ??= {};
    installed.install.resolvedResources.created.documentIds = [external.id];

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook({ content: "# Template version two\n" })];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "document", spec.path)).toMatchObject({
      action: "blocked",
      reason: "Existing document differs from the requested template version and is not owned by this install."
    });
    expect(store.snapshot().documents.find((item) => item.id === external.id)?.contentHash).toBe(external.contentHash);
  });

  it("models a document rename as an owned orphan plus a newly created path", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const oldId = installed.install.resolvedResources.documentIds?.[0] as string;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook({ path: "runbooks/weekly-campaign-report.md" })];
    importTemplate(store, v2);

    const upgraded = installTemplate(store);
    const snapshot = store.snapshot();
    const newId = upgraded.install.resolvedResources.documentIds?.find((id) => id !== oldId);

    expect(upgraded.orphans).toContainEqual({ kind: "document", ref: campaignRunbook().path });
    expect(newId).toBeDefined();
    expect(snapshot.documents.find((item) => item.id === oldId)?.status).toBe("active");
    expect(snapshot.documents.find((item) => item.id === newId)).toMatchObject({
      path: "runbooks/weekly-campaign-report.md",
      status: "active"
    });
    expect(upgraded.install.resolvedResources.created?.documentIds).toEqual(expect.arrayContaining([oldId, newId]));
  });

  it("recreates an archived template-owned document without mutating its history", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const oldId = installed.install.resolvedResources.documentIds?.[0] as string;
    const old = store.snapshot().documents.find((item) => item.id === oldId)!;
    store.archiveDocument({
      ...SCOPE,
      surface: "claude-code",
      documentId: oldId,
      parentRevisionId: old.currentRevisionId,
      now: "2026-06-10T13:00:00.000Z"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook()];
    importTemplate(store, v2);

    const plan = planTemplate(store);
    const upgraded = installTemplate(store);
    const newId = upgraded.install.resolvedResources.documentIds?.find((id) => id !== oldId);

    expect(stepFor(plan.steps, "document", campaignRunbook().path)?.action).toBe("create");
    expect(newId).toBeDefined();
    expect(store.snapshot().documents.find((item) => item.id === oldId)?.status).toBe("archived");
    expect(store.snapshot().documents.find((item) => item.id === newId)?.status).toBe("active");
    expect(store.snapshot().documents.filter((item) => item.path === campaignRunbook().path && item.status === "active")).toHaveLength(1);
  });

  it("updates owned dataset metadata in place while preserving its immutable shape", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0];

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({
      name: "Campaign performance ledger",
      description: "Version two operator-facing description."
    })];
    importTemplate(store, v2);

    const plan = planTemplate(store);
    const upgraded = installTemplate(store);
    const snapshot = store.snapshot();
    const record = snapshot.datasets.find((item) => item.id === datasetId);

    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "converge",
      reason: "Template-owned dataset metadata will be updated in place."
    });
    expect(upgraded.install.resolvedResources.datasetIds).toEqual([datasetId]);
    expect(snapshot.datasets.filter((item) => item.slug === "campaign-performance")).toHaveLength(1);
    expect(record).toMatchObject({
      name: "Campaign performance ledger",
      description: "Version two operator-facing description.",
      rowSchema: campaignDataset().rowSchema,
      dims: campaignDataset().dims
    });
    expect(snapshot.receipts.some((item) => item.toolName === "hub_dataset_update")).toBe(true);
  });

  it("blocks an upgrade that changes a dataset's ordered dims", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({ dims: ["campaign_id", "channel"] })];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "blocked",
      reason: "Dataset rowSchema and ordered dims are immutable; use a new slug for the new shape."
    });
    expect(() => installTemplate(store)).toThrow(/blocked: dataset:campaign-performance.*Nothing was written/);
    expect(store.snapshot().agentTemplateInstalls[0]?.templateVersionId).toBe(installed.install.templateVersionId);
  });

  it("blocks an upgrade that changes a dataset's rowSchema", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({
      rowSchema: {
        type: "object",
        properties: {
          impressions: { type: "integer" },
          spend: { type: "number" },
          creative: { type: "string" },
          clicks: { type: "integer" }
        },
        required: ["impressions", "spend"]
      }
    })];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "blocked",
      reason: "Dataset rowSchema and ordered dims are immutable; use a new slug for the new shape."
    });
    expect(() => installTemplate(store)).toThrow(/blocked: dataset:campaign-performance.*Nothing was written/);
    expect(store.snapshot().agentTemplateInstalls[0]?.templateVersionId).toBe(installed.install.templateVersionId);
  });

  it("repairs a legacy missing dataset back-reference during an upgrade", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0] as string;
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === installed.install.id)!;
    delete persisted.resolvedResources.datasetIds;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({ name: "Campaign performance v2" })];
    importTemplate(store, v2);

    const upgraded = installTemplate(store);

    expect(upgraded.install.resolvedResources.datasetIds).toContain(datasetId);
    expect(store.snapshot().datasets.find((item) => item.id === datasetId)?.name).toBe("Campaign performance v2");
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance")).toHaveLength(1);
  });

  it("recreates an archived dataset when upgrading a legacy install without an active back-reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const oldId = installed.install.resolvedResources.datasetIds?.[0] as string;
    store.updateDataset({ ...SCOPE, datasetRef: oldId, status: "archived", now: "2026-06-10T13:00:00.000Z" });
    const persisted = store.snapshot().agentTemplateInstalls.find((item) => item.id === installed.install.id)!;
    delete persisted.resolvedResources.datasetIds;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset()];
    importTemplate(store, v2);

    const plan = planTemplate(store);
    const upgraded = installTemplate(store);
    const newId = upgraded.install.resolvedResources.datasetIds?.find((id) => id !== oldId);

    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({ action: "create" });
    expect(newId).toBeDefined();
    expect(store.snapshot().datasets.find((item) => item.id === oldId)?.status).toBe("archived");
    expect(store.snapshot().datasets.find((item) => item.id === newId)?.status).toBe("active");
  });

  it("blocks owned dataset metadata changes after operator drift", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0] as string;
    store.updateDataset({
      ...SCOPE,
      datasetRef: datasetId,
      name: "Operator-owned drift",
      now: "2026-06-10T13:00:00.000Z"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({ name: "Template version two" })];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "blocked",
      reason: "Template-owned dataset metadata has manual drift; refusing to overwrite operator changes."
    });
    expect(store.snapshot().datasets.find((item) => item.id === datasetId)?.name).toBe("Operator-owned drift");
  });

  it("blocks same-spec upgrades after template-owned dataset metadata drifts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0] as string;
    store.updateDataset({
      ...SCOPE,
      datasetRef: datasetId,
      description: "Operator changed this after installation.",
      now: "2026-06-10T13:00:00.000Z"
    });

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset()];
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "blocked",
      reason: "Template-owned dataset metadata has manual drift; refusing to overwrite operator changes."
    });
  });

  it("keeps compatible external dataset metadata operator-owned across upgrades", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const existing = store.createDataset({
      ...SCOPE,
      name: "Operator campaign ledger",
      slug: "campaign-performance",
      description: "Operator-managed description.",
      rowSchema: campaignDataset().rowSchema,
      dims: campaignDataset().dims,
      now: NOW
    }).record;
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    installTemplate(store);

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.datasets = [campaignDataset({ name: "Template version two", description: "Template v2 description." })];
    importTemplate(store, v2);

    const plan = planTemplate(store);
    const upgraded = installTemplate(store);
    const after = store.snapshot().datasets.find((item) => item.id === existing.id);

    expect(stepFor(plan.steps, "dataset", "campaign-performance")).toMatchObject({
      action: "converge",
      reason: "Compatible external dataset metadata remains operator-owned."
    });
    expect(upgraded.install.resolvedResources.created?.datasetIds).toEqual([]);
    expect(after).toMatchObject({
      name: "Operator campaign ledger",
      description: "Operator-managed description."
    });
  });

  it("flags a dropped dataset as an orphan without archiving it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.datasets = [campaignDataset()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0];

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    delete v2.datasets;
    importTemplate(store, v2);

    const upgraded = installTemplate(store);

    expect(upgraded.orphans).toContainEqual({ kind: "dataset", ref: "campaign-performance" });
    expect(store.snapshot().datasets.find((item) => item.id === datasetId)?.status).toBe("active");
  });

  it("flags dropped operation, link, and operation schedule refs as live orphans", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const installed = installTemplate(store);
    const operationId = installed.install.resolvedResources.operationIds?.[0];
    const linkId = installed.install.resolvedResources.operationDatasetLinkIds?.[0];
    const scheduleId = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly campaign operations")?.id;
    const v2 = campaignOperationsManifest();
    v2.templateVersion = "1.1.0";
    delete v2.operations;
    v2.schedules = v2.schedules?.filter((schedule) => schedule.name !== "Weekly campaign operations");
    importTemplate(store, v2);

    const upgraded = installTemplate(store);

    expect(upgraded.orphans).toEqual(expect.arrayContaining([
      { kind: "operation", ref: "campaign-reporting" },
      { kind: "operation-dataset-link", ref: "campaign-reporting:campaign-performance" },
      { kind: "schedule", ref: "Weekly campaign operations" }
    ]));
    expect(store.snapshot().operations.find((item) => item.id === operationId)?.status).toBe("active");
    expect(store.snapshot().operationDatasetLinks.some((item) => item.id === linkId)).toBe(true);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)?.status).toBe("active");
  });

  it("blocks an upgrade instead of overwriting manually drifted template-owned state", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1Manifest = readyManifest();
    v1Manifest.goal = { ...v1Manifest.goal!, name: "Drift Guard Goal", description: "Template version one." };
    importTemplate(store, v1Manifest);
    const v1 = installTemplate(store);
    const goal = store.snapshot().goalProfiles.find((item) => item.id === v1.install.resolvedResources.goalProfileId)!;
    store.appendGoalProfile({ ...goal, description: "Operator changed this outside the template.", updatedAt: "2026-06-10T13:00:00.000Z" });

    const v2Manifest = readyManifest();
    v2Manifest.templateVersion = "1.1.0";
    v2Manifest.goal = { ...v2Manifest.goal!, name: "Drift Guard Goal", description: "Template version two." };
    importTemplate(store, v2Manifest);

    const plan = planTemplate(store);
    expect(stepFor(plan.steps, "goal", "Drift Guard Goal")).toMatchObject({ action: "blocked" });
    expect(plan.status).toBe("blocked");
    expect(() => installTemplate(store)).toThrow(/blocked: goal:Drift Guard Goal.*Nothing was written/);
    expect(store.snapshot().goalProfiles.find((item) => item.id === goal.id)?.description).toBe("Operator changed this outside the template.");
    expect(store.snapshot().agentTemplateInstalls[0]?.templateVersionId).toBe(v1.install.templateVersionId);
  });

  it.each(["soul", "recipe", "schedule", "harness"] as const)(
    "blocks changed %s specs when the owned resource drifted after install",
    (kind) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const v1Manifest = readyManifest();
      v1Manifest.soul = { ...v1Manifest.soul!, name: "Matrix Drift Soul" };
      v1Manifest.recipes = [{ inline: { ...inlineRecipe, title: "Matrix Drift Briefing" } }];
      v1Manifest.schedules = [{
        name: "Matrix drift schedule",
        targetKind: "recipe",
        targetRef: "matrix-drift-briefing",
        intervalMinutes: 1440
      }];
      importTemplate(store, v1Manifest);
      const installed = installTemplate(store);
      const resolved = installed.install.resolvedResources;

      if (kind === "soul") {
        const soul = store.snapshot().soulProfiles.find((item) => item.id === resolved.soulProfileId)!;
        store.appendSoulProfile({ ...soul, summary: "Operator-authored Soul drift." });
      } else if (kind === "recipe") {
        store.importRecipe({
          ...SCOPE,
          recipeId: resolved.recipeIds[0],
          manifest: {
            ...inlineRecipe,
            title: "Matrix Drift Briefing",
            description: "Operator-authored recipe drift."
          },
          publish: true,
          now: NOW
        });
      } else if (kind === "schedule") {
        const schedule = store.snapshot().workflowSchedules.find((item) => item.id === resolved.scheduleIds[0])!;
        store.appendWorkflowSchedule({ ...schedule, intervalMinutes: 60 });
      } else {
        const harness = store.snapshot().harnessProfiles.find((item) => item.id === resolved.harnessProfileId)!;
        store.appendHarnessProfile({ ...harness, rules: { ...harness.rules, skillEveryNToolCalls: 13 } });
      }

      const v2Manifest = readyManifest();
      v2Manifest.templateVersion = "1.1.0";
      v2Manifest.soul = {
        ...v2Manifest.soul!,
        name: "Matrix Drift Soul",
        ...(kind === "soul" ? { summary: "Template version two Soul." } : {})
      };
      v2Manifest.recipes = [{ inline: {
        ...inlineRecipe,
        title: "Matrix Drift Briefing",
        ...(kind === "recipe" ? { description: "Template version two recipe." } : {})
      } }];
      v2Manifest.schedules = [{
        name: "Matrix drift schedule",
        targetKind: "recipe",
        targetRef: "matrix-drift-briefing",
        intervalMinutes: kind === "schedule" ? 720 : 1440
      }];
      if (kind === "harness") {
        v2Manifest.harness = {
          ...v2Manifest.harness!,
          rules: { ...v2Manifest.harness!.rules, skillEveryNToolCalls: 50 }
        };
      }
      importTemplate(store, v2Manifest);

      const plan = planTemplate(store);
      const ref = kind === "soul"
        ? "Matrix Drift Soul"
        : kind === "recipe"
          ? "matrix-drift-briefing"
          : kind === "schedule"
            ? "Matrix drift schedule"
            : "claude-code";
      expect(stepFor(plan.steps, kind, ref)).toMatchObject({ action: "blocked" });
      expect(plan.status).toBe("blocked");
    }
  );
});

describe("uninstallAgentTemplateOnStore", () => {
  function uninstallTemplate(store: InMemoryHubStore, overrides: { actorId?: string } = {}) {
    return store.uninstallAgentTemplate({ ...SCOPE, surface: "claude-code", slug: "solo-crypto-operator", now: NOW, ...overrides });
  }

  it("archives exactly what the install created and flips the record to uninstalled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const installed = installTemplate(store);
    const resolved = installed.install.resolvedResources;

    const result = uninstallTemplate(store);

    expect(result.alreadyUninstalled).toBe(false);
    expect(result.failedStep).toBeUndefined();
    expect(result.install.id).toBe(installed.install.id);
    expect(result.install.status).toBe("uninstalled");
    const snapshot = store.snapshot();
    // Schedule paused, recipe archived, extension disabled, goal archived, harness disabled.
    expect(snapshot.workflowSchedules.find((item) => item.id === resolved.scheduleIds[0])?.status).toBe("paused");
    expect(snapshot.recipes.find((item) => item.id === resolved.recipeIds[0])?.status).toBe("archived");
    expect(snapshot.extensionInstalls.find((item) => item.id === resolved.extensionInstallIds[0])?.status).toBe("disabled");
    expect(snapshot.goalProfiles.find((item) => item.id === resolved.goalProfileId)?.status).toBe("archived");
    // B3 (all-surface modes): the exact-surface claude-code profile is now CREATED by the
    // template's harness step, so its lifecycle owns it — uninstall disables it. The mode
    // lifecycle's `all`-surface profile is NOT the template's to archive: it stays enabled,
    // so the surface falls back to the still-governing mode posture (original invariant,
    // new shape: mode-lifecycle artifacts survive template uninstall).
    expect(snapshot.harnessProfiles.find((item) => item.id === resolved.harnessProfileId)?.enabled).toBe(false);
    const allSurfaceProfile = snapshot.harnessProfiles.find(
      (item) => item.surface === "all" && item.workspaceId === SCOPE.workspaceId && item.rules.mode === "standard"
    );
    expect(allSurfaceProfile?.enabled).toBe(true);
    // The unclaimed seat invite is retracted.
    expect(snapshot.members.find((item) => item.id === resolved.seatMemberId)?.status).toBe("disabled");
    // ONLY the template's explicit trust override expires — seat/mode presets survive.
    const expiredNow = snapshot.toolTrustPresets.filter((preset) => preset.expiresAt === NOW);
    expect(expiredNow).toHaveLength(1);
    expect(expiredNow[0]?.toolPattern).toBe("github.*");
    // The CONVERGED-onto fixture soul is untouched.
    expect(snapshot.soulProfiles.find((soul) => soul.id === "soul_echo")?.status).toBe("active");
    // ONE parent uninstall receipt + version snapshot; nothing hard-deleted.
    expect(snapshot.receipts.filter((item) => item.toolName === "hub_uninstall_agent_template")).toHaveLength(1);
    expect(result.receipt?.status).toBe("executed");
    expect(result.resourceVersion?.resourceKind).toBe("agent_template");
    expect(snapshot.recipes.some((item) => item.id === resolved.recipeIds[0])).toBe(true);
  });

  it("pauses an owned operation schedule, archives the owned operation, and retains link history", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const installed = installTemplate(store);
    const operationId = installed.install.resolvedResources.operationIds?.[0] as string;
    const linkId = installed.install.resolvedResources.operationDatasetLinkIds?.[0] as string;
    const scheduleId = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly campaign operations")!.id;

    const result = uninstallTemplate(store);

    expect(result.failedStep).toBeUndefined();
    expect(result.install.status).toBe("uninstalled");
    expect(store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)?.status).toBe("paused");
    expect(store.snapshot().operations.find((item) => item.id === operationId)?.status).toBe("archived");
    expect(store.snapshot().operationDatasetLinks.find((item) => item.id === linkId)).toMatchObject({ operationId, role: "read" });
    expect(store.snapshot().receipts.find((item) => result.stepReceiptIds.includes(item.id) && item.toolName === "hub_operation_set_status")).toBeDefined();
  });

  it("keeps operation uninstall retryable until an open cycle is abandoned", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const installed = installTemplate(store);
    const operationId = installed.install.resolvedResources.operationIds?.[0] as string;
    const opened = store.openOperationCycle({
      ...SCOPE,
      surface: "claude-code",
      operationRef: operationId,
      now: NOW
    });

    const failed = uninstallTemplate(store);

    expect(failed.failedStep).toMatchObject({ kind: "operation", ref: operationId });
    expect(failed.failedStep?.error).toMatch(/has an open cycle/);
    expect(failed.install.status).toBe("installed");
    expect(store.snapshot().operations.find((item) => item.id === operationId)?.status).toBe("active");

    store.abandonOperationCycle({
      ...SCOPE,
      surface: "claude-code",
      cycleId: opened.cycle.id,
      reason: "Template uninstall retry.",
      now: "2026-06-10T12:30:00.000Z"
    });
    const retried = uninstallTemplate(store);
    expect(retried.failedStep).toBeUndefined();
    expect(retried.install.status).toBe("uninstalled");
    expect(store.snapshot().operations.find((item) => item.id === operationId)?.status).toBe("archived");
  });

  it.each([
    { expiresAt: "2026-06-10T14:30:00.000+03:00", live: false },
    { expiresAt: "2026-06-10T10:00:00.000-03:00", live: true }
  ])("judges an owned schedule's $expiresAt lease by instant at uninstall", ({ expiresAt, live }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    installTemplate(store);
    const schedule = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly campaign operations")!;
    store.appendWorkflowSchedule({ ...schedule, claimToken: "claim-test", claimLeaseExpiresAt: expiresAt });
    const result = uninstallTemplate(store);
    if (live) {
      expect(result.failedStep).toMatchObject({ kind: "schedule", ref: schedule.id });
      expect(result.failedStep?.error).toMatch(/live claim/);
      expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.status).toBe("active");
    } else {
      expect(result.failedStep).toBeUndefined();
      expect(result.install.status).toBe("uninstalled");
      expect(store.snapshot().workflowSchedules.find((item) => item.id === schedule.id)?.status).toBe("paused");
    }
  });

  it("refuses to pause an owned schedule while its claim lease is live", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, campaignOperationsManifest());
    const installed = installTemplate(store);
    const scheduleId = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly campaign operations")!.id;
    const schedule = store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
    store.appendWorkflowSchedule({
      ...schedule,
      claimToken: "claim-test",
      claimLeaseExpiresAt: "2026-06-10T13:00:00.000Z"
    });

    const failed = uninstallTemplate(store);

    expect(failed.failedStep).toMatchObject({ kind: "schedule", ref: scheduleId });
    expect(failed.failedStep?.error).toMatch(/live claim/);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)?.status).toBe("active");
    const claimed = store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)!;
    store.appendWorkflowSchedule({ ...claimed, claimToken: undefined, claimLeaseExpiresAt: undefined });
    const retried = uninstallTemplate(store);
    expect(retried.failedStep).toBeUndefined();
    expect(store.snapshot().workflowSchedules.find((item) => item.id === scheduleId)?.status).toBe("paused");
  });

  it("archives a created soul and disables a created harness, but never converged ones", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    // No policy → no mode step → the harness step genuinely CREATES its profile.
    delete manifest.policy;
    manifest.soul = { ...manifest.soul!, name: "Echo Variant" };
    importTemplate(store, manifest);
    const installed = installTemplate(store);
    expect(installed.install.resolvedResources.created?.soulProfileId).toBeDefined();
    expect(installed.install.resolvedResources.created?.harnessProfileId).toBeDefined();

    uninstallTemplate(store);

    const snapshot = store.snapshot();
    expect(snapshot.soulProfiles.filter((soul) => soul.name === "Echo Variant")).toHaveLength(1);
    expect(snapshot.soulProfiles.find((soul) => soul.name === "Echo Variant")?.status).toBe("archived");
    expect(snapshot.soulProfiles.find((soul) => soul.id === "soul_echo")?.status).toBe("active");
    expect(snapshot.harnessProfiles.find((item) => item.id === installed.install.resolvedResources.harnessProfileId)?.enabled).toBe(false);
  });

  it("archives a created dataset but leaves an exact-shape converged dataset active", () => {
    const createdStore = new InMemoryHubStore(createDemoDataset());
    const createdManifest = readyManifest();
    createdManifest.datasets = [campaignDataset()];
    importTemplate(createdStore, createdManifest);
    const createdInstall = installTemplate(createdStore);
    const createdDatasetId = createdInstall.install.resolvedResources.datasetIds?.[0];

    uninstallTemplate(createdStore);

    expect(createdStore.snapshot().datasets.find((item) => item.id === createdDatasetId)?.status).toBe("archived");
    expect(createdStore.snapshot().receipts.some((item) => item.toolName === "hub_dataset_update")).toBe(true);

    const convergedStore = new InMemoryHubStore(createDemoDataset());
    const spec = campaignDataset();
    const existing = convergedStore.createDataset({
      ...SCOPE,
      name: "Operator-owned campaign data",
      slug: spec.slug,
      rowSchema: spec.rowSchema,
      dims: spec.dims,
      now: NOW
    }).record;
    const convergedManifest = readyManifest();
    convergedManifest.datasets = [spec];
    importTemplate(convergedStore, convergedManifest);
    installTemplate(convergedStore);

    uninstallTemplate(convergedStore);

    expect(convergedStore.snapshot().datasets.find((item) => item.id === existing.id)?.status).toBe("active");
  });

  it("archives created documents with a revision but leaves converged documents active", () => {
    const createdStore = new InMemoryHubStore(createDemoDataset());
    const createdManifest = readyManifest();
    createdManifest.documents = [campaignRunbook()];
    importTemplate(createdStore, createdManifest);
    const createdInstall = installTemplate(createdStore);
    const createdDocumentId = createdInstall.install.resolvedResources.documentIds?.[0] as string;

    uninstallTemplate(createdStore);

    const archived = createdStore.snapshot().documents.find((item) => item.id === createdDocumentId);
    const archiveRevisions = createdStore.snapshot().documentRevisions
      .filter((item) => item.documentId === createdDocumentId)
      .sort((left, right) => left.version - right.version);
    expect(archived).toMatchObject({ status: "archived", currentVersion: 2 });
    expect(archiveRevisions).toHaveLength(2);
    expect(archiveRevisions[1]).toMatchObject({ operation: "archive", parentRevisionId: archiveRevisions[0]?.id });
    expect(createdStore.snapshot().receipts.some((item) => item.toolName === "hub_archive_document")).toBe(true);
    expect(createdStore.snapshot().resourceVersions.filter((item) => item.resourceKind === "document" && item.resourceId === createdDocumentId)).toHaveLength(2);

    const convergedStore = new InMemoryHubStore(createDemoDataset());
    const spec = campaignRunbook();
    const external = convergedStore.upsertDocument({ ...SCOPE, surface: "claude-code", ...spec, now: NOW }).document;
    const convergedManifest = readyManifest();
    convergedManifest.documents = [spec];
    importTemplate(convergedStore, convergedManifest);
    installTemplate(convergedStore);

    uninstallTemplate(convergedStore);

    expect(convergedStore.snapshot().documents.find((item) => item.id === external.id)?.status).toBe("active");
    expect(convergedStore.snapshot().documentRevisions.filter((item) => item.documentId === external.id)).toHaveLength(1);
  });

  it("archives both current and orphaned documents owned across upgrades", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const v1 = readyManifest();
    v1.documents = [campaignRunbook()];
    importTemplate(store, v1);
    const installed = installTemplate(store);
    const oldId = installed.install.resolvedResources.documentIds?.[0] as string;

    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.documents = [campaignRunbook({ path: "runbooks/weekly-campaign-report.md" })];
    importTemplate(store, v2);
    const upgraded = installTemplate(store);
    const newId = upgraded.install.resolvedResources.documentIds?.find((id) => id !== oldId) as string;

    uninstallTemplate(store);

    expect(store.snapshot().documents.find((item) => item.id === oldId)?.status).toBe("archived");
    expect(store.snapshot().documents.find((item) => item.id === newId)?.status).toBe("archived");
  });

  it("never archives a workspace-global document from a corrupt project ownership back-reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const global = store.upsertDocument({
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: "claude-code",
      ...campaignRunbook({ path: "runbooks/global-campaign-report.md" }),
      now: NOW
    }).document;
    importTemplate(store, readyManifest());
    const installed = installTemplate(store);
    installed.install.resolvedResources.created ??= {};
    installed.install.resolvedResources.created.documentIds = [global.id];

    uninstallTemplate(store);

    expect(store.snapshot().documents.find((item) => item.id === global.id)?.status).toBe("active");
  });

  it("never archives an unrelated same-project document from a corrupt ownership back-reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const unrelated = store.upsertDocument({
      ...SCOPE,
      surface: "claude-code",
      ...campaignRunbook({ path: "runbooks/operator-owned.md", title: "Operator-owned" }),
      now: NOW
    }).document;
    importTemplate(store, readyManifest());
    const installed = installTemplate(store);
    installed.install.resolvedResources.created ??= {};
    installed.install.resolvedResources.created.documentIds = [unrelated.id];

    uninstallTemplate(store);

    expect(store.snapshot().documents.find((item) => item.id === unrelated.id)?.status).toBe("active");
    expect(store.snapshot().documentRevisions.filter((item) => item.documentId === unrelated.id)).toHaveLength(1);
  });

  it("keeps a failed document uninstall retryable, then archives it with the owning actor", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = readyManifest();
    delete manifest.policy;
    delete manifest.soul;
    delete manifest.goal;
    delete manifest.connections;
    delete manifest.recipes;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.documents = [campaignRunbook()];
    importTemplate(store, manifest);
    const installed = installTemplate(store);
    const documentId = installed.install.resolvedResources.documentIds?.[0] as string;

    const failed = uninstallTemplate(store, { actorId: "agent_viewer" });
    expect(failed.install.status).toBe("installed");
    expect(failed.failedStep).toMatchObject({ kind: "document", ref: documentId });
    expect(store.snapshot().documents.find((item) => item.id === documentId)?.status).toBe("active");

    const recovered = uninstallTemplate(store);
    expect(recovered.install.status).toBe("uninstalled");
    expect(recovered.failedStep).toBeUndefined();
    expect(store.snapshot().documents.find((item) => item.id === documentId)?.status).toBe("archived");
    expect(store.snapshot().documentRevisions.filter((item) => item.documentId === documentId)).toHaveLength(2);
  });

  it("never archives a workspace-global dataset from a corrupt project ownership back-reference", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const global = store.createDataset({
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      name: "Global campaign ledger",
      slug: "global-campaign-ledger",
      rowSchema: { type: "object", properties: { spend: { type: "number" } } },
      now: NOW
    }).record;
    importTemplate(store, readyManifest());
    const installed = installTemplate(store);
    installed.install.resolvedResources.created ??= {};
    installed.install.resolvedResources.created.datasetIds = [global.id];

    uninstallTemplate(store);

    expect(store.snapshot().datasets.find((item) => item.id === global.id)?.status).toBe("active");
  });

  it("keeps a failed dataset uninstall retryable, then archives it with an editor-capable actor", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const manifest = readyManifest();
    delete manifest.policy;
    delete manifest.soul;
    delete manifest.goal;
    delete manifest.connections;
    delete manifest.recipes;
    delete manifest.schedules;
    delete manifest.harness;
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);
    const installed = installTemplate(store);
    const datasetId = installed.install.resolvedResources.datasetIds?.[0] as string;

    const failed = uninstallTemplate(store, { actorId: "agent_viewer" });
    const recovered = uninstallTemplate(store);

    expect(failed.install.status).toBe("installed");
    expect(failed.failedStep).toMatchObject({ kind: "dataset", ref: datasetId });
    expect(failed.failedStep?.error).toMatch(/editor-capable/);
    expect(recovered.install.status).toBe("uninstalled");
    expect(store.snapshot().datasets.find((item) => item.id === datasetId)?.status).toBe("archived");
  });

  it("is idempotent and throws when nothing is installed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    expect(() => uninstallTemplate(store)).toThrow(/not installed in this workspace\/project scope/);

    installTemplate(store);
    uninstallTemplate(store);
    const receiptsAfter = store.snapshot().receipts.length;

    const again = uninstallTemplate(store);
    expect(again.alreadyUninstalled).toBe(true);
    expect(store.snapshot().receipts.length).toBe(receiptsAfter);
  });

  it("re-installing after an uninstall starts a fresh install record", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.datasets = [campaignDataset()];
    importTemplate(store, manifest);
    const first = installTemplate(store);
    const firstDatasetId = first.install.resolvedResources.datasetIds?.[0] as string;
    uninstallTemplate(store);

    const second = installTemplate(store);
    const secondDatasetId = second.install.resolvedResources.datasetIds?.find((id) => id !== firstDatasetId) as string;
    expect(second.alreadyInstalled).toBe(false);
    expect(second.install.id).not.toBe(first.install.id);
    expect(second.install.status).toBe("installed");
    expect(secondDatasetId).toBeDefined();
    expect(secondDatasetId).not.toBe(firstDatasetId);
    expect(store.snapshot().datasets.find((item) => item.id === firstDatasetId)?.status).toBe("archived");
    expect(store.snapshot().datasets.find((item) => item.id === secondDatasetId)?.status).toBe("active");
    expect(store.snapshot().datasets.filter((item) => item.slug === "campaign-performance" && item.status === "active")).toHaveLength(1);
    expect(store.snapshot().agentTemplateInstalls).toHaveLength(2);
  });

  it("uninstalls the active reinstall instead of stopping at an older uninstalled record", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const first = installTemplate(store);
    uninstallTemplate(store);
    const second = installTemplate(store);

    const result = uninstallTemplate(store);

    expect(result.alreadyUninstalled).toBe(false);
    expect(result.install.id).toBe(second.install.id);
    expect(store.snapshot().agentTemplateInstalls.find((item) => item.id === first.install.id)?.status).toBe("uninstalled");
    expect(store.snapshot().agentTemplateInstalls.find((item) => item.id === second.install.id)?.status).toBe("uninstalled");
  });
});

/**
 * B-C3-TEMPLATE-MODE-PRECONDITION. Installing or upgrading a template used to apply its
 * `policy.mode` with a direct `store.applyMode`, so a template could move a scope to `yolo` without
 * the per-action approval `hub mode set` needs. The manifest mode is now a precondition: it must
 * already govern the scope, put there through the governed mode tools, and the installer writes no
 * mode at all.
 */
describe("template mode precondition", () => {
  const SURFACE = "claude-code" as const;

  function modeManifest(mode: AgentTemplateModeName): AgentTemplateManifest {
    const manifest = readyManifest();
    manifest.policy = { ...manifest.policy, mode };
    return manifest;
  }

  /** Everything an install could write, so "nothing was written" is checked, not assumed. */
  function writeSurface(store: InMemoryHubStore): string {
    const snapshot = store.snapshot();
    return JSON.stringify({
      members: snapshot.members,
      receipts: snapshot.receipts.map((receipt) => receipt.id),
      toolTrustPresets: snapshot.toolTrustPresets,
      harnessProfiles: snapshot.harnessProfiles,
      agentTemplateInstalls: snapshot.agentTemplateInstalls,
      soulProfiles: snapshot.soulProfiles.length,
      goalProfiles: snapshot.goalProfiles.length,
      extensionInstalls: snapshot.extensionInstalls.length,
      recipes: snapshot.recipes.length,
      workflowSchedules: snapshot.workflowSchedules.length,
      resourceVersions: snapshot.resourceVersions.length
    });
  }

  function governingMode(store: InMemoryHubStore) {
    return effectiveModeEnforcement(store.snapshot(), { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, surface: SURFACE });
  }

  function modeReceipts(store: InMemoryHubStore): string[] {
    return store.snapshot().receipts
      .filter((receipt) => /set_mode|apply_mode|clear_mode/.test(receipt.toolName))
      .map((receipt) => receipt.id);
  }

  /** `hub mode set` as an operator runs it: the governed tool, its approval, then the resume. */
  async function setModeThroughGovernedTool(store: InMemoryHubStore, mode: string, ttlMs?: number) {
    const call = {
      store,
      ...SCOPE,
      surface: SURFACE,
      toolName: "hub.set_mode",
      toolInput: { surface: SURFACE, mode, scope: "project", ...(ttlMs === undefined ? {} : { ttlMs }) },
      enrichment: false as const
    };
    const gated = await invokeToolThroughHub(call);
    expect(gated.decision).toBe("needs_approval");
    expect(governingMode(store).modeName).not.toBe(mode);
    store.decideApproval({
      workspaceId: SCOPE.workspaceId,
      projectId: gated.approval!.projectId,
      actorId: SCOPE.actorId,
      approvalId: gated.approval!.id,
      decision: "approved",
      decidedBy: resolveActorAccess(store.snapshot(), SCOPE.workspaceId, SCOPE.actorId).userId,
      reason: "Operator reviewed the mode change.",
      ownerOverride: true
    });
    const executed = await invokeToolThroughHub({ ...call, approvalId: gated.approval!.id });
    expect(executed.decision).toBe("executed");
    expect(governingMode(store)).toMatchObject({ modeName: mode, expiredOut: false });
  }

  describe("a template cannot weaken the posture", () => {
    it.each([
      ["hub defaults (no mode set)", undefined],
      ["standard", "standard"],
      ["safe", "safe"]
    ] as const)("blocks a yolo template while the scope runs on %s, before any write, even for an owner", (_label, active) => {
      const store = new InMemoryHubStore(createDemoDataset());
      expect(resolveActorAccess(store.snapshot(), SCOPE.workspaceId, SCOPE.actorId).role).toBe("owner");
      importTemplate(store, modeManifest("yolo"), { establishMode: false });
      if (active) establishMode(store, active);
      const before = writeSurface(store);

      const plan = planTemplate(store);
      expect(plan.status).toBe("blocked");
      expect(plan.blockedRefs).toContain("mode:yolo");
      const step = stepFor(plan.steps, "mode", "yolo");
      expect(step?.action).toBe("blocked");
      expect(step?.reason).toContain("A template never changes an operating mode");
      expect(step?.reason).toContain("`hub mode set --name yolo --scope project`");
      expect(step?.reason).toContain("complete its approval");

      expect(() => installTemplate(store)).toThrow(
        /^Agent template install is blocked: .*mode:yolo.*\. Mode 'yolo' is not the active operating mode for this project .*`hub mode set --name yolo --scope project`.* Nothing was written\.$/
      );
      expect(writeSurface(store)).toBe(before);
      expect(governingMode(store).modeName).toBe(active);
    });

    it("names the active mode, or hub defaults, in the recovery", () => {
      const fresh = new InMemoryHubStore(createDemoDataset());
      importTemplate(fresh, modeManifest("yolo"), { establishMode: false });
      expect(stepFor(planTemplate(fresh).steps, "mode", "yolo")?.reason).toContain("(active: hub defaults (no mode set))");

      const safe = new InMemoryHubStore(createDemoDataset());
      importTemplate(safe, modeManifest("yolo"), { establishMode: false });
      establishMode(safe, "safe");
      expect(stepFor(planTemplate(safe).steps, "mode", "yolo")?.reason).toContain("(active: 'safe')");
    });

    it("does not treat an implicit default as an established `standard`", () => {
      // Hub defaults are not the `standard` mode: no harness marker says so, and applying it is
      // still a posture write the template may not make.
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("standard"), { establishMode: false });
      const before = writeSurface(store);

      expect(stepFor(planTemplate(store).steps, "mode", "standard")?.action).toBe("blocked");
      expect(() => installTemplate(store)).toThrow(/mode:standard.*`hub mode set --name standard --scope project`.*Nothing was written\.$/);
      expect(writeSurface(store)).toBe(before);
    });

    it("does not let a lapsed time-boxed mode count, whatever clock the caller sends", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
        const store = new InMemoryHubStore(createDemoDataset());
        importTemplate(store, modeManifest("yolo"), { establishMode: false });
        store.applyMode({ ...SCOPE, surface: SURFACE, mode: "yolo", ttlMs: 3_600_000 });
        expect(governingMode(store)).toMatchObject({ modeName: "yolo", expiredOut: false });

        vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
        expect(governingMode(store)).toMatchObject({ modeName: "yolo", expiredOut: true });
        const before = writeSurface(store);
        // The caller's `now` is install bookkeeping: backdating it to inside the TTL revives nothing.
        const backdated = { ...SCOPE, surface: SURFACE, slug: "solo-crypto-operator", now: "2026-06-10T12:30:00.000Z" };

        const plan = store.planAgentTemplateInstall(backdated);
        expect(stepFor(plan.steps, "mode", "yolo")).toMatchObject({ action: "blocked" });
        expect(stepFor(plan.steps, "mode", "yolo")?.reason).toContain("(active: 'yolo' (expired))");
        expect(() => store.installAgentTemplate(backdated)).toThrow(/mode:yolo.*Nothing was written\.$/);
        expect(writeSurface(store)).toBe(before);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a mode established through the governed path", () => {
    it("installs without a mode receipt, a TTL extension or replacement presets", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
        const store = new InMemoryHubStore(createDemoDataset());
        const manifest = modeManifest("yolo");
        // Leave the harness posture to the mode: this test compares the governing marker.
        manifest.harness = { surface: "claude-code", rules: { requireHubForTools: true, skillEveryNToolCalls: 25 } };
        importTemplate(store, manifest, { establishMode: false });
        await setModeThroughGovernedTool(store, "yolo", 3_600_000);
        const modePresets = () => store.snapshot().toolTrustPresets
          .filter((preset) => (preset.metadata as { seraiMode?: unknown } | undefined)?.seraiMode)
          .map((preset) => ({ id: preset.id, expiresAt: preset.expiresAt, updatedAt: preset.updatedAt, decision: preset.decision }));
        const presetsBefore = modePresets();
        const modeReceiptsBefore = modeReceipts(store);
        const markerBefore = JSON.stringify(governingMode(store));
        expect(presetsBefore.length).toBeGreaterThan(0);
        expect(presetsBefore.every((preset) => preset.expiresAt === "2026-06-10T13:00:00.000Z")).toBe(true);

        // Half an hour later: a re-applied mode would push the expiry to 13:30.
        vi.setSystemTime(new Date("2026-06-10T12:30:00.000Z"));
        const plan = planTemplate(store);
        expect(plan.status).toBe("ready");
        expect(stepFor(plan.steps, "mode", "yolo")).toMatchObject({
          action: "converge",
          reason: "Mode 'yolo' is already active for this scope; the template does not change operating modes."
        });
        const result = installTemplate(store);

        expect(result.install.status).toBe("installed");
        expect(result.failedStep).toBeUndefined();
        expect(modePresets()).toEqual(presetsBefore);
        expect(modeReceipts(store)).toEqual(modeReceiptsBefore);
        expect(JSON.stringify(governingMode(store))).toBe(markerBefore);
        // No step receipt belongs to a mode tool, and no mode preset joined the install's set.
        const stepTools = result.stepReceiptIds.map((id) => store.snapshot().receipts.find((receipt) => receipt.id === id)?.toolName);
        expect(stepTools.some((tool) => /mode/.test(tool ?? ""))).toBe(false);
        const modePresetIds = new Set(presetsBefore.map((preset) => preset.id));
        expect(result.install.resolvedResources.trustPresetIds.some((id) => modePresetIds.has(id))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads the mode that governs the scope: a workspace mode does not cover a project with its own profile", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("safe"), { establishMode: false });
      store.applyMode({ ...SCOPE, surface: SURFACE, mode: "safe", scope: "workspace", now: NOW });
      // The demo project carries its own harness profile, which outranks the workspace one.
      expect(governingMode(store).modeName).toBeUndefined();

      expect(stepFor(planTemplate(store).steps, "mode", "safe")?.action).toBe("blocked");
      // The workspace itself is governed by it, and the recovery names the workspace scope.
      const workspace = templateLifecycle.agentTemplateModePrecondition(
        store.snapshot(), { workspaceId: SCOPE.workspaceId, surface: SURFACE }, "safe"
      );
      expect(workspace).toMatchObject({ established: true, scope: "workspace", activeMode: "safe", command: "hub mode set --name safe --scope workspace" });
      expect(templateLifecycle.agentTemplateModePrecondition(
        store.snapshot(), { workspaceId: SCOPE.workspaceId, surface: SURFACE }, "yolo"
      )).toMatchObject({ established: false, command: "hub mode set --name yolo --scope workspace" });
    });
  });

  describe("upgrade and stale readiness", () => {
    function upgradedManifest(mode: Parameters<typeof modeManifest>[0]): AgentTemplateManifest {
      const manifest = modeManifest(mode);
      manifest.templateVersion = "1.1.0";
      manifest.description = "An always-on operator agent, second edition.";
      return manifest;
    }

    it("blocks an upgrade whose new version asks for a mode that is not active", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("standard"));
      expect(installTemplate(store).install.status).toBe("installed");
      importTemplate(store, upgradedManifest("yolo"), { establishMode: false });
      const before = writeSurface(store);

      expect(stepFor(planTemplate(store).steps, "mode", "yolo")?.action).toBe("blocked");
      expect(() => installTemplate(store)).toThrow(/mode:yolo.*Nothing was written\.$/);
      expect(writeSurface(store)).toBe(before);
      expect(governingMode(store).modeName).toBe("standard");
    });

    it("blocks an upgrade when the operator has since moved the scope to another mode", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("standard"));
      expect(installTemplate(store).install.status).toBe("installed");
      establishMode(store, "safe");
      importTemplate(store, upgradedManifest("standard"), { establishMode: false });
      const before = writeSurface(store);

      expect(() => installTemplate(store)).toThrow(/mode:standard.*\(active: 'safe'\).*Nothing was written\.$/);
      expect(writeSurface(store)).toBe(before);
      // The operator's mode stands: the upgrade did not put `standard` back.
      expect(governingMode(store).modeName).toBe("safe");
    });

    it("refuses with nothing written when the mode stops governing between the plan and materialization", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("standard"));
      // The plan reads one snapshot; every later read sees the scope after a concurrent clear.
      let planned = false;
      let cleared = false;
      const racing = Object.create(store) as InMemoryHubStore;
      racing.snapshot = () => {
        if (planned && !cleared) {
          cleared = true;
          store.clearMode({ ...SCOPE, surface: SURFACE, now: NOW });
        }
        planned = true;
        return store.snapshot();
      };
      const membersBefore = store.snapshot().members.length;

      expect(() => templateLifecycle.installAgentTemplateOnStore(racing, {
        ...SCOPE, surface: SURFACE, slug: "solo-crypto-operator", now: NOW
      })).toThrow(/^Agent template install is blocked: mode:standard\. .*Nothing was written\.$/);

      expect(cleared).toBe(true);
      expect(store.snapshot().members).toHaveLength(membersBefore);
      expect(store.snapshot().agentTemplateInstalls).toHaveLength(0);
      expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_install_agent_template")).toBe(false);
      expect(governingMode(store).modeName).toBeUndefined();
    });

    it("fails forward at the mode step, without re-applying it, when an earlier step moves the mode", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, modeManifest("standard"));
      // The seat step runs before the mode step; here it races a concurrent `hub mode clear`.
      const racing = Object.create(store) as InMemoryHubStore;
      racing.onboardSeatFromTemplate = (input) => {
        const result = store.onboardSeatFromTemplate(input);
        store.clearMode({ ...SCOPE, surface: SURFACE, now: NOW });
        return result;
      };
      const applyMode = vi.fn(store.applyMode.bind(store));
      racing.applyMode = applyMode;

      const result = templateLifecycle.installAgentTemplateOnStore(racing, {
        ...SCOPE, surface: SURFACE, slug: "solo-crypto-operator", now: NOW
      });

      expect(result.install.status).toBe("failed");
      expect(result.failedStep).toMatchObject({ kind: "mode", ref: "standard" });
      expect(result.failedStep?.error).toContain("`hub mode set --name standard --scope project`");
      // The installer never reaches for the store's mode write, even with it within reach.
      expect(applyMode).not.toHaveBeenCalled();
      expect(governingMode(store).modeName).toBeUndefined();
    });
  });

  describe("templates that ask for no mode", () => {
    it("install on hub defaults exactly as before, with no mode step and no mode write", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const manifest = readyManifest();
      manifest.policy = { seatTemplateKey: manifest.policy?.seatTemplateKey, trustPresetOverrides: manifest.policy?.trustPresetOverrides };
      importTemplate(store, manifest);
      const modeBefore = JSON.stringify(governingMode(store));

      const plan = planTemplate(store);
      expect(plan.status).toBe("ready");
      expect(plan.steps.some((step) => step.kind === "mode")).toBe(false);
      const result = installTemplate(store);

      expect(result.install.status).toBe("installed");
      expect(JSON.stringify(governingMode(store))).toBe(modeBefore);
      expect(modeReceipts(store)).toEqual([]);
    });
  });

  describe("the harness section cannot stand in for a mode change", () => {
    function harnessManifest(mode: AgentTemplateModeName, harness: NonNullable<AgentTemplateManifest["harness"]>): AgentTemplateManifest {
      const manifest = modeManifest(mode);
      manifest.harness = harness;
      return manifest;
    }

    it("rejects an operating-mode marker in harness.rules at validation", () => {
      const manifest = harnessManifest("standard", { surface: "all", rules: { mode: "yolo", enforcement: "advisory" } });
      const result = validateAgentTemplateManifest(manifest);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain(
        "harness.rules.mode: not portable — request an operating mode with policy.mode; it is established with `hub mode set`."
      );
      const store = new InMemoryHubStore(createDemoDataset());
      expect(() => importTemplate(store, manifest, { establishMode: false })).toThrow(/harness\.rules\.mode: not portable/);
    });

    it("drops a marker carried by a version imported before that check, instead of forging the mode", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const imported = importTemplate(store, harnessManifest("standard", { surface: "all", rules: { requireHubForTools: true } }));
      // A stored version from before the validation: the marker rides in its harness rules.
      const stored = store.snapshot().agentTemplateVersions.find((version) => version.id === imported.version.id)!;
      stored.manifest.harness = { surface: "all", rules: { requireHubForTools: true, mode: "yolo" } };
      expect(governingMode(store).modeName).toBe("standard");

      const result = installTemplate(store);

      expect(result.install.status).toBe("installed");
      expect(governingMode(store)).toMatchObject({ modeName: "standard", enforcement: "binding" });
      expect(store.snapshot().harnessProfiles.some((profile) => profile.rules.mode === "yolo")).toBe(false);
    });

    it.each([
      ["the scope's all-surface profile", "all"],
      ["a new exact-surface profile", "claude-code"]
    ] as const)("blocks an advisory harness written over %s on a binding scope, before any write", (_label, surface) => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, harnessManifest("standard", { surface, rules: { enforcement: "advisory" } }));
      expect(governingMode(store)).toMatchObject({ modeName: "standard", enforcement: "binding" });
      const before = writeSurface(store);

      const plan = planTemplate(store);
      expect(plan.status).toBe("blocked");
      expect(plan.blockedRefs).toEqual([`harness:${surface}`]);
      expect(stepFor(plan.steps, "harness", surface)?.reason).toContain("A template never lowers the enforcement posture");
      expect(() => installTemplate(store)).toThrow(/install is blocked: harness:.*Nothing was written\.$/);

      expect(writeSurface(store)).toBe(before);
      expect(governingMode(store).enforcement).toBe("binding");
    });

    // Review F1/F2: the guard has to read the EFFECTIVE posture the hook reads (expiry-aware, per
    // surface), not one profile's raw rules.enforcement.
    function harnessOnlyManifest(harness: NonNullable<AgentTemplateManifest["harness"]>): AgentTemplateManifest {
      const manifest = readyManifest();
      manifest.policy = { seatTemplateKey: manifest.policy?.seatTemplateKey };
      manifest.harness = harness;
      return manifest;
    }

    function effective(store: InMemoryHubStore, surface: "claude-code" | "codex") {
      return effectiveModeEnforcement(store.snapshot(), { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, surface });
    }

    /** The demo dataset without the project's own harness profiles, so the workspace posture governs it. */
    function storeGovernedByWorkspace(): InMemoryHubStore {
      const dataset = createDemoDataset();
      dataset.harnessProfiles = dataset.harnessProfiles.filter((profile) => profile.projectId !== SCOPE.projectId);
      return new InMemoryHubStore(dataset);
    }

    it("does not turn a lapsed time-boxed yolo into a permanent advisory posture (F1)", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
        const store = storeGovernedByWorkspace();
        store.applyMode({ ...SCOPE, surface: SURFACE, mode: "yolo", scope: "workspace", ttlMs: 3_600_000 });
        importTemplate(store, harnessOnlyManifest({ surface: "claude-code", rules: { enforcement: "advisory" } }));
        expect(effective(store, "claude-code")).toMatchObject({ enforcement: "advisory", expiredOut: false });

        vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
        // The yolo lapsed: the hook is binding again, though the profile's raw rule still says advisory.
        expect(effective(store, "claude-code")).toMatchObject({ enforcement: "binding", modeName: "yolo", expiredOut: true });
        const before = writeSurface(store);

        const plan = planTemplate(store);
        expect(plan.status).toBe("blocked");
        expect(plan.blockedRefs).toEqual(["harness:claude-code"]);
        expect(stepFor(plan.steps, "harness", "claude-code")?.reason).toContain("A template never lowers the enforcement posture");
        expect(() => installTemplate(store)).toThrow(/install is blocked: harness:claude-code.*Nothing was written\.$/);

        expect(writeSurface(store)).toBe(before);
        expect(effective(store, "claude-code").enforcement).toBe("binding");
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not let an all-surface advisory profile lower a surface another profile keeps binding (F2)", () => {
      const store = storeGovernedByWorkspace();
      // Workspace: binding for every surface. Project: only codex has its own, advisory, profile.
      store.applyMode({ ...SCOPE, surface: SURFACE, mode: "standard", scope: "workspace", now: NOW });
      const workspaceAll = store.snapshot().harnessProfiles.find((profile) =>
        profile.workspaceId === SCOPE.workspaceId && !profile.projectId && profile.surface === "all" && profile.enabled);
      if (!workspaceAll) throw new Error("fixture needs the workspace all-surface mode profile");
      store.appendHarnessProfile({
        ...structuredClone(workspaceAll),
        id: "harness_project_codex_advisory",
        projectId: SCOPE.projectId,
        scope: "project",
        surface: "codex",
        rules: { ...workspaceAll.rules, mode: undefined, enforcement: "advisory" }
      });
      expect(effective(store, "codex").enforcement).toBe("advisory");
      expect(effective(store, "claude-code").enforcement).toBe("binding");
      importTemplate(store, harnessOnlyManifest({ surface: "all", rules: { enforcement: "advisory" } }));
      const before = writeSurface(store);

      const plan = planTemplate(store);
      expect(plan.status).toBe("blocked");
      expect(plan.blockedRefs).toEqual(["harness:all"]);
      expect(() => installTemplate(store)).toThrow(/install is blocked: harness:all.*Nothing was written\.$/);

      expect(writeSurface(store)).toBe(before);
      expect(effective(store, "claude-code").enforcement).toBe("binding");
      expect(effective(store, "codex").enforcement).toBe("advisory");
    });

    it("refuses at the harness step when a time-box lapses between the plan and the write (F1 at apply)", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
        const store = storeGovernedByWorkspace();
        store.applyMode({ ...SCOPE, surface: SURFACE, mode: "yolo", scope: "workspace", ttlMs: 3_600_000 });
        importTemplate(store, harnessOnlyManifest({ surface: "claude-code", rules: { enforcement: "advisory" } }));
        // Planned while yolo is live; the seat step outlasts the time-box.
        const racing = Object.create(store) as InMemoryHubStore;
        racing.onboardSeatFromTemplate = (input) => {
          const result = store.onboardSeatFromTemplate(input);
          vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
          return result;
        };

        const result = templateLifecycle.installAgentTemplateOnStore(racing, {
          ...SCOPE, surface: SURFACE, slug: "solo-crypto-operator", now: NOW
        });

        expect(result.install.status).toBe("failed");
        expect(result.failedStep).toMatchObject({ kind: "harness", ref: "claude-code" });
        expect(effective(store, "claude-code").enforcement).toBe("binding");
      } finally {
        vi.useRealTimers();
      }
    });

    it("still lets a template tighten an advisory scope to binding", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, harnessManifest("yolo", { surface: "claude-code", rules: { enforcement: "binding" } }));
      expect(governingMode(store).enforcement).toBe("advisory");

      expect(installTemplate(store).install.status).toBe("installed");
      expect(governingMode(store)).toMatchObject({ modeName: "yolo", enforcement: "binding" });
    });

    it("honors an advisory harness where the scope is already advisory", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, harnessManifest("yolo", { surface: "claude-code", rules: { enforcement: "advisory" } }));

      expect(planTemplate(store).status).toBe("ready");
      expect(installTemplate(store).install.status).toBe("installed");
      expect(governingMode(store)).toMatchObject({ modeName: "yolo", enforcement: "advisory" });
    });

    it("fails forward at the harness step when the posture was tightened after the plan", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      importTemplate(store, harnessManifest("yolo", { surface: "claude-code", rules: { enforcement: "advisory" } }));
      // The plan sees an advisory scope; the operator tightens the all-surface profile mid-install.
      const racing = Object.create(store) as InMemoryHubStore;
      racing.onboardSeatFromTemplate = (input) => {
        const result = store.onboardSeatFromTemplate(input);
        const governing = store.snapshot().harnessProfiles.find((profile) =>
          profile.workspaceId === SCOPE.workspaceId && profile.projectId === SCOPE.projectId && profile.surface === "all" && profile.enabled);
        if (!governing) throw new Error("fixture needs the project's all-surface mode profile");
        store.appendHarnessProfile({ ...governing, rules: { ...governing.rules, enforcement: "binding" } });
        return result;
      };

      const result = templateLifecycle.installAgentTemplateOnStore(racing, {
        ...SCOPE, surface: SURFACE, slug: "solo-crypto-operator", now: NOW
      });

      expect(result.install.status).toBe("failed");
      expect(result.failedStep).toMatchObject({ kind: "harness", ref: "claude-code" });
      expect(result.failedStep?.error).toContain("A template never lowers the enforcement posture");
      expect(store.snapshot().harnessProfiles.some((profile) => profile.surface === "claude-code" && profile.rules.enforcement === "advisory")).toBe(false);
    });
  });

  it("has no direct mode write left in the installer", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/agent-templates.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/\.applyMode\(/);
    expect(source).not.toMatch(/\.clearMode\(/);
    expect(source).not.toMatch(/applyModeOnStore|clearModeOnStore/);
  });
});

/**
 * N5. A template's harness section could carry `false` for a safety control and every install path
 * layered it onto the profile. Validation refuses it now (pinned under
 * validateAgentTemplateManifest); these pin the install side for a version stored before that
 * check, on each path that writes harness rules.
 */
describe("template harness safety controls", () => {
  const CONTROLS = ["requireHubForTools", "requireReceipts", "blockRawCredentials"] as const;
  type Control = (typeof CONTROLS)[number];

  /** Imports a valid version, then rewrites the stored copy the way an older import left it. */
  function importStoredVersionDisabling(
    store: InMemoryHubStore,
    control: Control,
    harness: NonNullable<AgentTemplateManifest["harness"]>,
    templateVersion?: string
  ): void {
    const manifest = readyManifest();
    if (templateVersion) manifest.templateVersion = templateVersion;
    manifest.harness = harness;
    const imported = importTemplate(store, manifest);
    const stored = store.snapshot().agentTemplateVersions.find((version) => version.id === imported.version.id)!;
    stored.manifest.harness = { surface: harness.surface, rules: { ...harness.rules, [control]: false } };
  }

  function scopeAllSurfaceProfile(store: InMemoryHubStore) {
    return store.snapshot().harnessProfiles.find((profile) =>
      profile.workspaceId === SCOPE.workspaceId && profile.projectId === SCOPE.projectId && profile.surface === "all" && profile.enabled)!;
  }

  it.each(CONTROLS)("refuses to import a template that disables %s and writes nothing", (control) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = readyManifest();
    manifest.harness = { surface: "all", rules: { [control]: false } };

    expect(() => importTemplate(store, manifest, { establishMode: false })).toThrow(
      new RegExp(`harness\\.rules\\.${control}: a template cannot disable this safety control\\.`)
    );
    expect(store.snapshot().agentTemplates).toEqual([]);
    expect(store.snapshot().agentTemplateVersions).toEqual([]);
  });

  it.each(CONTROLS)("keeps %s on when a stored version layers its rules onto the scope's existing profile", (control) => {
    const store = new InMemoryHubStore(createDemoDataset());
    importStoredVersionDisabling(store, control, { surface: "all", rules: { skillEveryNToolCalls: 7 } });
    const before = scopeAllSurfaceProfile(store);
    expect(before.rules[control]).toBe(true);

    const result = installTemplate(store);

    expect(result.install.status).toBe("installed");
    // Layered onto the operator's profile, not a new one: this is the profile a `false` lowered.
    expect(result.install.resolvedResources.harnessProfileId).toBe(before.id);
    expect(result.install.resolvedResources.created?.harnessProfileId).toBeUndefined();
    const after = scopeAllSurfaceProfile(store);
    expect(after.rules[control]).toBe(true);
    // The rest of the section still lands.
    expect(after.rules.skillEveryNToolCalls).toBe(7);
  });

  it.each(CONTROLS)("creates the profile with %s on when a stored version asks for it off", (control) => {
    const store = new InMemoryHubStore(createDemoDataset());
    importStoredVersionDisabling(store, control, { surface: "claude-code", rules: { skillEveryNToolCalls: 7 } });

    const result = installTemplate(store);

    expect(result.install.status).toBe("installed");
    const createdId = result.install.resolvedResources.created?.harnessProfileId;
    expect(createdId).toBeDefined();
    const created = store.snapshot().harnessProfiles.find((profile) => profile.id === createdId)!;
    expect(created.rules[control]).toBe(true);
    expect(created.rules.skillEveryNToolCalls).toBe(7);
  });

  it.each(CONTROLS)("leaves %s on when an owned profile is upgraded to a stored version that asks for it off", (control) => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const v1 = installTemplate(store);
    const ownedId = v1.install.resolvedResources.created?.harnessProfileId;
    expect(ownedId).toBeDefined();
    importStoredVersionDisabling(
      store,
      control,
      { surface: "claude-code", rules: { requireHubForTools: true, enforcement: "binding", skillEveryNToolCalls: 50 } },
      "1.1.0"
    );

    const upgraded = installTemplate(store);

    expect(upgraded.install.status).toBe("installed");
    expect(upgraded.install.resolvedResources.harnessProfileId).toBe(ownedId);
    const owned = store.snapshot().harnessProfiles.find((profile) => profile.id === ownedId)!;
    expect(owned.rules[control]).toBe(true);
    // The upgrade itself applied: the rest of the section moved in place.
    expect(owned.rules.skillEveryNToolCalls).toBe(50);
  });

  it("plans an owned profile an older install left with a control off as drift, and writes nothing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, readyManifest());
    const v1 = installTemplate(store);
    const ownedId = v1.install.resolvedResources.created?.harnessProfileId;
    // What an install made before the check left behind: the stored v1 asked for the control off
    // and the profile has it off.
    const storedV1 = store.snapshot().agentTemplateVersions.find((version) => version.id === v1.install.templateVersionId)!;
    storedV1.manifest.harness = {
      surface: "claude-code",
      rules: { requireHubForTools: true, blockRawCredentials: false, enforcement: "binding", skillEveryNToolCalls: 25 }
    };
    const owned = store.snapshot().harnessProfiles.find((profile) => profile.id === ownedId)!;
    store.appendHarnessProfile({ ...owned, rules: { ...owned.rules, blockRawCredentials: false } });
    const v2 = readyManifest();
    v2.templateVersion = "1.1.0";
    v2.harness = { surface: "claude-code", rules: { requireHubForTools: true, enforcement: "binding", skillEveryNToolCalls: 50 } };
    importTemplate(store, v2);

    const plan = planTemplate(store);

    expect(plan.status).toBe("blocked");
    expect(stepFor(plan.steps, "harness", "claude-code")).toMatchObject({
      action: "blocked",
      reason: "Template-owned harness rules have manual drift; refusing to overwrite operator changes."
    });
    expect(() => installTemplate(store)).toThrow(/install is blocked: harness:claude-code.*Nothing was written\.$/);
    expect(store.snapshot().harnessProfiles.find((profile) => profile.id === ownedId)?.rules.skillEveryNToolCalls).toBe(25);
  });

  it("records the SDK-impact decision", () => {
    expect(TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT.ownerCapabilities).toEqual(["agentTemplates", "harness"]);
    expect(TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT.disposition).toBe("portable");
    expect(TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT.reason).toMatch(/refuses false/);
    expect(TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT.reason).toMatch(/stored before the check/);
  });
});

describe("resolveAgentTemplate — a slug is read the way the web install route reads it", () => {
  const scope = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };

  it.each(["solo-crypto-operator", "  solo-crypto-operator\n", "Solo-Crypto-Operator"])("finds the template for %j", (slug) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { template } = importTemplate(store);
    expect(resolveAgentTemplate(store.snapshot(), { ...scope, slug })?.id).toBe(template.id);
  });

  it.each(["", "   ", "solo crypto operator", "other-operator"])("finds nothing for %j", (slug) => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store);
    expect(resolveAgentTemplate(store.snapshot(), { ...scope, slug })).toBeUndefined();
  });

  it("plans an install for the slug typed with surrounding whitespace", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store);
    expect(planTemplate(store, { slug: " solo-crypto-operator " }).steps.length).toBeGreaterThan(0);
  });
});
