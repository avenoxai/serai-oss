import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import {
  ADVISORY_BYPASS_NUDGE_SDK_IMPACT,
  AGENT_STARTUP_ERGONOMICS_SDK_IMPACT,
  APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT,
  GOVERNANCE_CONTRACTS_C3_SDK_IMPACT,
  CAPABILITY_GAP_HONESTY_SDK_IMPACT,
  CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT,
  CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT,
  GOVERNANCE_ELIGIBILITY_SDK_IMPACT,
  CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT,
  CLI_IDENTITY_INSPECTION_SDK_IMPACT,
  CLOSEOUT_RELIABILITY_SDK_IMPACT,
  CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT,
  DATA_LIFECYCLE_SDK_IMPACT,
  DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT,
  FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT,
  FLEET_OWNER_LEASE_SDK_IMPACT,
  GENERATED_L2_BATTERIES_SDK_IMPACT,
  L2_SEED_DELIVERY_SDK_IMPACT,
  L2_SHIPPING_RENDER_SDK_IMPACT,
  GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT,
  GOVERNED_GIT_PUSH_SDK_IMPACT,
  HOOK_DIET_SDK_IMPACT,
  HOOK_MIRROR_RELIABILITY_SDK_IMPACT,
  HERMES_W2_SKILL_LOOP_SDK_IMPACT,
  HUB_TOKEN_SCOPE_V2_SDK_IMPACT,
  MCP_EXPOSURE_MODE_SDK_IMPACT,
  MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT,
  MEMORY_PROVIDER_CONTRACT_SDK_IMPACT,
  PROMOTION_RECORD_SDK_IMPACT,
  PERF_RELEASE_GATE_SDK_IMPACT,
  RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT,
  RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT,
  SEC_03_EXECUTOR_EGRESS_SDK_IMPACT,
  STALE_READ_RECONCILIATION_SDK_IMPACT,
  SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT,
  SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT,
  SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT,
  SKILL_VERB_SURFACE_PARITY_SDK_IMPACT,
  SDK_CAPABILITY_TEMPLATE_DISPOSITIONS,
  TEMPLATE_LIFECYCLE_ACTIONS,
  TEMPLATE_LIFECYCLE_SURFACE_MATRIX,
  TEMPLATE_LIFECYCLE_SURFACES,
  TEMPLATE_PUZZLE_PIECES,
  TOOL_DISCOVERY_SDK_IMPACT,
  WAITLIST_CAPTURE_SDK_IMPACT,
  validateAgentTemplateManifest
} from "../src/index.js";
import type {
  TemplateLifecycleAction,
  TemplateLifecycleSurface,
  TemplatePuzzlePiece
} from "../src/sdk-evolution.js";
import type { SdkCapabilityKey } from "../src/contracts/index.js";
import { TASK_DEPENDENCIES_SDK_IMPACT } from "../src/sdk-evolution.js";
import { IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT } from "../src/sdk-evolution.js";

it("classifies imported permit risk tightening under existing runtime trust presets", () => {
  expect(IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT.ownerCapabilities).toEqual(["trustPresets"]);
  expect(IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT.disposition).toBe("runtime-only");
  expect(IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT.reason).toContain("Stored rows are unchanged");
  expect(IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT.reason).toContain("not an unconditional deny");
});

it("pins declared recipe dependency validation to the existing portable recipes capability", () => {
  expect(TASK_DEPENDENCIES_SDK_IMPACT.ownerCapabilities).toEqual(["recipes"]);
  expect(TASK_DEPENDENCIES_SDK_IMPACT.recipeGraphValidation).toMatchObject({ disposition: "portable", pieces: ["recipes"] });
  expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.recipes.disposition).toBe("portable");
  expect(TEMPLATE_PUZZLE_PIECES.recipes.ownerCapabilities).toEqual(["recipes"]);
});

type SurfaceMatrix = typeof TEMPLATE_LIFECYCLE_SURFACE_MATRIX;
type SupportedAction<S extends TemplateLifecycleSurface> = {
  [A in TemplateLifecycleAction]: SurfaceMatrix[S][A] extends { readonly status: "supported" }
    ? A
    : never;
}[TemplateLifecycleAction];

interface SourceEvidence {
  readonly file: string;
  readonly needle: string;
}

const SURFACE_SOURCE_EVIDENCE = {
  core: {
    list: { file: "packages/core/src/agent-templates.ts", needle: "export function listAgentTemplates" },
    show: { file: "packages/core/src/agent-templates.ts", needle: "export function resolveAgentTemplate" },
    validate: { file: "packages/core/src/agent-templates/manifest.ts", needle: "export function validateAgentTemplateManifest" },
    import: { file: "packages/core/src/agent-templates.ts", needle: "export function importAgentTemplateOnStore" },
    export: { file: "packages/core/src/agent-templates/manifest.ts", needle: "export function exportAgentTemplateManifestProjection" },
    "plan-install": { file: "packages/core/src/agent-templates.ts", needle: "export function planAgentTemplateInstallOnStore" },
    "install-or-upgrade": { file: "packages/core/src/agent-templates.ts", needle: "export function installAgentTemplateOnStore" },
    status: { file: "packages/core/src/agent-templates.ts", needle: "export function projectAgentTemplateInstallForActor" },
    uninstall: { file: "packages/core/src/agent-templates.ts", needle: "export function uninstallAgentTemplateOnStore" }
  },
  cli: {
    list: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-list"' },
    show: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-show"' },
    validate: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-validate"' },
    import: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-import"' },
    export: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-export"' },
    "plan-install": { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-plan-install"' },
    "install-or-upgrade": { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-install"' },
    status: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-status"' },
    uninstall: { file: "apps/cli/src/handlers/templates.ts", needle: 'command === "templates-uninstall"' }
  },
  mcp: {
    list: { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_list_agent_templates"' },
    show: { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_show_agent_template"' },
    import: { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_import_agent_template"' },
    "plan-install": { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_plan_agent_template_install"' },
    "install-or-upgrade": { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_install_agent_template"' },
    status: { file: "apps/mcp-server/src/tools/templates.ts", needle: '"hub_template_status"' }
  },
  web: {
    list: { file: "apps/web/lib/dao/templates.ts", needle: "export async function listTemplatesForWeb" },
    show: { file: "apps/web/lib/dao/templates.ts", needle: "export async function getTemplateForWeb" },
    "plan-install": { file: "apps/web/lib/dao/templates.ts", needle: "const plan = store.planAgentTemplateInstall" },
    "install-or-upgrade": { file: "apps/web/lib/dao/template-install.ts", needle: "export async function installPublishedTemplateWithCredentials" },
    status: { file: "apps/web/lib/dao/templates.ts", needle: "function installStatus(" }
  }
} as const satisfies {
  [S in TemplateLifecycleSurface]: Record<SupportedAction<S>, SourceEvidence>;
};

function readRepoFile(path: string): string {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
}

describe("SDK evolution gate", () => {
  it("classifies every capability with a concrete portability boundary", () => {
    for (const [capability, decision] of Object.entries(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS)) {
      if (decision.disposition === "portable") {
        expect(decision.pieces.length, `${capability} needs a portable puzzle piece`).toBeGreaterThan(0);
        expect(decision.boundary.trim(), `${capability} needs a portability boundary`).not.toBe("");
      } else {
        expect(decision.reason.trim(), `${capability} needs a ${decision.disposition} reason`).not.toBe("");
      }
    }
  });

  it("records the W2 skill verb surface as runtime-only and keeps the portable flip scheduled", () => {
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);

    // Every piece of a verb rename is one transport's grammar, never template content.
    for (const key of [
      "canonicalVerbNames",
      "oneReleaseToolAliases",
      "nativeExecutorStringAliases",
      "bootstrapLoadVerb",
      "declaredForgeCloseoutOnTheForgeVerb",
      "reservedSlugOnEveryWriteDoor"
    ] as const) {
      const decision = SKILL_VERB_SURFACE_PARITY_SDK_IMPACT[key];
      expect(decision.disposition, `${key} must stay runtime-only`).toBe("runtime-only");
      expect(decision.reason.trim(), `${key} needs a reason`).not.toBe("");
    }

    // The nine canonical names are named in the ledger, so a tenth verb cannot land
    // without a same-change SDK decision.
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.canonicalVerbNames.reason).toContain("hub_skill_doctor");
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.oneReleaseToolAliases.reason).toMatch(/absent from tools\/list/);
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.oneReleaseToolAliases.reason).toContain("_deprecated");
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.nativeExecutorStringAliases.reason)
      .toMatch(/no tools-table migration/i);

    // The reserved-slug rung names every door it covers, so a new write door is a ledger change.
    for (const door of ["mergeSkills", "hub add-skill", "skill sync", "saveSkillBody", "add_skill graph mutation", "hub skill reconcile"]) {
      expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.reservedSlugOnEveryWriteDoor.reason).toContain(door);
    }
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.reservedSlugOnEveryWriteDoor.reason)
      .toMatch(/CLI hub add-skill.*reserved_slug.*exit 1/);
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.reservedSlugOnEveryWriteDoor.reason)
      .toMatch(/seat without write.*authority answer/);

    // The portable flip remains deferred on the absent product contract, not an obsolete train date.
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.portableSkillPackagesFlipSchedule.disposition).toBe("deferred");
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.portableSkillPackagesFlipSchedule.reason).not.toMatch(/W1 landing/);
    expect(SKILL_VERB_SURFACE_PARITY_SDK_IMPACT.portableSkillPackagesFlipSchedule.reason)
      .toMatch(/reconciler ownership/i);
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills.disposition).toBe("deferred");
    // The template disposition no longer promises the flip "at W1 landing". It stays deferred
    // for the product contract that is still absent, independently of database rollout state.
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills.reason).not.toMatch(/W1 landing/);
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills.reason).toMatch(/reconciler/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.portableSkillPackages.disposition).toBe("deferred");
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.portableSkillPackages.reason).not.toMatch(/W1 landing/);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.portableSkillPackages.reason).toMatch(/reconciler ownership/i);
  });

  it("names the exact remaining gap in every skill-side deferred template disposition", () => {
    const skills = SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills;
    const packages = HERMES_W2_SKILL_LOOP_SDK_IMPACT.portableSkillPackages;
    const supportFiles = HERMES_W2_SKILL_LOOP_SDK_IMPACT.supportFilePackages;
    const hermesDiscovery = HERMES_W2_SKILL_LOOP_SDK_IMPACT.projectScopedHermesDiscovery;

    for (const entry of [skills, packages, supportFiles, hermesDiscovery]) {
      expect(entry.disposition).toBe("deferred");
    }

    // Keep the substrate traceable without copying its mutable deployment state into this ledger.
    for (const version of ["20260912000100", "20260912000200", "20260912000300", "20260912000400"]) {
      expect(skills.reason, `skills reason names ${version}`).toContain(version);
    }
    expect(skills.reason).toMatch(/DB_PLAN\.md alone owns their live apply state/i);
    expect(skills.reason).toMatch(/support-file/i);

    expect(packages.reason).toContain("20260912000100");
    expect(packages.reason).toContain("20260912000300");
    expect(packages.reason).toMatch(/remaining gap is a manifest contract/i);
    // 20260912000100 keeps the legacy one-row-per-slug index, so install identity is not finished
    // in the database either: neither reason may read as if only product work were left.
    for (const reason of [skills.reason, packages.reason]) {
      expect(reason).toContain("skill_sync_state_surface_root_slug_idx");
      expect(reason).toMatch(/follow-up migration/i);
      expect(reason).not.toMatch(/not database rollout|gap is product behavior/i);
    }
    expect(readRepoFile("supabase/migrations/20260912000100_skill_sync_state_per_install.sql"))
      .toMatch(/follow-up that drops `skill_sync_state_surface_root_slug_idx`/);
    // The claim is only true while no later migration drops that index; when one does, this goes
    // red and both reasons must be rewritten.
    const migrationsDir = new URL("../../../supabase/migrations/", import.meta.url);
    const droppers = readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql"))
      .filter((file) => /drop index[^;]*skill_sync_state_surface_root_slug_idx/i.test(readRepoFile(`supabase/migrations/${file}`)));
    expect(droppers).toEqual([]);

    expect(supportFiles.reason).toContain("20260912000300");
    expect(supportFiles.reason).toMatch(/no support-file writer/i);

    // N13: the old "fetch-only" claim was stale — Hermes 0.21.0 does scan the repo tree. The
    // reason may still quote the retired claim, but it must not assert it as current.
    expect(hermesDiscovery.reason).not.toMatch(/remain fetch-only/);
    expect(hermesDiscovery.reason).toMatch(/stale/);
    expect(hermesDiscovery.reason).toMatch(/trusted_project_dirs/);
    expect(hermesDiscovery.reason).toMatch(/session-scoped|SESSION-scoped/);
  });

  it("does not label declared applied migrations as pending", () => {
    const declaration = JSON.parse(readRepoFile("scripts/migration-evidence.json")) as {
      schemaVersion: number;
      kind: string;
      authored: { migrations: Array<{ version: string }> };
      pending: Array<{ version: string }>;
    };
    expect(declaration.schemaVersion).toBe(1);
    expect(declaration.kind).toBe("serai-migration-declaration");
    const pending = new Set(declaration.pending.map((row) => row.version));
    const applied = new Set(declaration.authored.migrations
      .filter((row) => !pending.has(row.version)).map((row) => row.version));
    expect(applied.size).toBeGreaterThan(0);

    const decisions = [
      SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills,
      HERMES_W2_SKILL_LOOP_SDK_IMPACT.portableSkillPackages,
      HERMES_W2_SKILL_LOOP_SDK_IMPACT.supportFilePackages
    ];
    const staleClaims = decisions.flatMap(({ reason }) =>
      [...reason.matchAll(/\b(\d{14})\b[^.]{0,160}\b(unapplied|operator-pending|applied none)\b/gi)]
        .filter((match) => applied.has(match[1]!))
        .map((match) => match[0])
    );
    expect(staleClaims).toEqual([]);
  });

  it("records the cloud3 governance-contract decisions with their boundaries", () => {
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.ownerCapabilities).toEqual(["kernel", "modes", "skills"]);
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.lapsedPendingApprovalGrant.disposition).toBe("runtime-only");
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.lapsedPendingApprovalGrant.reason).toMatch(/rejection stays available/);
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.mcpSkillDoctorSessionCloseout.disposition).toBe("runtime-only");
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.mcpSkillDoctorSessionCloseout.reason).toMatch(/no rating or outcome row is inferred/);
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.webOperatingModeGoverned.disposition).toBe("runtime-only");
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.webOperatingModeGoverned.reason).toMatch(/hub\.set_mode \/ hub\.clear_mode/);
    // The template mode stays portable; only what the installer does with it changed.
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.templateModePrecondition.disposition).toBe("portable");
    expect(GOVERNANCE_CONTRACTS_C3_SDK_IMPACT.templateModePrecondition.reason).toMatch(/no longer applies a mode/);
    expect(TEMPLATE_PUZZLE_PIECES.policy.boundary).toMatch(/precondition, never a write/);
    expect(TEMPLATE_PUZZLE_PIECES.policy.boundary).toMatch(/hub\.set_mode/);
  });

  it("keeps the B134/A139 approval-decision session binding runtime-only", () => {
    expect(APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    expect(APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT.deciderScopedSessionBinding.disposition).toBe("runtime-only");
    expect(APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT.deciderScopedSessionBinding.reason)
      .toMatch(/authorization gate.*unchanged/i);
    expect(APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT.runEventAnnotationNonFatal.disposition).toBe("runtime-only");
    expect(APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT.runEventAnnotationNonFatal.reason)
      .toMatch(/audit history/i);
  });

  it("keeps mirror projection rollout guards runtime-only", () => {
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.mirrorProjectionRolloutGuard.disposition).toBe("runtime-only");
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.mirrorProjectionRolloutGuard.reason).toMatch(/execution-host state, not portable template content/);
  });

  it("keeps the daemon's queued-work scope retention and drain budget runtime-only", () => {
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.queuedWorkScopeRetention.disposition).toBe("runtime-only");
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.queuedWorkScopeRetention.reason)
      .toMatch(/execution-host state, not portable template content/);
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.boundedDaemonHydration.disposition).toBe("runtime-only");
  });

  it("keeps the daemon's degraded-facet carry-forward runtime-only", () => {
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.degradedFacetCarryForward.disposition).toBe("runtime-only");
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.degradedFacetCarryForward.reason)
      .toMatch(/execution-host state, not template content/i);
  });

  it("keeps the preloaded mirror-snapshot hand-off runtime-only", () => {
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "skills"]);
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.preloadedMirrorSnapshotHandoff.disposition).toBe("runtime-only");
    expect(HOOK_MIRROR_RELIABILITY_SDK_IMPACT.preloadedMirrorSnapshotHandoff.reason)
      .toMatch(/execution-host state, not template content/i);
  });

  it("keeps the SEC-02 token scope contract and authority runtime-only", () => {
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.versionedClaims.disposition).toBe("runtime-only");
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.workspaceGlobalCapability.disposition).toBe("runtime-only");
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.legacyCompatibility.reason).toMatch(/rollout telemetry/i);
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.explicitDemoRuntimeAuthOverride.disposition).toBe("runtime-only");
    expect(HUB_TOKEN_SCOPE_V2_SDK_IMPACT.explicitDemoRuntimeAuthOverride.reason).toMatch(/no durable enrollment scope/i);
  });

  it("records the two A138 SECURITY DEFINER successors without claiming an SDK release", () => {
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.ownerCapabilities).toEqual([
      "sharing",
      "datasets"
    ]);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.successors.map((entry) => entry.sourceCommit)).toEqual([
      "2611422af90f4801c754d745abf37f3f440b3336",
      "db5f7b39fcf3302e2a25bcfa5c8673279b341b49"
    ]);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.successors.map((entry) => entry.migrationVersion)).toEqual([
      "20260807174247",
      "20260807174248"
    ]);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.successors.every(
      (entry) => entry.disposition === "runtime-only" && entry.reason.trim().length > 0
    )).toBe(true);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.successors[0]?.rpcNames).toEqual([
      "can_read_resource",
      "can_read_resource_as_viewer",
      "can_mutate_resource"
    ]);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.successors[1]?.rpcNames).toEqual([
      "dataset_query"
    ]);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.sdkRelease.created).toBe(false);
    expect(SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT.sdkRelease.reason).toMatch(
      /no SDK release or template version/i
    );
  });

  it("classifies the retrieval-authority split, its alias, and the evidence marker as runtime-only", (context) => {
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.ownerCapabilities).toEqual(["contextAssembler", "retrieval"]);
    const decisions = Object.entries(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(8);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.deprecatedAliasCompatibility.reason)
      .toMatch(/implies BOTH successors/);
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.authorityGateResolverExport.reason)
      .toMatch(/one gate semantic/i);
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.retrievalItemAsOf.reason)
      .toMatch(/no durable resource kind/i);
    // The demotion pass is a ranking EDIT: a no-op on zero-authority data, and never a re-rank of
    // the rows it left alone. Both halves are runtime ranking behaviour behind a tuning knob.
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.demotionIsARankingEdit.reason)
      .toMatch(/returns the ranking it was handed/i);
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.demotionIsARankingEdit.reason)
      .toMatch(/DEFAULT_TUNING ranking is byte-identical/i);
    // The inferred multiplier is gone because INV1 makes it unreachable, not because it was noisy.
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.inferredProvenanceNeverRanked.reason)
      .toMatch(/INV1 withholds inferred facts/i);
    // The actor precondition sits at the call sites, and the ledger must say which one refuses and
    // which one keeps serving — a blanket guard inside the shared builder broke the mem0 arm's
    // documented "provider absence is a STATE" contract.
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.searchableRecordsActorPrecondition.reason)
      .toMatch(/lives at the call sites, not inside buildSearchableRecords/i);
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.searchableRecordsActorPrecondition.reason)
      .toMatch(/buildRetrievalEmbeddingBackfillCandidates raises/i);
    // The frame contract is deliberately unchanged: asOf is rendered into content and stripped.
    expect(RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT.retrievalItemAsOf.reason)
      .toMatch(/stripped from frame\.retrieval\.items/i);

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT");
    expect(architecture).toContain("retrieval.authorityDemotionEnabled");
    expect(architecture).toContain("retrieval.authorityAnnotationEnabled");
  });

  it("classifies startup and MCP discovery ergonomics as runtime-only projections", (context) => {
    expect(AGENT_STARTUP_ERGONOMICS_SDK_IMPACT.ownerCapabilities).toEqual([
      "session",
      "harness",
      "contextAssembler",
      "skills",
      "extensions",
      "diagnosticsReadModel"
    ]);
    const decisions = Object.entries(AGENT_STARTUP_ERGONOMICS_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(7);
    expect(AGENT_STARTUP_ERGONOMICS_SDK_IMPACT.explicitNativeRestoreIdentity.disposition).toBe("runtime-only");
    expect(AGENT_STARTUP_ERGONOMICS_SDK_IMPACT.explicitNativeRestoreIdentity.reason).toContain("explicit task identity");
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("AGENT_STARTUP_ERGONOMICS_SDK_IMPACT");
    expect(architecture).toContain("bootstrap=complete");
    expect(architecture).toContain("diagnosticRef");
    expect(architecture).toContain("providerSchemaValidation");
  });

  it("keeps the AX-10 support-safe MCP error reason scoped to runtime transport", () => {
    const decision = AGENT_STARTUP_ERGONOMICS_SDK_IMPACT.supportSafeMcpErrors;
    expect(decision.disposition).toBe("runtime-only");
    expect(decision.reason).toMatch(/typed MCP failure envelopes/i);
    expect(decision.reason).toMatch(/redacted server logs/i);
    expect(decision.reason).toMatch(/not portable template content/i);
  });

  it("classifies AX-9 MCP catalog exposure as runtime-only transport posture", () => {
    expect(MCP_EXPOSURE_MODE_SDK_IMPACT.ownerCapabilities).toEqual(["extensions"]);
    const decisions = Object.entries(MCP_EXPOSURE_MODE_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(MCP_EXPOSURE_MODE_SDK_IMPACT.stdioCatalogProjection.reason).toContain("stdio tools/list");
    expect(MCP_EXPOSURE_MODE_SDK_IMPACT.lazyLoaderCompatibility.reason).toContain("idempotent");
  });

  it("classifies tool discovery as runtime-only extension inventory projection", () => {
    expect(TOOL_DISCOVERY_SDK_IMPACT.ownerCapabilities).toEqual(["extensions"]);
    expect(TOOL_DISCOVERY_SDK_IMPACT.processLocalHubManifest.disposition).toBe("runtime-only");
    expect(TOOL_DISCOVERY_SDK_IMPACT.processLocalHubManifest.reason.trim()).not.toBe("");
    expect(TOOL_DISCOVERY_SDK_IMPACT.scopedCatalogSchemaProjection.disposition).toBe("runtime-only");
    expect(TOOL_DISCOVERY_SDK_IMPACT.scopedCatalogSchemaProjection.reason.trim()).not.toBe("");

    const decisions = Object.entries(TOOL_DISCOVERY_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(4);
    expect(TOOL_DISCOVERY_SDK_IMPACT.currentCallableContract.disposition).toBe("runtime-only");
    expect(TOOL_DISCOVERY_SDK_IMPACT.currentCallableContract.reason).toContain("not permission grants");
    expect(TOOL_DISCOVERY_SDK_IMPACT.exactTargetActivation.disposition).toBe("runtime-only");
    expect(TOOL_DISCOVERY_SDK_IMPACT.exactTargetActivation.reason).toContain("explicitly named static target");
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
  });

  it("classifies AX-8 context-injection telemetry as runtime-only measurement", () => {
    expect(CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT.ownerCapabilities).toEqual([
      "harness",
      "contextAssembler"
    ]);
    const decisions = Object.entries(CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT.perFireInjectionRecord.reason)
      .toMatch(/no resource kind, store contract, manifest field, or installer-owned lifecycle action/i);
    expect(CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT.contextStatsProjection.reason)
      .toMatch(/coverage verdict/i);
  });

  it("classifies capsule presentation as runtime-only bench telemetry", () => {
    expect(CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT.ownerCapabilities).toEqual(["benchTrace"]);
    expect(CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT.capsulePresentationFidelity.disposition).toBe("runtime-only");
    expect(CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT.implicitPurposeBudget.disposition).toBe("runtime-only");
    expect(CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT.implicitPurposeBudget.reason).toMatch(/default-off.*explicit includes/i);
    expect(CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT.capsulePresentationFidelity.reason).toMatch(/no capability, resource kind, manifest piece/i);
  });

  it("classifies L2 seed delivery and its cell attribution as runtime-only bench telemetry", () => {
    expect(L2_SEED_DELIVERY_SDK_IMPACT.ownerCapabilities).toContain("benchTrace");
    expect(L2_SEED_DELIVERY_SDK_IMPACT.cellDeliveryAttribution.disposition).toBe("runtime-only");
    expect(L2_SEED_DELIVERY_SDK_IMPACT.seedDeliveryLane.disposition).toBe("runtime-only");
    expect(L2_SEED_DELIVERY_SDK_IMPACT.seedDeliveryLane.reason).toMatch(/no .*(capability|resource kind|manifest piece)/i);
  });

  it("classifies the HUBREV-P1 shipping render, harness preview and lift certification as runtime-only", () => {
    expect(L2_SHIPPING_RENDER_SDK_IMPACT.ownerCapabilities).toEqual(["benchTrace", "harness"]);
    const decisions = Object.entries(L2_SHIPPING_RENDER_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(3);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(L2_SHIPPING_RENDER_SDK_IMPACT.sessionStartHarnessPreview.reason).toMatch(/installed hooks never pass the flag/);
    expect(L2_SHIPPING_RENDER_SDK_IMPACT.promptDeliveryAndLiftCertification.reason).toMatch(/authorizes no promotion/);
  });

  it("classifies AX-14 generated L2 batteries as benchTrace-only evaluation artifacts", () => {
    expect(GENERATED_L2_BATTERIES_SDK_IMPACT.ownerCapabilities).toEqual(["benchTrace"]);
    const decisions = Object.entries(GENERATED_L2_BATTERIES_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(GENERATED_L2_BATTERIES_SDK_IMPACT.generatedBatteryArtifacts.reason)
      .toMatch(/no resource kind, store contract, portable manifest field, or installer-owned lifecycle action/i);
    expect(GENERATED_L2_BATTERIES_SDK_IMPACT.batteryMeasurementRecords.reason)
      .toMatch(/benchTrace evaluation telemetry/i);
    expect(GENERATED_L2_BATTERIES_SDK_IMPACT.batteryMeasurementRecords.reason)
      .toMatch(/not portable desired configuration/i);
  });

  it("classifies AX-13 governance-eligibility metrics as runtime-only diagnostics", () => {
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.ownerCapabilities).toEqual([
      "diagnosticsReadModel",
      "benchTrace"
    ]);
    const decisions = Object.entries(GOVERNANCE_ELIGIBILITY_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.eligibilityClassifier.reason)
      .toMatch(/no resource kind, store contract, or lifecycle action/i);
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.eligibilityClassifier.reason)
      .toMatch(/governance-eligibility\.v3/i);
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.eligibilityClassifier.reason)
      .toMatch(/Denominators across versions are not comparable/i);
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.systemEvalDiagnosticAxes.reason)
      .toMatch(/absent from SYSTEM_EVAL_SPEC/i);
    expect(GOVERNANCE_ELIGIBILITY_SDK_IMPACT.systemEvalDiagnosticAxes.reason)
      .toMatch(/measure-all --governance/i);
  });

  it("classifies the AX-14 promotion record and CLI projection as runtime-only diagnostics", () => {
    expect(PROMOTION_RECORD_SDK_IMPACT.ownerCapabilities).toEqual([
      "benchTrace",
      "diagnosticsReadModel"
    ]);
    const decisions = Object.entries(PROMOTION_RECORD_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(PROMOTION_RECORD_SDK_IMPACT.machineReadableRecord.reason)
      .toMatch(/no resource kind, store contract, manifest piece, or installer lifecycle action/i);
    expect(PROMOTION_RECORD_SDK_IMPACT.cliEmission.reason)
      .toMatch(/read-side projection/i);
  });

  it("classifies every HUBREV-P4 hook-diet change as runtime-only host behavior", () => {
    expect(HOOK_DIET_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "hostHooks"]);
    const decisions = Object.entries(HOOK_DIET_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([key, decision]) => [key, decision as { disposition: string; reason: string }] as const);
    expect(decisions.map(([key]) => key).sort()).toEqual([
      "doctorHookLatency",
      "hostHookTimeouts",
      "inProcessHookDeadline",
      "pretoolCoachCiteRemoved",
      "sessionStartHousekeepingToDoctor",
      "sessionStartSingleMirrorParse"
    ]);
    for (const [, decision] of decisions) expect(decision.disposition).toBe("runtime-only");
    expect(HOOK_DIET_SDK_IMPACT.hostHookTimeouts.reason).toMatch(/Codex entries carry none/);
    expect(HOOK_DIET_SDK_IMPACT.inProcessHookDeadline.reason).toMatch(/internal-error decision for PreToolUse/);
  });

  it("classifies the B-985a3e31 input contracts and closeout verdict key as runtime-only", () => {
    expect(CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT.ownerCapabilities)
      .toEqual(["extensions", "memory", "skills", "hostHooks"]);
    const decisions = Object.entries(CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([key, decision]) => [key, decision as { disposition: string; reason: string }] as const);
    expect(decisions.map(([key]) => key).sort()).toEqual([
      "directSchemaRejectionEnvelope",
      "forgeVerdictReceiptIdempotency",
      "memoryOffloadProvenanceRequired",
      "turnScopedCloseoutCheckpoint"
    ]);
    for (const [, decision] of decisions) {
      expect(decision.disposition).toBe("runtime-only");
      expect(decision.reason.trim().length).toBeGreaterThan(0);
    }
    expect(CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT.forgeVerdictReceiptIdempotency.reason)
      .toMatch(/never becomes template content/);
    expect(CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT.directSchemaRejectionEnvelope.reason)
      .toMatch(/never caller string content/);
  });

  it("classifies the narrow CLI identity projection as runtime-only", () => {
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.whoamiCliSurface.disposition).toBe("runtime-only");
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.whoamiCliSurface.reason).toMatch(
      /currently resolved actor, agent, workspace, project, seat role, and surface/i
    );
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.whoamiCliSurface.reason).toMatch(
      /not portable template content/i
    );
  });

  it("classifies CLI identity and local doctor selection as runtime-only", (context) => {
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    const decisions = Object.entries(CLI_IDENTITY_INSPECTION_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.whoamiCliSurface.disposition).toBe("runtime-only");
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.whoamiCliSurface.reason).toMatch(/no store contract or resource kind/i);
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.doctorSurfaceSelection.reason).toContain("--surfaces all");
    expect(CLI_IDENTITY_INSPECTION_SDK_IMPACT.doctorSurfaceSelection.reason).toMatch(/non-onboard runtime/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("CLI_IDENTITY_INSPECTION_SDK_IMPACT");
    expect(architecture).toContain("--surfaces all");
    expect(architecture).toContain("non-onboard runtime");
  });

  it("keeps portable capability and manifest-piece ownership bidirectional", () => {
    for (const [piece, contract] of Object.entries(TEMPLATE_PUZZLE_PIECES) as Array<
      [TemplatePuzzlePiece, (typeof TEMPLATE_PUZZLE_PIECES)[TemplatePuzzlePiece]]
    >) {
      expect(contract.boundary.trim(), `${piece} needs a portability boundary`).not.toBe("");
      expect(contract.ownerCapabilities.length, `${piece} needs an owning capability`).toBeGreaterThan(0);
      for (const capability of contract.ownerCapabilities) {
        const decision = SDK_CAPABILITY_TEMPLATE_DISPOSITIONS[capability];
        expect(decision.disposition, `${capability} must be portable to own ${piece}`).toBe("portable");
        if (decision.disposition === "portable") expect(decision.pieces).toContain(piece);
      }
    }

    for (const [capability, decision] of Object.entries(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS) as Array<
      [SdkCapabilityKey, (typeof SDK_CAPABILITY_TEMPLATE_DISPOSITIONS)[SdkCapabilityKey]]
    >) {
      if (decision.disposition !== "portable") continue;
      for (const piece of decision.pieces) {
        expect(TEMPLATE_PUZZLE_PIECES[piece].ownerCapabilities).toContain(capability);
      }
    }
  });

  it("requires every lifecycle gap to carry an explicit deferral reason", () => {
    for (const surface of TEMPLATE_LIFECYCLE_SURFACES) {
      for (const action of TEMPLATE_LIFECYCLE_ACTIONS) {
        const support = TEMPLATE_LIFECYCLE_SURFACE_MATRIX[surface][action];
        if (support.status === "deferred") {
          expect(support.reason.trim(), `${surface}.${action} needs a deferral reason`).not.toBe("");
        }
      }
    }
  });

  it("backs every supported lifecycle cell with a live source seam", () => {
    for (const surface of TEMPLATE_LIFECYCLE_SURFACES) {
      for (const action of TEMPLATE_LIFECYCLE_ACTIONS) {
        if (TEMPLATE_LIFECYCLE_SURFACE_MATRIX[surface][action].status !== "supported") continue;
        const evidence = (SURFACE_SOURCE_EVIDENCE[surface] as Partial<Record<TemplateLifecycleAction, SourceEvidence>>)[action];
        expect(evidence, `${surface}.${action} needs source evidence`).toBeDefined();
        if (!evidence) continue;
        expect(readRepoFile(evidence.file), `${surface}.${action} missing ${evidence.needle}`).toContain(evidence.needle);
      }
    }
  });

  it("documents the same-change SDK and template gate in the canonical architecture", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("SDK evolution gate");
    expect(architecture).toContain("packages/core/src/contracts/sdk-capabilities.ts");
    expect(architecture).toContain("packages/core/src/sdk-evolution.ts");
    expect(architecture).toContain("portable");
    expect(architecture).toContain("deferred");
    expect(architecture).toContain("runtime-only");
    expect(architecture).toContain("same change");
  });

  it("classifies every Hermes W2 skill-loop surface without inventing a template piece", (context) => {
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);
    const decisions = Object.entries(HERMES_W2_SKILL_LOOP_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: "deferred" | "runtime-only"; reason: string });
    expect(decisions).toHaveLength(9);
    expect(decisions.every((decision) => ["deferred", "runtime-only"].includes(decision.disposition))).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.disposition).toBe("runtime-only");
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/non-executing bounded/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/metafile-derived CLI bundle attestation/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/exact build inputs/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/reviewed normalized-AST fingerprint/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/bounded static local-import closure/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.hostCompatibilityProbe.reason).toMatch(/external top-level discoverability/i);
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.globalExternalMaterialization.disposition).toBe("runtime-only");
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.operatorPendingRecovery.disposition).toBe("runtime-only");
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.supportFilePackages.disposition).toBe("deferred");
    expect(HERMES_W2_SKILL_LOOP_SDK_IMPACT.projectScopedHermesDiscovery.disposition).toBe("deferred");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.skills.disposition).toBe("deferred");

    requireExportedPath(context, "docs/ARCHITECTURE.md", "docs/SYSTEM_MAP.md", "docs/system-map.html");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    const systemMap = readRepoFile("docs/SYSTEM_MAP.md");
    const systemMapHtml = readRepoFile("docs/system-map.html");
    expect(architecture).toContain("HERMES_W2_SKILL_LOOP_SDK_IMPACT");
    expect(architecture).toMatch(/never\s+imports or executes host code/);
    expect(architecture).toContain("666ba0ccfde769dffbf32a2cd0980e8d29d640f0");
    expect(architecture).toMatch(/does not prove checkout identity or\s+signature/);
    expect(architecture).toContain("Project-scoped skills");
    expect(systemMap).toContain("K. Hermes native skill governance");
    expect(systemMapHtml).toContain('id:"K", name:"Hermes native skills"');
  });

  it("classifies both public skills CLI contract changes as runtime-only", () => {
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);
    const decisions = Object.entries(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.skillValidateInputContract.reason).toContain("--slug");
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.skillValidateInputContract.reason).toContain("--repoRoot");
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.crossSurfaceDivergenceReadModel.reason).toContain("crossSurfaceForks");
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.crossSurfaceDivergenceReadModel.reason).not.toContain("divergedPaths");
    expect(SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT.crossSurfaceDivergenceReadModel.reason).toContain("machine-local");
  });

  it("classifies capability-gap honesty and the widened shell surface as runtime-only", (context) => {
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "hostHooks"]);
    const decisions = Object.entries(CAPABILITY_GAP_HONESTY_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(7);
    // Nothing here may drift into template content: these are host observations.
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);

    // The persisted shapes must carry their forward/backward compatibility story.
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.capabilityGapGateValues.reason).toMatch(/unknown values are dropped on read/i);
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.capabilityGapScopeReason.reason).toMatch(/Absent on rows written before it existed/i);
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.hostCommandRuntimeState.reason).toMatch(/default-dark process gate/i);
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.shellEquivalentToolKeys.reason).toMatch(/write_stdin, local_shell, container\.exec, and node_repl/);
    expect(CAPABILITY_GAP_HONESTY_SDK_IMPACT.repoBoundReadOnlyTrust.reason).toMatch(/pinned content hash/i);

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("CAPABILITY_GAP_HONESTY_SDK_IMPACT");
    expect(architecture).toContain("host-command.profile.absent");
    expect(architecture).toContain("host-command.profile.scope");
    expect(architecture).toContain("hostCommandRuntime");
    expect(architecture).toContain("readHarnessCapabilityGap");
  });

  it("classifies data lifecycle as runtime-only without inventing a template piece", (context) => {
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.dataLifecycle.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.ownerCapabilities).toEqual(["dataLifecycle"]);
    expect(DATA_LIFECYCLE_SDK_IMPACT.policyRegistry.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.planAndApplyHistory.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.systemMaintenanceIntentSurface.reason).toContain("MCP systemMaintenance");
    expect(DATA_LIFECYCLE_SDK_IMPACT.systemMaintenanceIntentSurface.reason).toContain("Server-hosted");
    expect(DATA_LIFECYCLE_SDK_IMPACT.systemMaintenanceIntentSurface.reason).not.toContain("CLI --global");
    expect(DATA_LIFECYCLE_SDK_IMPACT.coldTierEvidence.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.hostLifecycleState.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.tenantPolicyTemplates.disposition).toBe("deferred");
    // A non-destructive integrity repair is still a lifecycle action, so it owes an SDK-impact
    // decision. It repairs one installation's own damaged rows and mints audit evidence, which
    // is exactly the kind of thing that must never become portable template content.
    expect(DATA_LIFECYCLE_SDK_IMPACT.integrityRepairLedger.disposition).toBe("runtime-only");
    expect(DATA_LIFECYCLE_SDK_IMPACT.integrityRepairLedger.reason).toContain("workflow_tasks");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("DATA_LIFECYCLE_SDK_IMPACT");
    expect(architecture).toContain("dataLifecycle");
    expect(architecture).toContain("caller-controlled CLI environment");
    expect(architecture).toContain("server-hosted MCP");
  });

  it("classifies compact document-search response additions as runtime-only read projections", () => {
    expect(DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT.ownerCapabilities).toEqual(["documents"]);
    const decisions = Object.entries(DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, value]) => value as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT.perHitStalenessSignals.reason)
      .toContain("ageDays, isStale, and needsReindex");
    expect(DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT.matchQualityEnvelope.reason)
      .toContain("matchQuality.anyLiteralMatch and matchQuality.anyTokenMatch");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.documents.disposition).toBe("portable");
  });

  it("classifies the SP-04 memory-provider contract as runtime-only provider-boundary behaviour", (context) => {
    expect(MEMORY_PROVIDER_CONTRACT_SDK_IMPACT.ownerCapabilities).toEqual(["memory"]);
    const decisions = Object.entries(MEMORY_PROVIDER_CONTRACT_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, value]) => value as { disposition: string; reason: string });
    expect(decisions).toHaveLength(4);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(MEMORY_PROVIDER_CONTRACT_SDK_IMPACT.governedSearchFilters.reason).toContain("cannot widen the tenant");
    expect(MEMORY_PROVIDER_CONTRACT_SDK_IMPACT.credentialAvailability.reason).toContain("never exports a credential");
    expect(MEMORY_PROVIDER_CONTRACT_SDK_IMPACT.offloadAcknowledgementContract.reason).toContain("governed reconciliation");
    requireExportedPath(context, "docs/ARCHITECTURE.md", "docs/architecture/memory-provider-contract-v1.md");
    // The decision must be discoverable from the canonical architecture map and the contract doc.
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("MEMORY_PROVIDER_CONTRACT_SDK_IMPACT");
    expect(readRepoFile("docs/architecture/memory-provider-contract-v1.md")).toContain("MEMORY_PROVIDER_CONTRACT_SDK_IMPACT");
  });

  it("classifies governed native git push as runtime-only source publication", (context) => {
    expect(GOVERNED_GIT_PUSH_SDK_IMPACT.ownerCapabilities).toEqual(["extensions", "kernel"]);
    expect(GOVERNED_GIT_PUSH_SDK_IMPACT.nativeSourcePublication.disposition).toBe("runtime-only");
    expect(GOVERNED_GIT_PUSH_SDK_IMPACT.nativeSourcePublication.reason).toContain("no manifest piece");
    expect(GOVERNED_GIT_PUSH_SDK_IMPACT.inputBoundApproval.disposition).toBe("runtime-only");
    expect(GOVERNED_GIT_PUSH_SDK_IMPACT.inputBoundApproval.reason).toContain("resolved push URL");
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("GOVERNED_GIT_PUSH_SDK_IMPACT");
  });

  it("classifies the stale-read reconciliation pair as runtime-only read scoping", () => {
    expect(STALE_READ_RECONCILIATION_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    const decisions = Object.entries(STALE_READ_RECONCILIATION_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, value]) => value as { disposition: string; reason: string });
    expect(decisions).toHaveLength(3);
    for (const decision of decisions) {
      expect(decision.disposition).toBe("runtime-only");
      expect(decision.reason.length).toBeGreaterThan(40);
    }
    // The one store-contract addition must be named, and named as a READ scope — not as a
    // durable capability that would owe manifest/installer work.
    expect(STALE_READ_RECONCILIATION_SDK_IMPACT.scopedReceiptPointRead.reason)
      .toContain("ensureScopedReceiptLoadedById");
    expect(STALE_READ_RECONCILIATION_SDK_IMPACT.scopedReceiptPointRead.reason).toMatch(/cross-tenant/i);
    // The runtime-only marker added to the exported delegation read-store shape must be named so
    // its SDK impact is classified rather than silently drifted.
    expect(STALE_READ_RECONCILIATION_SDK_IMPACT.delegationReadArbitration.reason)
      .toContain("delegationPointReadsAuthoritative");
    expect(STALE_READ_RECONCILIATION_SDK_IMPACT.worklogReconciliationVerdict.reason)
      .toMatch(/never as evidence/i);
  });

  it("classifies waitlist capture as runtime-only launch state with Postgres authority", (context) => {
    expect(WAITLIST_CAPTURE_SDK_IMPACT.ownerCapabilities).toEqual(["dataLifecycle"]);
    expect(WAITLIST_CAPTURE_SDK_IMPACT.durableSignupList.disposition).toBe("runtime-only");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.durableSignupList.reason).toContain("waitlist_signups");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.publicCaptureApi.disposition).toBe("runtime-only");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.publicCaptureApi.reason).toContain("POST /api/waitlist");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.resendMirrorState.reason).toContain("Resend");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.resendMirrorState.reason).toContain("Postgres");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.repositoryContract.disposition).toBe("deferred");
    expect(WAITLIST_CAPTURE_SDK_IMPACT.templatePortability.disposition).toBe("runtime-only");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("WAITLIST_CAPTURE_SDK_IMPACT");
    expect(architecture).toMatch(/Postgres.+system of record/i);
  });

  it("classifies the fleet conductor runtime ceiling without inventing a template piece", (context) => {
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.ownerCapabilities).toEqual([
      "delegation",
      "workflowTasks"
    ]);
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.permissionSkippedEnvironmentManifest.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.permissionSkippedEnvironmentManifest.reason).toContain("named credential denial");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.dangerousLaunchOperatorAttestation.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.dangerousLaunchOperatorAttestation.reason).toContain("operatorAttestation {by, reason}");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorPolicy.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorPolicy.reason).toContain("maxLaneMinutes");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.logicalSessionContinuity.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.logicalSessionContinuity.reason).toContain("SERAI_SESSION_ID");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.logicalSessionContinuity.reason).toContain("CLAUDE_CODE_SESSION_ID");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.deterministicOwnershipBundles.reason).toContain("lane claims");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.roleAwareLogWatchdog.reason).toContain("read-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.styleContractAudit.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.styleContractAudit.reason).toContain("fleet manifest");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.manifestMutationSerialization.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.manifestMutationSerialization.reason).toContain("read-transition-write");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.processOwnershipFencing.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.processOwnershipFencing.reason).toContain("mode-0600 single-link regular-file");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.processOwnershipFencing.reason).toContain("survivor spawn fence");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.processOwnershipFencing.reason).toContain("TERM/KILL");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.canonicalReviewerDecision.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.canonicalReviewerDecision.reason).toContain("safeResult.reviewDecision");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.verificationBeforeIntegration.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.verificationBeforeIntegration.reason).toContain("before any local commit");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.immutableReviewedHeads.reason).toContain("program-call journal");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.typedIntegrationEffects.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.structuredProgramReports.reason).toContain("without a shell command");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.haltJournalBeforeConsumption.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.haltJournalBeforeConsumption.reason).toContain("journaled before the control record is stamped consumed");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.durableGenerationIdentity.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.durableGenerationIdentity.reason).toContain("each resume");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.durableGenerationIdentity.reason).toContain("startedAt identity");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.durableGenerationIdentity.reason).toContain("without adding a HubStore capability");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.noDefaultProgramShellExecutor.disposition).toBe("runtime-only");
    // The guard is UNCONDITIONAL: the uninjected path is the production one.
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.noDefaultProgramShellExecutor.reason).toContain("adds no shell executor of its own");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.noDefaultProgramShellExecutor.reason).toContain("BOTH paths sit behind the unconditional");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.laneRunWindowContinuity.disposition).toBe("runtime-only");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.laneRunWindowContinuity.reason).toContain("proves lost events");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.laneRunWindowContinuity.reason).toContain("merged non-destructively");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorLifecycleBounds.disposition).toBe("runtime-only");
    // The lifecycle bounds must name every knob and signal they cover, or the
    // ledger silently stops describing what shipped.
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorLifecycleBounds.reason).toContain("finishReconcileSeconds");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorLifecycleBounds.reason).toContain("maxConductorHours");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorLifecycleBounds.reason).toContain("delta-based log-growth kill veto");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.conductorLifecycleBounds.reason).toContain("exit-status file");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.disposition).toBe("runtime-only");
    // The claim must state both the added bounds and their remaining limits.
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("bounded best-effort");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("effect-result");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("program-call");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("resume-cache-unavailable");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("remain unbounded");
    // The prose-first shrink and the two honesty clauses the review demanded:
    // the lane-call trade is stated, and the empty-error degeneracy is named.
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("settlement pin survives");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("stated trade, not a pure win");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).toContain("never allowed to reach the empty string");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).not.toContain("atomic O_APPEND write");
    expect(FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.atomicJournalRecords.reason).not.toMatch(/beneath the pidfile lock that already serializes/);
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.delegation.disposition).toBe("runtime-only");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.workflowTasks.disposition).toBe("runtime-only");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT");
    expect(architecture).toContain("Permission-skipped child environment");
    expect(architecture).toContain("operatorAttestation");
    expect(architecture).toContain("fleet-conductor-contract");
    expect(architecture).toContain("SERAI_SESSION_ID");
    expect(architecture).toContain("read-only lanes");
    expect(architecture).toContain("style contract");
    expect(architecture).toContain("safeResult.reviewDecision");
    expect(architecture).toContain("before any local commit inspection");
    expect(architecture).toContain("immutable head");
    expect(architecture).toContain("structured report");
    // The architecture text must carry the same honest trade as the ledger, not
    // just the win: prose shrinks first, and the lane-call cost is named.
    expect(architecture).toContain("shrinks the delegate-written `quarantineReason` and `summary` inside the result");
    expect(architecture).toContain("honest trade rather than a pure win");
  });

  it("classifies explicit fleet owner leases and launch reservations as host-local coordination", () => {
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.ownerCapabilities).toEqual(["workflowTasks", "diagnosticsReadModel"]);
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.disposition).toBe("runtime-only");
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.reason).toContain("no canonical HubStore capability");
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.reason).toContain("stored fan-out group before reserving");
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.reason).toContain("a retryable error stays retryable");
    expect(FLEET_OWNER_LEASE_SDK_IMPACT.reason).toContain("only their own reserved lanes");
  });

  it("classifies closeout reliability as runtime transport behavior", (context) => {
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "skills"]);
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.satisfiedSessionSignalReuse.disposition).toBe("runtime-only");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.compactCliStopResponse.disposition).toBe("runtime-only");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.closeoutObservationHydrationDiet.disposition).toBe("runtime-only");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.retainedCloseoutEvidenceCheckpoint.disposition).toBe("runtime-only");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.retainedCloseoutEvidenceCheckpoint.reason).toContain("not freely rebuildable");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.retainedCloseoutEvidenceCheckpoint.reason).toContain("fail closed");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.declaredNoSkillCloseout.disposition).toBe("runtime-only");
    expect(CLOSEOUT_RELIABILITY_SDK_IMPACT.declaredNoSkillCloseout.reason).toContain("verbatim");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("CLOSEOUT_RELIABILITY_SDK_IMPACT");
    expect(architecture).toContain("compact closeout summary");
    expect(architecture).toContain("never hydrates the historical Skill Forge observation corpus");
    expect(architecture).toContain("four local sources");
    expect(architecture).toContain("closeout-evidence.backup.json");
    expect(architecture).toContain("closeout-evidence.required");
  });

  it("classifies the advisory bypass nudge as portable harness policy with runtime evidence", () => {
    expect(ADVISORY_BYPASS_NUDGE_SDK_IMPACT.ownerCapabilities).toEqual(["harness"]);
    expect(ADVISORY_BYPASS_NUDGE_SDK_IMPACT.coachBypassNudgeRule).toMatchObject({
      disposition: "portable",
      pieces: ["harness"]
    });
    expect(ADVISORY_BYPASS_NUDGE_SDK_IMPACT.coachBypassNudgeRule.boundary).toContain(
      "rules.coach.bypassNudge"
    );
    expect(ADVISORY_BYPASS_NUDGE_SDK_IMPACT.coachBypassNudgeRule.boundary).toContain(
      "runtime-owned"
    );
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.harness.disposition).toBe("portable");
  });

  it("classifies both cli-auth-a public JSON contract changes as runtime-only", () => {
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.publicSurface).toBe("cli");
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.ownerCapabilities).toEqual([
      "extensions",
      "backend"
    ]);
    const decisions = Object.entries(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT)
      .filter(([key]) => !["publicSurface", "ownerCapabilities"].includes(key))
      .map(([, decision]) => decision as {
        ownerCapability: SdkCapabilityKey;
        disposition: string;
        reason: string;
      });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.bareExtensionsInventory.ownerCapability).toBe(
      "extensions"
    );
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.bareExtensionsInventory.reason).toContain(
      "workspace/project-scoped"
    );
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.hydrationDegradationEnvelope.ownerCapability).toBe(
      "backend"
    );
    expect(CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT.hydrationDegradationEnvelope.reason).toContain(
      "failing facet/table"
    );
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.extensions.disposition).toBe("portable");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.backend.disposition).toBe("runtime-only");
  });

  it("validates the portable coach bypass-nudge rule at the template boundary", () => {
    const manifest = {
      version: "serai.template.v1",
      id: "advisory-bypass-coach",
      templateVersion: "1.0.0",
      displayName: "Advisory bypass coach",
      description: "Shows governed-route coaching after advisory bypasses.",
      harness: {
        surface: "codex",
        rules: {
          coach: {
            bypassNudge: {
              enabled: true,
              dedupe: "session-tool-kind",
              everyN: 2
            }
          }
        }
      }
    } as const;

    expect(validateAgentTemplateManifest(manifest).errors).toEqual([]);
    const invalid = validateAgentTemplateManifest({
      ...manifest,
      harness: {
        ...manifest.harness,
        rules: {
          coach: {
            bypassNudge: {
              enabled: "yes",
              dedupe: "global",
              everyN: 0
            }
          }
        }
      }
    });
    expect(invalid.errors).toEqual(expect.arrayContaining([
      "harness.rules.coach.bypassNudge.enabled: expected boolean.",
      "harness.rules.coach.bypassNudge.dedupe: expected session-tool or session-tool-kind.",
      "harness.rules.coach.bypassNudge.everyN: integer >= 1 required."
    ]));
  });

  it("classifies scratchpad metadata bounds as runtime-only intake safety", (context) => {
    expect(SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.ownerCapabilities).toEqual([
      "scratchpad"
    ]);
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedMetadata.disposition
    ).toBe("runtime-only");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedMetadata.reason
    ).toContain("generic store append");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedMetadata.reason
    ).toContain("safe-envelope redaction");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedMetadata.reason
    ).toContain("duplicate aggregation");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedResolutionReason.disposition
    ).toBe("runtime-only");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.boundedResolutionReason.reason
    ).toContain("before redaction");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.supabaseCanonicalMetadataCas.disposition
    ).toBe("runtime-only");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.supabaseCanonicalMetadataCas.reason
    ).toContain("id-and-digest attestation");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.supabaseCanonicalMetadataCas.reason
    ).toContain("SQLSTATE-bounded retry");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.supabaseCanonicalMetadataCas.reason
    ).toContain("response normalization");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.correlationPartnerLookup.disposition
    ).toBe("runtime-only");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.correlationPartnerLookup.reason
    ).toContain("findCorrelationPartnerId");
    expect(
      SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT.correlationPartnerLookup.reason
    ).toContain("best-effort");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.scratchpad.disposition).toBe(
      "runtime-only"
    );

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT");
    expect(architecture).toContain("resolution reason");
    expect(architecture).toContain("safe-envelope redaction");
    expect(architecture).toContain("failed attempt cannot consume the retry key");
    expect(architecture).toContain("scratchpad_intake_atomic_v2");
    expect(architecture).toContain("re-probes only on SQLSTATE `40001`");
    expect(architecture).toContain("fails duplicate/race calls closed");
  });

  it("classifies the mirror-first memory ADD outbox replay as runtime-only memory routing", (context) => {
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.ownerCapabilities).toEqual(["memory"]);
    const pieces = [
      MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.approvalFreeAdmission,
      MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.isolatedIdempotentReplay,
      MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.networkRetryClassification
    ];
    expect(pieces.map((piece) => piece.disposition)).toEqual(["runtime-only", "runtime-only", "runtime-only"]);
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.approvalFreeAdmission.reason).toContain("evaluateGovernedToolPolicy");
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.isolatedIdempotentReplay.reason).toContain("acks only after");
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.networkRetryClassification.reason).toContain("EAI_AGAIN");
    // Queued ADDs and their dead letters carry the memory proposal at rest; the ledger must say so.
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.isolatedIdempotentReplay.reason).not.toMatch(/not memory content/);
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.isolatedIdempotentReplay.reason).toMatch(/full memory proposal/);
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.isolatedIdempotentReplay.reason).toContain("assertSafeMemoryContent");
    // The network classification is not flag-gated: it covers every outbox replay method.
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.networkRetryClassification.reason).toContain("every outbox replay method");
    expect(MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT.networkRetryClassification.reason).toContain("23505");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.memory.disposition).toBe("runtime-only");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT");
    expect(architecture).toContain("would execute without an approval");
    expect(architecture).toContain("applies to every outbox replay method");
  });

  it("classifies SEC-03 executor egress containment as runtime-only security state", (context) => {
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.ownerCapabilities).toEqual([
      "kernel",
      "extensions",
      "secrets"
    ]);
    const decisions = Object.entries(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(4);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.invocationLocalTaints.reason).toContain("aggregate scrub");
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.boundedContainment.reason).toContain("work_limit and invalid_taints");
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.boundedContainment.reason).toContain("discard the entire invocation result");
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.connectorEmergencyGate.reason).toContain("exact-connector");
    expect(SEC_03_EXECUTOR_EGRESS_SDK_IMPACT.hostAdapterContract.reason).toContain("CLI, proxy, hash, log, or receipt");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("SEC_03_EXECUTOR_EGRESS_SDK_IMPACT");
    expect(architecture).toContain("Executor egress containment (SEC-03)");
    expect(architecture).toContain("typed opaque");
    expect(architecture).toContain("independent second layer");
    expect(architecture).toContain("connectorEgressEmergencyDisable");
  });

  it("classifies governed-invocation idempotency scope and two-pass policy as runtime-only", (context) => {
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    const decisions = Object.entries(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(4);
    // The store-contract touch (sessionScope) must be classified, not merely mentioned in a commit
    // message, and it must NOT have invented a template piece.
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.durableIdempotencyReadScope.reason).toContain("sessionScope");
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.durableIdempotencyReadScope.reason).toContain("tool_call_receipts");
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.durableIdempotencyReadScope.reason).toContain("durably confirmed");
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.crossSessionReplaySelection.reason).toMatch(/fails? closed/i);
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.resolvedIdentityPolicyEvidence.reason).toContain("provisionalPolicyDecision");
    expect(GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT.resolvedIdentityApprovalClaim.reason).toContain("resolved_identity_approval_unavailable");
    expect(SDK_CAPABILITY_TEMPLATE_DISPOSITIONS.kernel.disposition).toBe("runtime-only");

    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT");
    expect(architecture).toContain("workspace + project + actor + key");
    expect(architecture).toContain("resolved_identity_budget_exhausted");
  });

  it("classifies the SessionStart injection budget as runtime-only host transport state", async () => {
    const { SESSION_START_INJECTION_BUDGET_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(SESSION_START_INJECTION_BUDGET_SDK_IMPACT.ownerCapabilities).toEqual([
      "harness",
      "hostHooks"
    ]);
    expect(
      SESSION_START_INJECTION_BUDGET_SDK_IMPACT.hostRenderedInjectionBudget.disposition
    ).toBe("runtime-only");
    expect(
      SESSION_START_INJECTION_BUDGET_SDK_IMPACT.hostRenderedInjectionBudget.reason
    ).toMatch(/host-rendered SessionStart transport state/i);
    expect(
      SESSION_START_INJECTION_BUDGET_SDK_IMPACT.hostRenderedInjectionBudget.reason
    ).toMatch(/no manifest field, durable resource, store contract, installer action/i);
  });

  it("classifies the run-timeline actor-visibility contract as runtime-only read scoping", async () => {
    const { RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    // FW-F2 added a store-contract read (readAgentIdentity) to the workspaces capability, so the
    // decision now owns two capabilities instead of one.
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.ownerCapabilities).toEqual(["kernel", "workspaces"]);
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.workspaceScopedByDefault.disposition).toBe("runtime-only");
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.workspaceScopedByDefault.reason)
      .toMatch(/store contract, the run\/run_event resource kinds, and every scope gate are unchanged/i);
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.requestedFilterValidation.disposition).toBe("runtime-only");
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.requestedFilterValidation.reason)
      .toMatch(/never an identity claim/i);
  });

  it("classifies the FW-F2 targeted identity read as a required, runtime-only store contract read", async () => {
    const { RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT } = await import("../src/sdk-evolution.js");
    const piece = RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.targetedIdentityRead;

    expect(piece.disposition).toBe("runtime-only");
    // The three facts that make this classification defensible, not just a label.
    expect(piece.reason).toMatch(/readAgentIdentity/);
    expect(piece.reason).toMatch(/REQUIRED/);
    expect(piece.reason).toMatch(/no new table, column, resource kind, manifest piece, installer lifecycle action, or portable template content/i);
    // The capability it lands on must be declared, or the ledger cannot be audited by owner.
    expect(RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT.ownerCapabilities).toContain("workspaces");
  });
  it("classifies authorization reference point reads as runtime-only", async () => {
    const { AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT } = await import("../src/sdk-evolution.js");
    expect(AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT.ownerCapabilities)
      .toEqual(["workspaces", "crew", "handoffs"]);
    expect(AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT.scopedReferenceReads.disposition)
      .toBe("runtime-only");
    expect(AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT.scopedReferenceReads.reason)
      .toMatch(/readSeatProfile and readAgentIdentity/);
    expect(AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT.handoffCreationAuthority.disposition)
      .toBe("runtime-only");
    expect(AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT.handoffCreationAuthority.reason)
      .toMatch(/write-capable workspace caller before any target check or keyed read/);
  });
  it("classifies the skill-system P0 wave (hints, closeout-unavailable, bench scope, shipped adoption) as runtime-only", async () => {
    const { SKILL_SYSTEM_P0_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(SKILL_SYSTEM_P0_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "contextAssembler", "harness"]);
    for (const piece of ["hintRenderContract", "closeoutUnavailable", "benchTelemetryScope", "shippedSkillAdoption"] as const) {
      expect(SKILL_SYSTEM_P0_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(SKILL_SYSTEM_P0_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
    expect(SKILL_SYSTEM_P0_SDK_IMPACT.closeoutUnavailable.reason).toMatch(/writes no forge_action_events row/i);
    expect(SKILL_SYSTEM_P0_SDK_IMPACT.shippedSkillAdoption.reason).toMatch(/id adopt-local-canonical already mints/i);
  });

  it("classifies derived skill-usage priority (gardener ordering and pass-report attention) as runtime-only", async () => {
    const { SKILL_USAGE_PRIORITY_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(SKILL_USAGE_PRIORITY_SDK_IMPACT.ownerCapabilities).toEqual(["skills"]);
    for (const piece of ["derivedAttentionOrdering", "passReportAttentionField"] as const) {
      expect(SKILL_USAGE_PRIORITY_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(SKILL_USAGE_PRIORITY_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
    // The facts that make runtime-only defensible: nothing durable, nothing opened, nothing read back.
    expect(SKILL_USAGE_PRIORITY_SDK_IMPACT.derivedAttentionOrdering.reason).toMatch(/opens none of its own/);
    expect(SKILL_USAGE_PRIORITY_SDK_IMPACT.derivedAttentionOrdering.reason).toMatch(/stripped from every durable skill-improvement write/);
    expect(SKILL_USAGE_PRIORITY_SDK_IMPACT.passReportAttentionField.reason).toMatch(/never read back as authority/);
  });

  it("classifies the post-repair outcome evidence rule, its baseline and knobs as runtime-only (wave2-0924 review)", async (context) => {
    const { SKILL_IMPROVEMENT_OUTCOME_EVIDENCE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");

    expect(impact.ownerCapabilities).toEqual(["skills"]);
    for (const piece of ["outcomeBaselineMetadata", "evidenceRule", "confirmationKnobs", "awaitingReport", "resolvedRowReopen"] as const) {
      expect(impact[piece].disposition).toBe("runtime-only");
      expect(impact[piece].reason.length).toBeGreaterThan(80);
    }
    expect(impact.outcomeBaselineMetadata.reason).toMatch(/existing jsonb column/);
    expect(impact.outcomeBaselineMetadata.reason).toMatch(/no migration/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SKILL_IMPROVEMENT_OUTCOME_EVIDENCE_SDK_IMPACT");
  });

  it("classifies gardener dismissal coverage, expiry and its pass count as runtime-only (PRLAND-0923-F3)", async (context) => {
    const { SKILL_IMPROVEMENT_DISMISSAL_COVERAGE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");

    expect(impact.ownerCapabilities).toEqual(["skills"]);
    for (const piece of ["uncoveredFindingReopen", "dismissalExpirySetting", "passReportCount"] as const) {
      expect(impact[piece].disposition).toBe("runtime-only");
      expect(impact[piece].reason.length).toBeGreaterThan(80);
    }
    // The facts that make runtime-only defensible: no schema, no manifest piece, no installer step.
    expect(impact.uncoveredFindingReopen.reason).toMatch(/no migration, no new resource kind, no store method and no manifest piece/);
    expect(impact.dismissalExpirySetting.reason).toMatch(/not an AgentTemplateManifest piece/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SKILL_IMPROVEMENT_DISMISSAL_COVERAGE_SDK_IMPACT");
  });

  it("classifies the hub skill save recommendation flags as runtime-only CLI grammar (PRLAND-0923-F9)", async (context) => {
    const { SKILL_SAVE_RECOMMENDATION_GATE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");

    expect(impact.ownerCapabilities).toEqual(["skills"]);
    expect(impact.cliSaveRecommendationFlags.disposition).toBe("runtime-only");
    expect(impact.cliSaveRecommendationFlags.reason).toMatch(/hub_skill_save already accepts/);
    expect(impact.cliSaveRecommendationFlags.reason).toMatch(/no new resource kind, store method, manifest piece or installer lifecycle action/);
    expect(impact.recommendationRevisionCompareAndSet.disposition).toBe("runtime-only");
    expect(impact.recommendationRevisionCompareAndSet.reason).toMatch(/compareAndSetSkillForgeCluster\(cluster, expectedRevision\) is one store method/);
    expect(impact.recommendationRevisionCompareAndSet.reason).toMatch(/adds no table, column, migration, resource kind, manifest piece or installer lifecycle action/);
    expect(impact.recommendationRevisionCompareAndSet.reason).toMatch(/still reports the landed body/);
    expect(impact.recommendationRevisionRemainingWrites.disposition).toBe("runtime-only");
    expect(impact.recommendationRevisionRemainingWrites.reason).toMatch(/Body-less propose, record-contribution, merge and dismiss/);
    expect(impact.recommendationRevisionRemainingWrites.reason).toMatch(/cannot lower a revision/);
    expect(impact.recommendationRevisionRemainingWrites.reason).toMatch(/adds no store method, table, column, migration, resource kind, manifest piece or installer lifecycle action/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SKILL_SAVE_RECOMMENDATION_GATE_SDK_IMPACT");
  });

  it("classifies the single-sourced codex lane ladder and shared L2 agent default as runtime-only", async () => {
    const { CODEX_LANE_LADDER_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(CODEX_LANE_LADDER_SDK_IMPACT.ownerCapabilities).toEqual(["delegation", "workflowTasks"]);
    for (const piece of ["singleSourcedRoleLadder", "unifiedQuickTierModel", "sharedL2AgentDefault"] as const) {
      expect(CODEX_LANE_LADDER_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(CODEX_LANE_LADDER_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
    expect(CODEX_LANE_LADDER_SDK_IMPACT.singleSourcedRoleLadder.reason)
      .toMatch(/no HubStore capability, resource kind, manifest piece, or installer lifecycle action/i);
    expect(CODEX_LANE_LADDER_SDK_IMPACT.unifiedQuickTierModel.reason)
      .toMatch(/changes what NEW lanes resolve, never a stored value/i);
    expect(CODEX_LANE_LADDER_SDK_IMPACT.sharedL2AgentDefault.reason)
      .toMatch(/cannot report two different reasoning efforts/i);
  });

  it("classifies FW-F3 cross-run run-event cursor paging as runtime-only read shaping", async (context) => {
    const { RUN_EVENT_CURSOR_PAGING_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT.ownerCapabilities).toEqual(["kernel"]);
    for (const piece of ["crossRunNewestPage", "runEventCursor", "mcpListRunEventsInput"] as const) {
      expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
    // The load-bearing claims: no durable/manifest surface moved, and the cursor is a request
    // parameter whose absence reproduces the prior behavior exactly.
    expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT.crossRunNewestPage.reason)
      .toMatch(/the append path, per-run sequence assignment, and every scope gate are unchanged/i);
    expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT.runEventCursor.reason)
      .toMatch(/not a durable resource, a stored cursor, or a new store contract method/i);
    expect(RUN_EVENT_CURSOR_PAGING_SDK_IMPACT.mcpListRunEventsInput.reason)
      .toMatch(/an older client that sends neither field keeps working/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("RUN_EVENT_CURSOR_PAGING_SDK_IMPACT");
  });

  it("classifies the skill-system P1 wave piece by piece and names the owed e2e coverage", async () => {
    const { SKILL_SYSTEM_P1_SDK_IMPACT } = await import("../src/sdk-evolution.js");

    expect(SKILL_SYSTEM_P1_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "contextAssembler", "harness"]);
    const portable = ["skillShape", "bodyBudget", "provenanceStamp", "installLayout", "trackedDoctrine"] as const;
    const runtimeOnly = ["digestUnification", "prewarmRender", "closeoutParity"] as const;
    for (const piece of portable) expect(SKILL_SYSTEM_P1_SDK_IMPACT[piece].disposition).toBe("portable");
    for (const piece of runtimeOnly) expect(SKILL_SYSTEM_P1_SDK_IMPACT[piece].disposition).toBe("runtime-only");
    expect(SKILL_SYSTEM_P1_SDK_IMPACT.bodyBudget.reason).toMatch(/SSPP\/1 decode path applies no content contract/);
    expect(SKILL_SYSTEM_P1_SDK_IMPACT.provenanceStamp.reason).toMatch(/SKR-27/);
    expect(SKILL_SYSTEM_P1_SDK_IMPACT.installLayout.reason).toMatch(/default flat is byte-identical/i);
  });

  it("attaches the nightly acceptance-coverage entry to a capability and to the architecture doc", async (context) => {
    const { SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT, SELF_IMPROVE_REVIEW_CONTEXT_SDK_IMPACT } =
      await import("../src/sdk-evolution.js");

    // An entry with no owner capability is invisible to the gate: it cannot be read back
    // from the capability it governs, so ledger drift would stay silent.
    expect(SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT.ownerCapabilities)
      .toEqual(SELF_IMPROVE_REVIEW_CONTEXT_SDK_IMPACT.ownerCapabilities);
    expect(SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT.acceptanceCoverage.disposition).toBe("runtime-only");
    expect(SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT.acceptanceCoverage.reason)
      .toMatch(/exact passing criterion coverage before integration/i);
    expect(SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT.acceptanceCoverage.reason)
      .toMatch(/No database migration/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    // The doc twin must name the entry, like every neighbouring ledger decision.
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT");
  });

});

describe("retrieval maintenance offload SDK impact (W-36-17)", () => {
  it("classifies the new durable relation explicitly rather than letting it stay implicit", () => {
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.ownerCapabilities).toEqual([
      "retrieval",
      "contextAssembler"
    ]);
    const decisions = Object.entries(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(3);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
  });

  it("says WHY a durable maintenance stamp is not template content", () => {
    const reason = RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.durableMaintenanceStamp.reason;
    // Durability alone must never promote runtime bookkeeping into an installable piece, and the
    // ledger has to name the failure mode a portable stamp would cause.
    expect(reason).toMatch(/never become template content merely because they are now durable/i);
    expect(reason).toMatch(/suppress a real repair/i);
    expect(reason).toMatch(/no manifest piece, no resource kind, no installer lifecycle action/i);
  });

  it("records identity-isolated maintenance stamps as runtime bookkeeping", () => {
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.maintenanceJobHost.reason)
      .toMatch(/distinct host actor\/surface identities/);
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.maintenanceJobHost.reason)
      .toMatch(/stamps are never shared across audiences/);
  });

  it("pins deferred read repair and preservation of retrieval semantics", () => {
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.readPathStalenessCheck.reason)
      .toMatch(/without repair, including when the host stamp is absent, unreadable or stale/i);
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.readPathStalenessCheck.reason)
      .toMatch(/reports maintenanceDue in retrieval\/frame diagnostics/i);
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.readPathStalenessCheck.reason)
      .toMatch(/latency-critical frame read skips the check and reports not_checked/i);
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.maintenanceJobHost.reason)
      .toMatch(/relocate WHERE existing work executes/i);
    expect(RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT.maintenanceJobHost.reason)
      .toMatch(/refuses to exist without a host actor/i);
  });
});

describe("performance release gate SDK impact", () => {
  it("keeps the release CLI control within runtime benchTrace evaluation", (context) => {
    expect(PERF_RELEASE_GATE_SDK_IMPACT.ownerCapabilities).toEqual(["benchTrace"]);
    expect(PERF_RELEASE_GATE_SDK_IMPACT.releaseQualification.disposition).toBe("runtime-only");
    expect(PERF_RELEASE_GATE_SDK_IMPACT.releaseQualification.reason).toContain("compare --require-release");
    expect(PERF_RELEASE_GATE_SDK_IMPACT.releaseQualification.reason).toContain("exits 3");
    requireExportedPath(context, "docs/MEASURE_STEP.md");
    expect(readRepoFile("docs/MEASURE_STEP.md")).toContain("PERF_RELEASE_GATE_SDK_IMPACT");
  });
});

describe("receipt hash canonical timestamp SDK impact", () => {
  it("classifies the canonical hashed-timestamp domain as runtime-only kernel behaviour", async (context) => {
    const { RECEIPT_HASH_CANONICAL_TIMESTAMP_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["kernel"]);
    const decisions = [impact.canonicalTimestampDomain, impact.strictVerification];
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);
    // An encoding rule must not smuggle in a resource kind, manifest piece or lifecycle action.
    expect(impact.canonicalTimestampDomain.reason)
      .toMatch(/no resource kind, no manifest piece, no installer lifecycle action/i);
    expect(impact.canonicalTimestampDomain.reason).toMatch(/never becomes portable template content/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("RECEIPT_HASH_CANONICAL_TIMESTAMP_SDK_IMPACT");
  });

  it("records that verification did not gain a fallback spelling", async () => {
    const { RECEIPT_HASH_CANONICAL_TIMESTAMP_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.strictVerification.reason).toMatch(/never a search across spellings/i);
    expect(impact.strictVerification.reason).toMatch(/legacy-unverifiable rather than silently accepted/i);
    expect(impact.strictVerification.reason).toMatch(/no verifier gains a fallback path/i);
  });
});

describe("offline bench admission and proposals SDK impact", () => {
  it("keeps offline evidence out of deployment authority and portable templates", async (context) => {
    const { OFFLINE_BENCH_ADMISSION_PROPOSALS_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["harness"]);
    expect(impact.offlineEvidence.disposition).toBe("runtime-only");
    expect(impact.offlineEvidence.reason).toMatch(/neither authorize promotion nor add portable template content/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("OFFLINE_BENCH_ADMISSION_PROPOSALS_SDK_IMPACT");
  });
});

describe("server-refused DLQ re-drive SDK impact", () => {
  it("keeps the named-refusal replay and its retention accounting host-local", async (context) => {
    const { REFUSED_DLQ_REDRIVE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["harness"]);
    expect(impact.namedRefusalReplay.disposition).toBe("runtime-only");
    expect(impact.retentionAccounting.disposition).toBe("runtime-only");
    // The ledger has to name WHY a durable-looking recovery stays runtime-only, and what the
    // retention split protects — otherwise a later reader reads "new CLI flags" and nothing else.
    expect(impact.namedRefusalReplay.reason)
      .toMatch(/no resource kind, store contract, manifest piece or installer lifecycle action/i);
    expect(impact.namedRefusalReplay.reason).toMatch(/dedupes by natural key/i);
    expect(impact.retentionAccounting.reason).toMatch(/only surviving copy/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("--requeueRefused");
  });
});

describe("skill embedding space pin SDK impact", () => {
  it("classifies the barrel publication as runtime-only skills surface", async () => {
    const { SKILL_EMBEDDING_SPACE_PIN_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["skills"]);

    const decisions = [impact.barrelPublication, impact.advisoryOnly];
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);

    // An export is not a capability: the reason must say which portable pieces it does NOT add.
    expect(impact.barrelPublication.reason)
      .toMatch(/no resource kind, store contract, manifest piece or installer lifecycle action/i);
    // The pin describes ONE installation's stored rows, so it must never travel in a pack.
    expect(impact.barrelPublication.reason).toMatch(/never ship it/i);
    expect(impact.advisoryOnly.reason).toMatch(/grants no new authority/i);
  });

  it("keeps the resolver advisory: no refusal, no re-embed, no ranking authority", async () => {
    const { SKILL_EMBEDDING_SPACE_PIN_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.advisoryOnly.reason).toMatch(/never throws/i);
    expect(impact.advisoryOnly.reason).toMatch(/cannot refuse a query, re-embed a row or change a retrieval verdict/i);
  });
});

describe("skill verb fail-closed defaults SDK impact", () => {
  it("classifies both defaults as runtime-only skills surface", async () => {
    const { SKILL_VERB_FAIL_CLOSED_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["skills"]);

    const decisions = [impact.statusClassification, impact.gateRefusalShape];
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);

    // A derived classification is not a capability: the reason must name the pieces it does NOT add.
    expect(impact.statusClassification.reason)
      .toMatch(/no resource kind, store contract, manifest piece or installer lifecycle action/i);
    // The point of the entry is the DEFAULT, not the symbol.
    expect(impact.statusClassification.reason).toMatch(/fall through to their ownership check/i);
    expect(impact.gateRefusalShape.reason).toMatch(/authority it adds is negative/i);
  });

  it("classifies typed skill refusals as runtime-only and names the fail-closed default", async (context) => {
    const { SKILL_VERB_FAIL_CLOSED_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.typedRefusals.disposition).toBe("runtime-only");
    expect(impact.typedRefusals.reason)
      .toMatch(/No durable record, resource kind, store contract, manifest piece or installer lifecycle action/);
    // The entry exists for the default, not the classes: an untyped exception is a backend failure.
    expect(impact.typedRefusals.reason).toMatch(/every other exception at those catch sites is a backend failure/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("`typedRefusals` decision in `SKILL_VERB_FAIL_CLOSED_SDK_IMPACT`");
  });

  it("is reachable from the architecture doc, like every other entry in this ledger", async (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    // The W4D-2 entry landed without this line while its neighbours all assert it, which left one
    // ledger entry unreachable from the doc agents actually read. Both are pinned here.
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("SKILL_VERB_FAIL_CLOSED_SDK_IMPACT");
    expect(architecture).toContain("SKILL_EMBEDDING_SPACE_PIN_SDK_IMPACT");
  });
});

describe("skill body ledger SDK impact", () => {
  it("classifies version-ledger body history and its rollback as runtime-only", async (context) => {
    const { SKILL_BODY_LEDGER_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["skills", "kernel"]);
    const decisions = Object.entries(impact)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([, decision]) => decision as { disposition: string; reason: string });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    // Durability alone never promotes history into template content, and the ledger has to name
    // what portable body history would do wrong — and that no new store contract was added.
    expect(impact.bodyWriteVersions.reason).toMatch(/never becomes template content merely because it is durable/i);
    expect(impact.bodyWriteVersions.reason).toMatch(/bytes that workspace never held/i);
    expect(impact.bodyWriteVersions.reason).toMatch(/no relation, no resource kind/i);
    expect(impact.approvalBoundRollback.reason).toMatch(/not a template lifecycle action/i);
    // The CLI caller is named, and adding it must not have promoted the classification.
    expect(impact.approvalBoundRollback.reason).toMatch(/only surface is the CLI verb `hub skill rollback`/);
    expect(impact.approvalBoundRollback.reason).toMatch(/never supplies its own clock/);
    expect(impact.approvalBoundRollback.reason).toMatch(/no MCP or web surface/i);
    expect(impact.approvalBoundRollback.reason).not.toMatch(/no CLI, MCP or web surface/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).not.toContain("no CLI/MCP/web caller yet");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SKILL_BODY_LEDGER_SDK_IMPACT");
  });
});

describe("fact evidence preconditions SDK impact", () => {
  it("classifies hub.record_fact evidence validation as runtime-only memory behaviour", async (context) => {
    const { FACT_EVIDENCE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["memory"]);
    const decisions = [impact.sourceReceiptPreconditions, impact.validAtAndConflictKey];
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    // A tightened input contract must not smuggle in a resource kind, a REQUIRED store method or a
    // lifecycle action. The one store-contract addition (the F40-1 audience point read) is optional.
    expect(impact.sourceReceiptPreconditions.reason)
      .toMatch(/no resource kind, required store method, manifest piece or installer lifecycle action/i);
    expect(impact.sourceReceiptPreconditions.reason).toMatch(/OPTIONAL SharingRepository point read/);
    expect(impact.sourceReceiptPreconditions.reason).toMatch(/unmarked receipt takes its own scope's audience/i);
    expect(impact.sourceReceiptPreconditions.reason).toContain("ensureScopedReceiptLoadedById");
    expect(impact.sourceReceiptPreconditions.reason).toContain("ensureResourceAudienceLoaded");
    expect(impact.validAtAndConflictKey.reason).toMatch(/no persisted identifier or hash changes/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("FACT_EVIDENCE_SDK_IMPACT");
  });

  it("is declared once, in the ledger, not beside the validator", async () => {
    const validator = await import("../src/fact-evidence.js");
    expect(Object.keys(validator)).not.toContain("FACT_EVIDENCE_SDK_IMPACT");
  });
});

describe("Jev typed-scorer substrate SDK impact (issue-42)", () => {
  it("classifies every piece runtime-only, owned by existing kernel, harness and secrets capabilities", async (context) => {
    const { JEV_SUBSTRATE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["kernel", "harness", "secrets"]);
    const pieces = Object.entries(impact)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([key, decision]) => [key, decision as { disposition: string; reason: string }] as const);
    expect(pieces.map(([key]) => key)).toEqual([
      "masterConsentRule",
      "scorerLedgerRecords",
      "credentialReference",
      "servedContractDerivation",
      "hostSurfaces",
      "dailyDrawBudget"
    ]);
    expect(pieces.every(([, decision]) => decision.disposition === "runtime-only")).toBe(true);
    // The reasons must say why a durable-looking consent and ledger stay out of templates.
    expect(impact.masterConsentRule.reason).toMatch(/refuses harness\.rules\.jev/);
    expect(impact.masterConsentRule.reason).toMatch(/never grant egress/);
    expect(impact.scorerLedgerRecords.reason).toMatch(/computeGovernanceRoi excludes both kinds/);
    expect(impact.credentialReference.reason).toMatch(/aborts before any HTTP/);
    expect(impact.hostSurfaces.reason).toMatch(/No MCP tool, web route, manifest piece or installer lifecycle action/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("JEV_SUBSTRATE_SDK_IMPACT");
  });

  // Review findings F6 and F10 (prland-0923): name the public type widening, keep "same consent"
  // to what is true, and leave no surviving "mem0 is the only exception" absolute in the docs the
  // D3 amendment rewrote.
  it("names the public type widening and does not overstate what reads the same consent", async (context) => {
    const { JEV_SUBSTRATE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.servedContractDerivation.reason).toMatch(/widen from literals to boolean/);
    expect(impact.servedContractDerivation.reason).toMatch(/"mem0" \| "typesafe-jev"/);
    requireExportedPath(context, "docs/ARCHITECTURE.md", "docs/SERAI_PALANTIR_FOR_AGENTS.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toMatch(/within one process the contract and the Jev arm read the same consent row/);
    expect(architecture).not.toMatch(/so the contract and the Jev arm read the same consent;/);
    const palantir = readRepoFile("docs/SERAI_PALANTIR_FOR_AGENTS.md");
    for (const absolute of [/mem0 is the \*only\* delegated-intelligence exception/, /mem0-only \/ execution-mode-`none`/, /mem0-only\/mode-`none` type pins/, /DelegatedIntelligenceProvider==="mem0"/]) {
      expect(palantir).not.toMatch(absolute);
    }
  });
});

describe("audience-marking completeness SDK impact (PRLAND-0923-F10)", () => {
  it("classifies hydration, evidence and fail-closed resolution as runtime-only sharing surface", async () => {
    const { AUDIENCE_MARKING_COMPLETENESS_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["sharing"]);

    const decisions = [impact.markingHydration, impact.gatedHydration, impact.completenessEvidence, impact.failClosedResolution];
    expect(decisions.every((decision) => decision.disposition === "runtime-only")).toBe(true);
    expect(decisions.every((decision) => decision.reason.trim().length > 0)).toBe(true);

    expect(impact.markingHydration.reason).toMatch(/no schema change, no new store method on the HubStore contract/i);
    expect(impact.markingHydration.reason).toMatch(/exact count/i);
    expect(impact.gatedHydration.reason).toMatch(/diets, facet names and the refresh contract are unchanged/i);
    // Evidence about one snapshot must never become template content or history.
    expect(impact.completenessEvidence.reason).toMatch(/never exported into a template/i);
    // The negative-authority claim is scoped to the kinds the hub marks, and the exemption is named.
    expect(impact.failClosedResolution.reason).toMatch(/for every kind the hub marks[^.]*can never widen one past the real marking/i);
    expect(impact.failClosedResolution.reason).toMatch(/catalog and connection kinds/i);
  });

  it("is reachable from the architecture doc", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("AUDIENCE_MARKING_COMPLETENESS_SDK_IMPACT");
  });
});

describe("lane Coach audience and closeout re-key SDK impact (B-bd1c0296)", () => {
  it("classifies orchestrator-audience cards and the widened A13 window as runtime-only", async () => {
    const { LANE_COACH_AND_CLOSEOUT_REKEY_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["coach", "harness"]);
    const decisions = Object.entries(impact)
      .filter(([key]) => key !== "ownerCapabilities")
      .map(([key, decision]) => [key, decision as { disposition: string; reason: string }] as const);
    expect(decisions.map(([key]) => key).sort()).toEqual(["closeoutRekeyWindow", "orchestratorAudienceCards"]);
    for (const [, decision] of decisions) expect(decision.disposition).toBe("runtime-only");
    expect(impact.orchestratorAudienceCards.reason).toMatch(/any role whose run is linked to the evaluated session/);
    expect(impact.closeoutRekeyWindow.reason).toMatch(/from 30 to 90 minutes/);
    expect(impact.closeoutRekeyWindow.reason).toMatch(/never borrows outcome rows/);
  });

  it("is reachable from the architecture doc", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("LANE_COACH_AND_CLOSEOUT_REKEY_SDK_IMPACT");
  });
});

describe("fan-out group isolation SDK impact (PR #193)", () => {
  it("classifies shared-parent group settlement as runtime-only delegation behaviour", async () => {
    const { FANOUT_GROUP_ISOLATION_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["delegation", "workflowTasks"]);
    expect(impact.groupSettlement.disposition).toBe("runtime-only");
    expect(impact.groupSettlement.reason).toMatch(/every declared fan-out group records settlement/);
    expect(impact.groupSettlement.reason).toMatch(/reject foreign winners/);
    expect(impact.groupSettlement.reason).toMatch(/no schema, manifest or installer changes/);
  });

  it("is reachable from the architecture doc", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("FANOUT_GROUP_ISOLATION_SDK_IMPACT");
  });
});

describe("fleet verificationStatus vocabulary SDK impact (PR #194)", () => {
  it("classifies the completion-result vocabulary check as runtime-only", async () => {
    const { FLEET_VERIFICATION_STATUS_VALIDATION_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["delegation", "workflowTasks"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/passed, failed, or blocked/);
    // The check validates vocabulary only. Until issue #189 this entry also promised that
    // review-decision precedence was unchanged; that rule now lives in its own entry, so this one
    // must point there instead of restating a precedence it no longer owns.
    expect(impact.reason).toMatch(/vocabulary only: stored history[^.]*remain unchanged/);
    expect(impact.reason).toContain("FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT");
    expect(impact.reason).not.toMatch(/precedence[^.]*remain unchanged/i);
  });

  it("is reachable from the architecture doc", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("FLEET_VERIFICATION_STATUS_VALIDATION_SDK_IMPACT");
  });
});

describe("fleet verification precedence SDK impact (issue #189)", () => {
  it("classifies the fail-closed precedence rule as runtime-only", async () => {
    const { FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["delegation", "workflowTasks"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/ready only when verificationStatus is passed/);
    expect(impact.reason).toContain("verification_not_passed");
    // Additive computed fields only: nothing portable may be claimed to change.
    expect(impact.reason).toMatch(/No resource kind, store method, manifest piece, template content or installer lifecycle action changes/);
  });

  it("names the same stable code the join gate emits", async () => {
    const { FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    const { FLEET_VERIFICATION_NOT_PASSED_CODE } = await import("../src/fleet-lanes.js");
    expect(FLEET_VERIFICATION_NOT_PASSED_CODE).toBe("verification_not_passed");
    expect(impact.reason).toContain(FLEET_VERIFICATION_NOT_PASSED_CODE);
  });

  it("is reachable from the architecture doc, which no longer calls approve-wins deliberate", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const architecture = readRepoFile("docs/ARCHITECTURE.md");
    expect(architecture).toContain("FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT");
    expect(architecture).toContain("verification_not_passed");
    expect(architecture).not.toContain("it does not change how `reviewDecision` controls");
  });
});

describe("run recovery diagnostics SDK impact", () => {
  it("pins recovery advice to existing runtime read owners", async (context) => {
    const { RUN_RECOVERY_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact).toMatchObject({ disposition: "runtime-only", ownerCapabilities: ["diagnosticsReadModel", "runReadModel", "kernelReadModel"] });
    expect(impact.reason).toMatch(/advice.*history/i);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("RUN_RECOVERY_SDK_IMPACT");
    for (const pkg of ["packages/core", "apps/cli", "apps/mcp-server"]) {
      const notice = readRepoFile(`${pkg}/NOTICE`);
      expect(notice).toContain("Copyright (c) 2026 Orvant contributors");
      expect(notice).toContain("Permission is hereby granted, free of charge");
      expect(notice).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
    }
  });
});

describe("Orvant C2 acceptance contract SDK impact", () => {
  it("keeps scoped acceptance evidence runtime-only under existing task capabilities", async (context) => {
    const { ACCEPTANCE_CONTRACT_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["workflowTasks", "delegation"]);
    expect(impact.snapshotAndReview.disposition).toBe("runtime-only");
    expect(impact.nightlyExtraction.disposition).toBe("runtime-only");
    expect(impact.snapshotAndReview.reason).toMatch(/No resource kind, store method, manifest piece or installer lifecycle action/);
    expect(impact.nightlyExtraction.reason).toMatch(/portable manifest criteria.*remain deferred/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("ACCEPTANCE_CONTRACT_SDK_IMPACT");
    expect(readRepoFile("packages/core/src/contracts/sdk-capabilities.ts")).toContain("ACCEPTANCE_CONTRACT_SDK_IMPACT");
  });
});

it("pins scoped question packs and shared attention ordering to runtime-only SDK owners", async () => {
  const { QUESTION_PACKS_SDK_IMPACT } = await import("../src/sdk-evolution.js");
  expect(QUESTION_PACKS_SDK_IMPACT.ownerCapabilities).toEqual(["delegationReadModel", "workflowTasks"]);
  for (const key of ["decisionRoots", "questionPacks", "attentionOrdering"] as const) {
    expect(QUESTION_PACKS_SDK_IMPACT[key].disposition).toBe("runtime-only");
    expect(QUESTION_PACKS_SDK_IMPACT[key].reason.length).toBeGreaterThan(20);
  }
});

describe("vault status health SDK impact (PR #214)", () => {
  it("keeps the opt-in health summary a runtime-only read surface owned by documents", async (context) => {
    const { VAULT_STATUS_HEALTH_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["documents"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/no durable resource, store method, manifest field, installer action or persisted receipt/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("VAULT_STATUS_HEALTH_SDK_IMPACT");
  });
});

describe("skill viewer and load pointer SDK impact (wave 11)", () => {
  it("keeps the ANN viewer hint, the hint home prefix and the doctor default runtime-only under skills", async (context) => {
    const { SKILL_VIEWER_AND_LOAD_POINTER_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["skills"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/never filters or widens the result/);
    expect(impact.reason).toMatch(/No resource kind, store method, column, manifest piece, CLI flag, MCP tool or installer lifecycle action is added/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SKILL_VIEWER_AND_LOAD_POINTER_SDK_IMPACT");
  });

  it("classifies the local SQLite store backup verb as a runtime-only operator utility (PR #523)", async (context) => {
    const { SQLITE_STORE_BACKUP_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");

    expect(impact.ownerCapabilities).toEqual(["backend"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/through the SQLite online backup API/);
    expect(impact.reason).toMatch(/bounded by the caller's filesystem access and grants no hub authority/);
    expect(impact.reason).toMatch(/No store method, table, resource kind, manifest piece, MCP tool or installer lifecycle action is added/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("SQLITE_STORE_BACKUP_SDK_IMPACT");
  });

  it("classifies the local JSONL to SQLite migration verb as a runtime-only operator utility (PR #540)", async (context) => {
    const { JSONL_STORE_MIGRATE_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");

    expect(impact.ownerCapabilities).toEqual(["backend"]);
    expect(impact.disposition).toBe("runtime-only");
    expect(impact.reason).toMatch(/opens no runtime HubStore, and writes no receipt/);
    expect(impact.reason).toMatch(/bounded by the caller's filesystem access and grants no hub authority/);
    expect(impact.reason).toMatch(/never modified, the destination is refused when it exists/);
    expect(impact.reason).toMatch(/No store method, table, resource kind, manifest piece, MCP tool or installer lifecycle action is added/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(readRepoFile("docs/ARCHITECTURE.md")).toContain("JSONL_STORE_MIGRATE_SDK_IMPACT");
  });
});
