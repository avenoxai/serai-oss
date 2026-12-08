// Starter content provisioning — the single source of truth for what a freshly
// provisioned workspace boots with, so the control plane is never blank on day one.
//
// PRD: docs/prd/operator-activation-loop.md, Epic E1. The starter defaults already
// existed (createDefaultExtensionCatalog, createDefaultPolicyBundle, the Governed
// Release Review recipe manifest) but were consumed ONLY by the demo dataset
// (fixtures.ts). This module lifts those defaults into a shared builder so the demo
// dataset and the real first-run provisioning path derive from the same shape — no
// hand-written, drift-prone seed rows (PRD §4 guardrail 1).
//
// Two layers:
//   * createStarterCatalog()    — a pure, deterministic builder (data only).
//   * provisionStarterContent() — idempotently merges that catalog into a HubDataset
//                                 and mints the receipt-backed starter trust preset
//                                 via the same createToolTrustPreset → append pattern
//                                 the in-memory/jsonl store already uses.
//
// Persisting extension-catalog and policy-bundle ROWS through the Supabase store is a
// separate production-path concern (PRD §10 Q1: "confirm where new-workspace
// provisioning fires"); this module owns the source-of-truth shape and the
// dataset-level provisioning that the in-memory and jsonl substrates run on.

import { buildNativeFirstRunTools } from "./agent-enrollment.js";
import { createDefaultExtensionCatalog } from "./extensions.js";
import { createDefaultPolicyBundle, type PolicyBundle } from "./policy.js";
import { sha256 } from "./receipt.js";
import { createToolTrustPreset } from "./trust-presets.js";
import type {
  CapabilityRecipe,
  CapabilityRecipeVersion,
  ExtensionCatalogEntry,
  HubDataset,
  RecipeManifest,
  ResourceScope,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolTrustPreset,
  UUID
} from "./types.js";

/**
 * The canonical starter capability-recipe manifest (Governed Release Review).
 * Single source of truth shared by the demo dataset (createDemoDataset, fixtures.ts)
 * and first-run provisioning. A workspace-agnostic template — it carries no ids, so
 * the same manifest is safe to publish into every workspace.
 */
export function createDefaultCapabilityRecipeManifest(): RecipeManifest {
  return {
    version: "serai.recipe.v1",
    title: "Governed Release Review",
    description:
      "Load scoped context, inspect readiness, and ask the connected agent to review a release candidate.",
    purpose:
      "Produce a receipt-backed release review plan without letting the hub execute the review itself.",
    params: [
      { name: "branch", type: "string", required: true, description: "Branch or SHA to review." },
      {
        name: "reportPath",
        type: "file",
        required: false,
        description: "Optional report path supplied by the connected agent."
      }
    ],
    requiredContextSources: ["repo"],
    requiredSkills: ["serai-agent-bootstrap"],
    requiredTools: [
      { name: "hub.get_context", required: true },
      { name: "github.push_branch", required: true, riskLevel: "write" }
    ],
    requiredConnectors: [{ provider: "composio", appSlug: "github", required: true }],
    approvalPolicy: { mode: "inherit", reason: "Release recipes may cross write-risk tool gates." },
    receiptPolicy: { mode: "standard", required: true },
    outputContract: {
      summary: "string",
      findings: "array",
      receiptIds: "string[]"
    },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["codex", "cli", "mcp"],
    steps: [
      { id: "load-context", title: "Load scoped context", type: "context" },
      { id: "review", title: "Connected agent reviews release", type: "manual", dependsOn: ["load-context"] },
      { id: "approval-check", title: "Surface write-risk approval gates", type: "approval", dependsOn: ["review"] }
    ]
  };
}

export interface StarterCatalogOptions {
  /** ISO timestamp stamped on every starter record. Defaults to now. */
  now?: string;
  /** When set, starter records are project-scoped; otherwise workspace-global. */
  projectId?: UUID;
  /** Actor credited as creator of the recipe records. Defaults to the workspace id. */
  createdBy?: UUID;
  /** Optional deterministic ids (tests / fixtures); default to generated uuids. */
  ids?: {
    nativeTool?: UUID;
    recipe?: UUID;
    recipeVersion?: UUID;
  };
}

/** The data-only starter bundle: what every freshly provisioned workspace boots with. */
export interface StarterCatalog {
  extensionCatalog: ExtensionCatalogEntry[];
  policyBundle: PolicyBundle;
  toolCatalog: ToolCatalogEntry[];
  recipes: CapabilityRecipe[];
  recipeVersions: CapabilityRecipeVersion[];
}

let starterIdCounter = 0;
/**
 * Workspace-unique, deterministic-per-call id. randomUUID is unavailable in some
 * deterministic harnesses (and would defeat resumable provisioning), so derive a
 * stable id from the workspace + slug + a monotonic salt instead.
 */
function starterId(workspaceId: UUID, slug: string): UUID {
  starterIdCounter += 1;
  return `starter_${sha256({ workspaceId, slug, salt: starterIdCounter }).slice(0, 24)}`;
}

/**
 * Build the canonical starter bundle for a workspace. Pure and deterministic given
 * `now` and explicit ids. Composes the EXISTING defaults — no new content authored:
 * createDefaultExtensionCatalog, createDefaultPolicyBundle (active
 * bundle), native context/contract reads and diagnostics, and the shared Governed Release Review recipe.
 */
export function createStarterCatalog(workspaceId: UUID, options: StarterCatalogOptions = {}): StarterCatalog {
  const now = options.now ?? new Date().toISOString();
  const createdBy = options.createdBy ?? workspaceId;
  const projectId = options.projectId;
  const scope: ResourceScope = projectId ? "project" : "global";
  const scoped = projectId ? { scope, projectId } : { scope };

  const extensionCatalog = createDefaultExtensionCatalog(workspaceId, now);

  const policyBundle = createDefaultPolicyBundle();

  const toolCatalog: ToolCatalogEntry[] = [
    ...buildNativeFirstRunTools(workspaceId).map(tool => ({ ...tool, ...scoped })),
    {
      id: options.ids?.nativeTool ?? starterId(workspaceId, "tool-diagnostics"),
      workspaceId,
      ...scoped,
      provider: "native",
      providerToolSlug: "diagnostics",
      name: "hub.diagnostics",
      namespace: "hub",
      description: "Generate a support-safe diagnostics bundle.",
      riskLevel: "read",
      requiresApproval: false,
      executorBackend: "direct",
      allowedSurfaces: ["codex", "cli", "mcp", "web"],
      status: "active",
      inputSchema: {
        runId: "string?",
        actorId: "string?",
        surface: "AgentSurface?",
        sessionId: "string?",
        redactionPolicy: "DiagnosticsRedactionPolicy?",
        limit: "number?"
      },
      metadata: { sourceType: "native", starter: true }
    }
  ];

  const manifest = createDefaultCapabilityRecipeManifest();
  const recipeId = options.ids?.recipe ?? starterId(workspaceId, "recipe-release-review");
  const recipeVersionId = options.ids?.recipeVersion ?? starterId(workspaceId, "recipe-release-review-v1");
  const manifestHash = sha256(manifest);
  const recipes: CapabilityRecipe[] = [
    {
      id: recipeId,
      workspaceId,
      ...scoped,
      slug: "governed-release-review",
      title: manifest.title,
      description: manifest.description,
      purpose: manifest.purpose,
      status: "published",
      currentVersionId: recipeVersionId,
      manifest,
      createdBy,
      createdAt: now,
      updatedAt: now,
      publishedAt: now,
      metadata: { starter: true }
    }
  ];
  const recipeVersions: CapabilityRecipeVersion[] = [
    {
      id: recipeVersionId,
      workspaceId,
      ...scoped,
      recipeId,
      versionNumber: 1,
      status: "published",
      manifestHash,
      manifest,
      sourceFormat: "object",
      createdBy,
      createdAt: now,
      publishedAt: now
    }
  ];

  return { extensionCatalog, policyBundle, toolCatalog, recipes, recipeVersions };
}

export interface ProvisionStarterContentInput {
  dataset: HubDataset;
  workspaceId: UUID;
  /** The provisioning actor (the workspace owner). Credits the recipe + mints the preset receipt. */
  actorId: UUID;
  projectId?: UUID;
  now?: string;
}

export interface ProvisionStarterContentResult extends StarterCatalog {
  toolTrustPresets: ToolTrustPreset[];
  receipts: ToolCallReceipt[];
  /** True when the workspace already had starter content; nothing was added. */
  alreadyProvisioned: boolean;
}

const EMPTY_RESULT_BASE: Omit<ProvisionStarterContentResult, "policyBundle"> = {
  extensionCatalog: [],
  toolCatalog: [],
  recipes: [],
  recipeVersions: [],
  toolTrustPresets: [],
  receipts: [],
  alreadyProvisioned: true
};

/**
 * Idempotently provision starter content into a HubDataset. Safe to call on every
 * workspace creation: if the workspace already has any starter extension-catalog
 * entry, this is a no-op (alreadyProvisioned: true).
 *
 * Mints the starter trust preset (ask-before on a write-risk connector tool) through
 * the SAME createToolTrustPreset → appendReceipt → appendResourceVersion pattern the
 * in-memory/jsonl store uses, so the preset is receipt + version backed exactly as a
 * CLI/MCP-created one would be (PRD §4 guardrail 2 + 4).
 */
export function provisionStarterContent(input: ProvisionStarterContentInput): ProvisionStarterContentResult {
  const { dataset, workspaceId, actorId } = input;
  const now = input.now ?? new Date().toISOString();

  const alreadyProvisioned = dataset.extensionCatalog.some((entry) => entry.workspaceId === workspaceId);
  if (alreadyProvisioned) {
    return { ...EMPTY_RESULT_BASE, policyBundle: createDefaultPolicyBundle() };
  }

  const catalog = createStarterCatalog(workspaceId, { now, projectId: input.projectId, createdBy: actorId });

  dataset.extensionCatalog.push(...catalog.extensionCatalog);
  // Enrollment may already have provisioned the native first-run routes. Preserve
  // those rows (including operator edits) when adding the rest of the starter.
  dataset.tools.push(...catalog.toolCatalog.filter(tool => !dataset.tools.some(existing => existing.id === tool.id || (existing.workspaceId === tool.workspaceId && existing.name === tool.name))));
  dataset.recipes.push(...catalog.recipes);
  dataset.recipeVersions.push(...catalog.recipeVersions);

  // Starter trust preset — receipt + version backed, routed through the existing
  // builder so the policy/receipt discipline is inherited rather than re-implemented.
  const presetPlan = createToolTrustPreset({
    dataset,
    workspaceId,
    actorId,
    scope: "workspace",
    decision: "ask_before",
    toolPattern: "github.create_issue",
    riskLevel: "write",
    reason: "Starter rail: route write-risk connector tools through the approval gate.",
    now
  });
  const receipt = presetPlan.receipt;
  dataset.receipts.push(receipt);
  dataset.resourceVersions.push({ ...presetPlan.version, sourceReceiptIds: [receipt.id] });
  const preset: ToolTrustPreset = {
    ...presetPlan.preset,
    receiptId: receipt.id,
    policyBundleResourceVersionId: presetPlan.version.id
  };
  dataset.toolTrustPresets.push(preset);

  return {
    ...catalog,
    toolTrustPresets: [preset],
    receipts: [receipt],
    alreadyProvisioned: false
  };
}
