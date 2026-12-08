import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDemoDataset,
  createSkillCandidate,
  type SkillRatingDroughtAssessment,
  type SkillImprovementRecommendation,
  hydrationSectionsForMcpTool,
  slugifySkillName,
  type HookEventRecord,
  type SkillAttributionEvent,
  type SkillForgeObservation,
  type SkillOutcomeEvent,
  type SkillUsageRecord
} from "@serai/core";

import { handleSkillsCommand } from "../../cli/src/handlers/skills.js";

// The MCP runtime store is seeded from env at module initialization, so the demo
// backend has to be forced BEFORE server-context is imported (same contract as
// skills.test.ts).
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";
process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "";
process.env.SERAI_SKILL_FORGE_EMBEDDING_MODEL = "";

// Every call in this file goes through the REAL dispatcher, which is repo-scoped on a
// filesystem surface: it resolves the bound workspace/project from the checkout's own
// .serai/config.json and refuses a mismatched scope. A throwaway bound root is the
// same fixture hub-call.test.ts uses, and it keeps the lane's own worktree binding out
// of the test.
const REPO_ROOT = mkdtempSync(join(tmpdir(), "serai-skill-verbs-"));
mkdirSync(join(REPO_ROOT, ".git"));
mkdirSync(join(REPO_ROOT, ".serai"));
writeFileSync(join(REPO_ROOT, ".serai", "config.json"), JSON.stringify({
  workspace: "ws_demo",
  project: "proj_serai",
  schemaVersion: 1
}));
process.env.SERAI_REPO_ROOT = REPO_ROOT;
process.env.SERAI_AUTH_MODE = "demo";

const {
  canonicalToolName,
  deprecatedToolAliasFor,
  deprecatedToolAliasNames,
  DEPRECATED_TOOL_ALIAS_REMOVE_AFTER,
  dispatchActiveToolCall,
  getPublishedToolDefinition,
  hydrationNameForTool,
  hydrationTwinForTool,
  registerToolAlias,
  registerTool,
  getRuntimeStore,
  toolLoader
} = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP } = await import("../src/tool-domains.js");
const { BOOTSTRAP_DOMAINS } = await import("../src/domain-modules.js");
const { mcpToolRefreshSections } = await import("../src/refresh-sections.js");
const { GOVERNED_DIRECT_MCP_TOOLS, governedCatalogToolForDirectMcpTool, HubToolLoader } =
  await import("../src/tool-loader.js");
const { ensureDomainModule } = await import("../src/domain-modules.js");
const { HUB_SKILL_SAVE_EMPTY_BODY_ERROR } = await import("../src/tools/skills.js");
const { GENERIC_MCP_TOOL_ERROR, sanitizeMcpErrorForAgent } = await import("../src/errors.js");

// Register through the domain-module gate, not the registrar directly: the gate is
// promise-memoized, and a hub_call auto-load imports the same module. Calling the
// registrar by hand would leave the memo cold and the second registration would trip
// the SDK's "already registered" throw on the eager verb.
await ensureDomainModule("skills");
await ensureDomainModule("tools");

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

const CANONICAL_VERBS = [
  "hub_skill",
  "hub_skill_get",
  "hub_skill_save",
  "hub_skill_rate",
  "hub_skill_find",
  "hub_skill_sync",
  "hub_skill_forge",
  "hub_skill_list",
  "hub_skill_doctor"
] as const;

const ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["hub_get_skill", "hub_skill_get"],
  ["hub_find_skill", "hub_skill_find"],
  ["hub_use_skill", "hub_skill"],
  ["hub_list_skills", "hub_skill_list"],
  ["hub_propose_skill", "hub_skill_save"],
  ["hub_add_skill", "hub_skill_save"],
  ["hub_evaluate_skill_forge", "hub_skill_forge"],
  ["hub_plan_skill_sync", "hub_skill_sync"],
  ["hub_apply_skill_sync", "hub_skill_sync"]
];

// Assembled at runtime: the repo's own secret-detection hook refuses to write a
// file that CONTAINS a credential-shaped literal, even an obviously fake one, so
// the fixture is composed from parts that are harmless on their own.
const FAKE_CREDENTIAL_VALUE = ["sk", "FAKE_TEST_ONLY", "x".repeat(24)].join("-");

afterAll(() => {
  rmSync(REPO_ROOT, { recursive: true, force: true });
});

type ToolResponse = { content: Array<{ text: string }>; _deprecated?: Record<string, unknown> };

function payloadOf<T>(response: unknown): T {
  return JSON.parse((response as ToolResponse).content[0]!.text) as T;
}

/** Dispatch through the REAL dispatcher — the only path that resolves aliases. */
async function dispatch<T>(name: string, input: Record<string, unknown>): Promise<{ raw: ToolResponse; payload: T }> {
  const raw = await dispatchActiveToolCall(name, input) as ToolResponse;
  return { raw, payload: payloadOf<T>(raw) };
}

function scannedSkill(slug: string) {
  return {
    surface: "claude-code" as const,
    name: slug.replace(/-/g, " "),
    slug,
    description: "A scanned local skill used by the sync contract test.",
    triggerReason: "Exercise the collapsed sync verb.",
    rawBody: `# ${slug}\n\nScanned body.`,
    realpath: `/tmp/${slug}/SKILL.md`,
    sourcePath: `~/.claude/skills/${slug}/SKILL.md`,
    bodySha: "sha-body",
    contentSha: "sha-content",
    dedupeKey: slug,
    metadata: {},
    findings: []
  };
}

describe("bootstrap exposure of the load verb", () => {
  it("puts hub_skill — and only hub_skill — in the eager set", () => {
    expect(BOOTSTRAP_TOOLS.has("hub_skill")).toBe(true);
    expect(BOOTSTRAP_TOOLS.size).toBe(12);
    for (const name of CANONICAL_VERBS.filter((verb) => verb !== "hub_skill")) {
      expect(BOOTSTRAP_TOOLS.has(name), `${name} must stay deferred`).toBe(false);
    }
  });

  it("imports the skills domain module before connect so the eager tool exists", () => {
    expect([...BOOTSTRAP_DOMAINS]).toContain("skills");
  });

  it("serves a cold caller that never called hub_load_tools", async () => {
    expect(toolLoader.isLoaded("hub_skill")).toBe(true);
    const { payload } = await dispatch<{ found: boolean; skill?: { id: string } }>("hub_skill", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId: "session_cold_client"
    });
    expect(payload.found).toBe(true);
    expect(payload.skill?.id).toBe("skill_serai_agent_bootstrap");
  });

  it("auto-loads the skills domain for a hub_call to a deferred skill verb", async () => {
    const { payload } = await dispatch<{ skills: unknown[] }>("hub_call", {
      ...SCOPE,
      tool: "hub_skill_find",
      input: { ...SCOPE, query: "bootstrap" }
    });
    expect(Array.isArray(payload.skills)).toBe(true);
    expect(toolLoader.isLoaded("hub_skill_find")).toBe(true);
  });
});

describe("canonical hub_skill* verb registration", () => {
  it.each(CANONICAL_VERBS)("registers %s with the loader and the skills domain", (name) => {
    expect(toolLoader.getEntry(name), `${name} is not registered`).toBeDefined();
    expect(HUB_TOOL_DOMAIN_MAP[name]).toBe("skills");
  });

  it("keeps the nine canonical descriptions inside the 1,200-character budget", () => {
    const total = CANONICAL_VERBS.reduce((sum, name) => sum + (toolLoader.getEntry(name)?.description.length ?? 0), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(1_200);
  });

  it("names the CLI twin in the load verb's description so the mapping is discoverable", () => {
    expect(toolLoader.getEntry("hub_skill")?.description).toContain("hub skill");
  });

  it("leaves the eleven admin/checkpoint tools unrenamed", () => {
    for (const name of [
      "hub_record_skill_application",
      "hub_run_skill_forge_aggregation",
      "hub_dismiss_forge_recommendation",
      "hub_record_skill_forge_feedback",
      "hub_validate_skill_package",
      "hub_install_skill",
      "hub_plan_skill_curation",
      "hub_list_skill_improvements",
      "hub_resolve_skill_improvement",
      "hub_record_skill_contribution",
      "hub_merge_skills"
    ]) {
      expect(toolLoader.getEntry(name), `${name} must stay registered under its own name`).toBeDefined();
      expect(HUB_TOOL_DOMAIN_MAP[name]).toBe("skills");
    }
  });

  const TWINS: ReadonlyArray<readonly [string, string]> = [
    ["hub_skill", "hub_use_skill"],
    ["hub_skill_get", "hub_get_skill"],
    ["hub_skill_find", "hub_find_skill"],
    ["hub_skill_list", "hub_list_skills"],
    ["hub_skill_forge", "hub_evaluate_skill_forge"],
    // Both new verbs append a hash-chained receipt, so they need the receipts facet
    // the plain read diet does not select.
    ["hub_skill_rate", "hub_record_skill_application"],
    ["hub_skill_doctor", "hub_record_skill_application"]
  ];

  it.each(TWINS)("declares %s's audited hydration twin as %s", (verb, twin) => {
    expect(hydrationTwinForTool(verb)).toBe(twin);
  });

  it.each(TWINS)("never LOSES a facet the old name had: %s ⊇ %s", (verb, twin) => {
    // The rename may not narrow hydration. Core now names every one of these verbs
    // directly, so its own entry must be a SUPERSET of the twin's audited diet.
    const own = hydrationSectionsForMcpTool(verb, {});
    const inherited = hydrationSectionsForMcpTool(twin, {});
    expect(own, `core has no hydration entry for ${verb}`).toBeDefined();
    expect(inherited, `core has no hydration entry for ${twin}`).toBeDefined();
    for (const facet of inherited!) {
      expect(own, `${verb} dropped the ${facet} facet ${twin} declared`).toContain(facet);
    }
  });

  it.each(TWINS)("retires the twin for %s once core names the verb itself", (verb) => {
    // A twin is a FALLBACK, not an override: it must not shadow a canonical core entry,
    // or a future core fix would land with nothing failing.
    expect(hydrationNameForTool(verb)).toBe(verb);
  });

  it("refuses a hydration twin that is not in the audited allowlist", () => {
    expect(() => registerTool(
      "hub_skill_not_a_real_verb",
      "test-only",
      {},
      async () => ({ content: [] }),
      { hydrationTwin: "hub_invoke_tool" }
    )).toThrow(/may not hydrate as hub_invoke_tool/);
    expect(toolLoader.getEntry("hub_skill_not_a_real_verb")).toBeUndefined();
  });

  it("refuses registration options alongside aliasOf, instead of dropping them", () => {
    expect(() => registerTool(
      "hub_skill_alias_with_options",
      "test-only",
      {},
      async () => ({ content: [] }),
      { aliasOf: "hub_skill", strictInput: true }
    )).toThrow(/cannot carry registration options/);
    expect(canonicalToolName("hub_skill_alias_with_options")).toBe("hub_skill_alias_with_options");
  });
});

describe("hydration diets the skills verbs actually receive", () => {
  it("gives hub_skill_rate the facet that carries hook events", () => {
    // MAJOR-1 regression pin. The verdict's causal gate reads dataset.hookEvents via
    // collectSessionLoadedSkillSlugs; hook_events lives in the `host` facet, and neither
    // the per-domain fallback nor the twin's diet selects it. Without `host` the Supabase
    // backend skips the read and every helped/misled verdict silently degrades to a
    // non-promotable self-report — a plumbing failure wearing a verdict's clothes.
    const diet = mcpToolRefreshSections("hub_skill_rate");
    expect(diet).toContain("host");
    // and it still carries everything the write itself needs
    for (const facet of ["kernel", "skills", "skillUsage", "resourceAudience", "receipts"]) {
      expect(diet).toContain(facet);
    }
  });

  it("gives hub_skill_doctor the live tool catalog and the receipts it writes", () => {
    const diet = mcpToolRefreshSections("hub_skill_doctor");
    expect(diet).toContain("capabilities");
    expect(diet).toContain("receipts");
  });

  it("keeps the read verbs on the audited narrow read diet", () => {
    for (const verb of ["hub_skill", "hub_skill_get", "hub_skill_find", "hub_skill_list"]) {
      expect(mcpToolRefreshSections(verb), verb).toEqual(["kernel", "skills", "skillUsage", "resourceAudience"]);
    }
  });

  it("keeps hub_skill_forge on the bounded Skill-Forge observation window", () => {
    expect(mcpToolRefreshSections("hub_skill_forge")).toContain("skillForgeObservationWindow");
    expect(mcpToolRefreshSections("hub_skill_forge")).not.toContain("skillForgeObservations");
  });

  it("leaves the governed write verbs on their twins' broad per-domain diet", () => {
    // hub_skill_save / hub_skill_sync deliberately have NO core entry: their wrapper needs
    // the broad skills-domain diet the governed invocation reads.
    expect(hydrationSectionsForMcpTool("hub_skill_save", {})).toBeUndefined();
    expect(hydrationSectionsForMcpTool("hub_skill_sync", {})).toBeUndefined();
    expect(mcpToolRefreshSections("hub_skill_save")).toContain("capabilities");
  });
});

describe("one-release tool aliases", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  it("registers exactly the nine renamed skills names as aliases", () => {
    // Scoped to this lane's names on purpose: the registry is process-global, so a global
    // equality would break the moment any other domain registers its first alias.
    const skillAliases = deprecatedToolAliasNames()
      .filter((alias) => alias.includes("skill"));
    expect(skillAliases).toEqual([...ALIASES.map(([alias]) => alias)].sort());
  });

  it("holds the registered-union-aliases invariant from the REGISTRY, not a source regex", () => {
    // The authoritative form of server.test.ts's source-level check: it cannot be escaped
    // by a spelling, because it reads the live registry every alias must pass through.
    const aliases = deprecatedToolAliasNames();
    expect(aliases.length).toBeGreaterThan(0);
    for (const alias of aliases) {
      const target = deprecatedToolAliasFor(alias);
      expect(target, `${alias} is listed but unresolvable`).toBeDefined();
      expect(toolLoader.getEntry(target!.canonical), `${alias} targets unregistered ${target!.canonical}`)
        .toBeDefined();
      expect(toolLoader.getEntry(alias), `${alias} must not also be a registered tool`).toBeUndefined();
      expect(Object.hasOwn(HUB_TOOL_DOMAIN_MAP, alias)).toBe(false);
      expect(target!.removeAfter.trim().length).toBeGreaterThan(0);
    }
    // and every alias the skills module declares in SOURCE is in that registry
    for (const [alias] of ALIASES) expect(aliases).toContain(alias);
  });

  it("refuses an alias that would shadow a registered tool", () => {
    // Alias resolution runs before every entry lookup, so this would make a real tool
    // permanently unreachable under its own name.
    expect(() => registerToolAlias("hub_skill_get", "hub_skill"))
      .toThrow(/shadows a registered tool/);
    expect(() => registerToolAlias("hub_skill", "hub_skill_get"))
      .toThrow(/shadows a registered tool/);
    // the registry is unchanged by the refusals
    expect(canonicalToolName("hub_skill_get")).toBe("hub_skill_get");
    expect(canonicalToolName("hub_skill")).toBe("hub_skill");
  });

  it.each(ALIASES)("resolves %s to %s without registering it", (alias, canonical) => {
    expect(canonicalToolName(alias)).toBe(canonical);
    expect(deprecatedToolAliasFor(alias)?.removeAfter).toBe(DEPRECATED_TOOL_ALIAS_REMOVE_AFTER);
    // No loader entry, no domain entry, no published definition: the alias exists
    // only inside the dispatcher.
    expect(toolLoader.getEntry(alias), `${alias} must not be registered`).toBeUndefined();
    expect(Object.hasOwn(HUB_TOOL_DOMAIN_MAP, alias)).toBe(false);
    expect(getPublishedToolDefinition(alias)).toBeUndefined();
  });

  it("leaves a canonical name resolving to itself", () => {
    expect(canonicalToolName("hub_skill_get")).toBe("hub_skill_get");
    expect(deprecatedToolAliasFor("hub_skill_get")).toBeUndefined();
  });

  it("dispatches a read alias to its canonical and stamps the deprecation notice", async () => {
    const { raw, payload } = await dispatch<{ skills: Array<{ slug: string }>; total: number; _deprecated?: Record<string, unknown> }>(
      "hub_list_skills",
      { ...SCOPE, limit: 1 }
    );
    expect(payload.skills.length).toBeGreaterThan(0);
    expect(payload.skills).toHaveLength(1);
    expect(payload.total).toBeGreaterThanOrEqual(payload.skills.length);
    // BOTH channels carry it: the sibling field and the JSON text the agent reads.
    const notice = { alias: "hub_list_skills", use: "hub_skill_list", removeAfter: DEPRECATED_TOOL_ALIAS_REMOVE_AFTER };
    expect(raw._deprecated).toEqual(notice);
    expect(payload._deprecated).toEqual(notice);
  });

  it("never stamps a deprecation notice on a canonical call", async () => {
    const { raw, payload } = await dispatch<{ skills: unknown[]; _deprecated?: unknown }>("hub_skill_list", { ...SCOPE });
    expect(raw._deprecated).toBeUndefined();
    expect(payload._deprecated).toBeUndefined();
    expect(Array.isArray(payload.skills)).toBe(true);
  });

  it("dispatches the load alias through the canonical load path, checkpoint included", async () => {
    const { raw, payload } = await dispatch<{
      found: boolean;
      skill?: { id: string };
      attributionEvents: SkillAttributionEvent[];
    }>("hub_use_skill", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId: "session_alias_load"
    });
    expect(payload.found).toBe(true);
    expect(payload.skill?.id).toBe("skill_serai_agent_bootstrap");
    expect(payload.attributionEvents.length).toBeGreaterThan(0);
    // The durable load row keeps the persisted enum value, not the new verb name.
    expect(payload.attributionEvents[0]?.sourceKind).toBe("hub_use_skill");
    expect(raw._deprecated).toMatchObject({ alias: "hub_use_skill", use: "hub_skill" });
  });

  it("imposes dryRun on the plan alias so a plan verb can never apply", async () => {
    const { payload } = await dispatch<{ dryRun: boolean; plan: Record<string, unknown>; decision?: string }>(
      "hub_plan_skill_sync",
      {
        ...SCOPE,
        scannedSkills: [scannedSkill("alias-plan-only")],
        // An explicit dryRun:false must NOT win over the alias identity.
        dryRun: false
      }
    );
    expect(payload.dryRun).toBe(true);
    expect(payload.plan).toBeDefined();
    // A plan is in-process and ungoverned: no governed decision means nothing was applied.
    expect(payload.decision).toBeUndefined();
  });

  it("routes the apply alias to the governed sync path", async () => {
    const { payload } = await dispatch<{ decision?: string; dryRun?: boolean }>("hub_apply_skill_sync", {
      ...SCOPE,
      scannedSkills: [scannedSkill("alias-apply-route")]
    });
    // Governed: the catalog row decides (approval gate or execution), and the reply
    // is never the local dry-run plan shape.
    expect(payload.dryRun).toBeUndefined();
    expect(payload.decision).toBeDefined();
  });

  it("dispatches an alias through hub_call as well as tools/call", async () => {
    const { payload } = await dispatch<{ skills: unknown[]; _deprecated?: Record<string, unknown> }>("hub_call", {
      ...SCOPE,
      tool: "hub_find_skill",
      input: { ...SCOPE, query: "serai" }
    });
    expect(Array.isArray(payload.skills)).toBe(true);
    expect(payload._deprecated).toMatchObject({ alias: "hub_find_skill", use: "hub_skill_find" });
  });
});

describe("hub_skill load and ranked fallback", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  it("loads an exact slug and mints one load checkpoint", async () => {
    const { payload } = await dispatch<{
      found: boolean;
      skill?: { id: string };
      attributionEvents: SkillAttributionEvent[];
    }>("hub_skill", { ...SCOPE, slug: "serai-agent-bootstrap", sessionId: "session_slug_load" });
    expect(payload.found).toBe(true);
    expect(payload.skill?.id).toBe("skill_serai_agent_bootstrap");
    expect(payload.attributionEvents).toHaveLength(1);
  });

  it("returns the query's ranked list and the next call when the named slug does not exist", async () => {
    const { payload } = await dispatch<{
      found: boolean;
      matches: Array<{ slug: string }>;
      next?: { tool: string; arguments: { slug: string } };
    }>("hub_skill", {
      ...SCOPE,
      slug: "no-such-skill-anywhere",
      query: "bootstrap",
      sessionId: "session_ranked"
    });
    expect(payload.found).toBe(false);
    expect(payload.matches.length).toBeGreaterThan(0);
    expect(payload.next?.tool).toBe("hub_skill");
    expect(payload.next?.arguments.slug).toBe(payload.matches[0]!.slug);
  });

  it("never serves a different skill for an unknown exact slug", async () => {
    const { payload } = await dispatch<{ found: boolean; skill?: unknown }>("hub_skill", {
      ...SCOPE,
      slug: "no-such-skill-anywhere",
      sessionId: "session_unknown_slug"
    });
    expect(payload.found).toBe(false);
    expect(payload.skill).toBeUndefined();
  });

  it("requires at least one identity", async () => {
    await expect(dispatch("hub_skill", { ...SCOPE })).rejects.toThrow(/hub_skill requires slug, skillId or query\./);
  });
});

describe("hub_skill_get", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  it("reads a body by slug", async () => {
    const { payload } = await dispatch<{ found: boolean; skill?: { id: string; body: string } }>("hub_skill_get", {
      ...SCOPE,
      slug: "serai-agent-bootstrap",
      sessionId: "session_get_slug"
    });
    expect(payload.found).toBe(true);
    expect(payload.skill?.body.length).toBeGreaterThan(0);
  });

  it("requires slug or skillId", async () => {
    await expect(dispatch("hub_skill_get", { ...SCOPE })).rejects.toThrow(/hub_skill_get requires slug or skillId\./);
  });
});

describe("hub_skill_save", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  type GovernedSave = {
    decision: string;
    reason?: string;
    approval?: { id: string };
    saved?: boolean;
    error?: { message?: string };
    mode?: string;
    candidate?: { id: string; name: string; status: string; draftContent?: string; evidence?: Record<string, unknown> };
    requiredPermission?: string;
  };

  async function save(input: Record<string, unknown>, toolName = "hub_skill_save"): Promise<GovernedSave> {
    const gated = await dispatch<GovernedSave>(toolName, input);
    if (gated.payload.decision !== "needs_approval") return gated.payload;
    const approvalId = gated.payload.approval?.id;
    if (!approvalId) throw new Error("missing generated approval request");
    runtimeStore.decideApproval({
      ...SCOPE,
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve W2 skill save contract test",
      ownerOverride: true
    });
    const executed = await dispatch<GovernedSave>(toolName, { ...input, approvalId });
    return executed.payload;
  }

  it("saves an authored body under a slug-derived name", async () => {
    const slug = "w2b-save-happy-path";
    const result = await save({
      ...SCOPE,
      slug,
      description: "Record the W2 save contract so the verb has a live candidate.",
      triggerReason: "Exercise hub_skill_save end to end.",
      content: `# ${slug}\n\nSave the body through the governed route.`,
      sessionId: "session_save_happy"
    });
    expect(result.decision).toBe("executed");
    expect(result.candidate?.name).toBeDefined();
    // slug -> name -> slug round-trips, so the agent-facing identity is stable.
    expect(slugifySkillName(result.candidate!.name)).toBe(slug);
    // A staged candidate, never an auto-activated skill.
    expect(result.candidate?.status).toBe("candidate");
  });

  it.each([
    ["missing", {}],
    ["empty", { content: "" }],
    ["whitespace", { content: " \n\t " }],
    ["blank legacy carrier", { evidence: { draftContent: "  " } }]
  ])("refuses a %s body before writing a candidate", async (_label, bodyInput) => {
    const before = runtimeStore.snapshot().skills.length;
    await expect(dispatch("hub_skill_save", {
      ...SCOPE,
      slug: "w2b-save-bodyless",
      description: "A save requires authored bytes.",
      triggerReason: "Exercise the closed body requirement.",
      sessionId: "session_save_bodyless",
      ...bodyInput
    })).rejects.toThrow(new Error(HUB_SKILL_SAVE_EMPTY_BODY_ERROR));
    expect(runtimeStore.snapshot().skills).toHaveLength(before);
  });

  it.each(["hub_propose_skill", "hub_add_skill"])("refuses a body-less save through the %s alias too", async (alias) => {
    const before = runtimeStore.snapshot().skills.length;
    await expect(dispatch(alias, {
      ...SCOPE,
      name: "W2b alias bodyless",
      description: "An alias is the same verb.",
      triggerReason: "Exercise the closed body requirement on the alias.",
      sessionId: "session_save_bodyless_alias"
    })).rejects.toThrow(new Error(HUB_SKILL_SAVE_EMPTY_BODY_ERROR));
    expect(runtimeStore.snapshot().skills).toHaveLength(before);
  });

  it("answers the refusal in static text the agent actually receives", () => {
    // A thrown message that is not on the MCP sanitizer's public allowlist reaches the agent as the
    // generic "check server logs" line, and the reason for the refusal would be lost.
    expect(HUB_SKILL_SAVE_EMPTY_BODY_ERROR).toContain("empty_body");
    expect(HUB_SKILL_SAVE_EMPTY_BODY_ERROR).toContain("hub.propose_skill");
    const sanitized = sanitizeMcpErrorForAgent(new Error(HUB_SKILL_SAVE_EMPTY_BODY_ERROR));
    expect(sanitized).not.toBe(GENERIC_MCP_TOOL_ERROR);
    expect(sanitized).toBe(HUB_SKILL_SAVE_EMPTY_BODY_ERROR);
    // The bare code alone would not have survived.
    expect(sanitizeMcpErrorForAgent(new Error("empty_body"))).toBe(GENERIC_MCP_TOOL_ERROR);
  });

  it("asks for the slug before it judges the body", async () => {
    await expect(dispatch("hub_skill_save", { ...SCOPE, description: "d", triggerReason: "t" }))
      .rejects.toThrow(/hub_skill_save requires slug or name\./);
  });

  it("still lands a body-less proposal through the governed hub.propose_skill route it names", async () => {
    await ensureDomainModule("invocations");
    toolLoader.loadDomain("invocations");
    const input = {
      ...SCOPE,
      surface: "mcp",
      sessionId: "session_propose_bodyless",
      toolName: "hub.propose_skill",
      toolInput: {
        name: "W2b bodyless proposal",
        description: "A proposal without authored bytes stays a governed candidate.",
        triggerReason: "Exercise the route hub_skill_save points a body-less caller at."
      }
    };
    let result = (await dispatch<GovernedSave>("hub_invoke_tool", input)).payload;
    if (result.decision === "needs_approval") {
      const approvalId = result.approval?.id;
      if (!approvalId) throw new Error("missing generated approval request");
      runtimeStore.decideApproval({
        ...SCOPE,
        approvalId,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: "approve the body-less proposal contract test",
        ownerOverride: true
      });
      result = (await dispatch<GovernedSave>("hub_invoke_tool", { ...input, approvalId })).payload;
    }
    try {
      expect(result.decision).toBe("executed");
      const stored = runtimeStore.snapshot().skills.find((skill) => skill.name === "W2b bodyless proposal");
      expect(stored?.status).toBe("candidate");
      expect(stored?.draftContent ?? "").toBe("");
    } finally {
      // Leave the shared catalog as it was: a stray candidate changes the similarity ladder the
      // later saves in this file run against.
      const dataset = runtimeStore.snapshot();
      dataset.skills = dataset.skills.filter((skill) => skill.name !== "W2b bodyless proposal");
    }
  });

  it("saves a legacy evidence body through the compatibility alias rather than staging it as bodyless", async () => {
    const authored = "# Legacy transport carrier\n\nInspect the local build output.";
    const result = await save({
      ...SCOPE,
      name: "Legacy transport carrier",
      description: "The legacy evidence body follows the authored save lifecycle.",
      triggerReason: "Exercise the proposal alias with authored bytes.",
      evidence: { draftContent: authored, bodyless: true },
      sessionId: "session_save_legacy_evidence"
    }, "hub_propose_skill");

    expect(result.decision).toBe("executed");
    expect(result.saved).toBe(true);
    expect(result.mode).toBe("created");
    expect(result.candidate?.draftContent).toBe(authored);
    expect(result.candidate?.evidence?.bodyless).toBe(false);
    expect(result.candidate?.status).toBe("candidate");
  });

  it("rejects the checked-in over-budget vertical pack through hub_propose_skill dispatch", async () => {
    const body = await readFile(resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../packages/core/test/fixtures/vertical-skill-packs/over-budget-bundle/SKILL.md"
    ), "utf8");
    const before = runtimeStore.snapshot().skills.length;
    const payload = await save({
      ...SCOPE,
      name: "Over Budget Vertical Pack",
      description: "Exercise the checked-in portable pack through MCP dispatch.",
      triggerReason: "Pin the authoring budget at the compatibility tool boundary.",
      content: body,
      sessionId: "session_over_budget_vertical_pack"
    }, "hub_propose_skill");

    expect(payload.decision).toBe("executed");
    expect(payload.saved).toBe(false);
    expect(payload.error?.message).toMatch(/exceeds the 5000-token body budget/);
    expect(runtimeStore.snapshot().skills).toHaveLength(before);
  });

  it("keeps explicit empty content ahead of a legacy evidence body and refuses it", async () => {
    const before = runtimeStore.snapshot().skills.length;
    await expect(dispatch("hub_skill_save", {
      ...SCOPE,
      slug: "blank-empty-carrier",
      description: "A blank first-class body overrides legacy evidence.",
      triggerReason: "Exercise blank body precedence.",
      content: "",
      evidence: { draftContent: "# Legacy body\n\nDo not save these instructions.", bodyless: false },
      sessionId: "session_empty_override"
    })).rejects.toThrow(new Error(HUB_SKILL_SAVE_EMPTY_BODY_ERROR));
    expect(runtimeStore.snapshot().skills).toHaveLength(before);
  });

  it("refuses a body that carries a secret-shaped value", async () => {
    const slug = "w2b-save-secret-refusal";
    const before = runtimeStore.snapshot().skills.length;
    // Deliberately NOT through save(): the refusal happens BEFORE the approval gate, so
    // a helper that waits for needs_approval would hide it.
    const { payload } = await dispatch<GovernedSave>("hub_skill_save", {
      ...SCOPE,
      slug,
      description: "A body with a credential in it must not become a candidate.",
      triggerReason: "Exercise the secret refusal path.",
      content: `# ${slug}\n\nexport SERAI_TOKEN=${FAKE_CREDENTIAL_VALUE}\n`,
      sessionId: "session_save_secret"
    });
    // The governed inspector's critical finding hits the Cedar forbid rule
    // (default.tool.execute.inspector_block) ahead of execution: blocked, no approval
    // offered, no candidate, nothing written. The control is the happy path above,
    // whose only difference is the body.
    expect(payload.decision).toBe("blocked");
    expect(payload.reason).toMatch(/denied by the Cedar policy bundle/);
    expect(payload.approval).toBeUndefined();
    expect(payload.candidate).toBeUndefined();
    expect(runtimeStore.snapshot().skills.length).toBe(before);
  });

  it("requires a slug or a name", async () => {
    await expect(dispatch("hub_skill_save", { ...SCOPE, description: "d", triggerReason: "t", content: "# Body" }))
      .rejects.toThrow(/hub_skill_save requires slug or name\./);
    // Whitespace is not a slug either.
    await expect(dispatch("hub_skill_save", { ...SCOPE, slug: "   ", description: "d", triggerReason: "t", content: "# Body" }))
      .rejects.toThrow(/hub_skill_save requires slug or name\./);
  });

  it("requires a description on the first save of an unknown slug", async () => {
    await expect(dispatch("hub_skill_save", { ...SCOPE, slug: "w2b-never-seen-slug", triggerReason: "t", content: "# Body" }))
      .rejects.toThrow(/hub_skill_save requires description: no readable skill "w2b-never-seen-slug" exists/);
  });

  it("requires a triggerReason on the first save of an unknown slug", async () => {
    await expect(dispatch("hub_skill_save", { ...SCOPE, slug: "w2b-never-seen-slug", description: "d", content: "# Body" }))
      .rejects.toThrow(/hub_skill_save requires triggerReason: no readable skill "w2b-never-seen-slug" exists/);
  });

  it("inherits description and triggerReason from the stored skill on a re-save", async () => {
    // The invariant: a re-save of a known slug is NOT rejected for missing metadata.
    const result = await save({
      ...SCOPE,
      slug: "serai-agent-bootstrap",
      content: "# Serai Agent Bootstrap\n\nRe-saved body for the inheritance contract.",
      dedupDecision: "update-existing",
      acknowledgedSimilarSkillIds: ["skill_serai_agent_bootstrap"],
      sessionId: "session_save_inherit"
    });
    expect(result.decision).not.toBe("failed");
  });
});

describe("hub_skill_rate", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  const ratedSlug = "w2b-rate-target";
  const ratedId = "skill_w2b_rate_target";

  beforeEach(() => {
    runtimeStore.appendSkillCandidate(createSkillCandidate({
      id: ratedId,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "W2b rate target",
      description: "A skill that exists so a verdict can be recorded against it.",
      triggerReason: "Exercise hub_skill_rate.",
      draftContent: "# W2b rate target\n\nBody.",
      status: "active"
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    const dataset = runtimeStore.snapshot();
    dataset.skills = dataset.skills.filter((skill) => skill.id !== ratedId);
    dataset.skillUsage = dataset.skillUsage.filter((row: SkillUsageRecord) => row.skillId !== ratedId);
    dataset.skillOutcomeEvents = dataset.skillOutcomeEvents
      .filter((event: SkillOutcomeEvent) => event.skillId !== ratedId);
    dataset.skillForgeObservations = dataset.skillForgeObservations
      .filter((observation) => observation.metadata?.ratedSlug !== ratedSlug);
  });

  it("records a self-reported verdict for the named session", async () => {
    // The generated outcome-event id is (skillId, timestamp, index): a fixed, distinct
    // clock per test keeps two verdicts for one skill from colliding on it.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T04:00:00.000Z"));
    const { payload } = await dispatch<{
      recorded: boolean;
      outcomeEvents: SkillOutcomeEvent[];
      attributionEvents: SkillAttributionEvent[];
      observations: SkillForgeObservation[];
      receipt: { toolName: string };
    }>("hub_skill_rate", {
      ...SCOPE,
      slug: ratedSlug,
      outcome: "misled",
      why: "The body named a verb this repo does not have.",
      sessionId: "session_rate_recorded"
    });
    expect(payload.recorded).toBe(true);
    expect(payload.outcomeEvents).toHaveLength(1);
    expect(payload.outcomeEvents[0]).toMatchObject({
      skillId: ratedId,
      outcome: "misled",
      inferred: false,
      sessionId: "session_rate_recorded"
    });
    expect(payload.receipt.toolName).toBe("hub_skill_rate");
    expect(payload.observations).toHaveLength(1);
    expect(runtimeStore.snapshot().skillForgeObservations).toContainEqual(payload.observations[0]);
    const usage = runtimeStore.snapshot().skillUsage
      .find((row: SkillUsageRecord) => row.skillId === ratedId);
    expect(usage?.outcomes?.misled).toBe(1);
  });

  it("labels every row it writes as an explicit rating on the v2 evidence model (DEC0924-C-NEW-2)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T04:30:00.000Z"));
    const { payload } = await dispatch<{ recorded: boolean; attributionEvents: SkillAttributionEvent[] }>("hub_skill_rate", {
      ...SCOPE,
      slug: ratedSlug,
      outcome: "stale",
      why: "The body names a verb that moved.",
      sessionId: "session_rate_labeled"
    });
    expect(payload.recorded).toBe(true);
    const outcome = payload.attributionEvents.find((event) => event.eventKind === "verified_outcome");
    expect(outcome?.metadata).toMatchObject({ evidenceKind: "explicit_rating", evidenceModel: "v2", outcome: "stale" });
    for (const event of payload.attributionEvents) expect(event.metadata?.evidenceKind).toBe("explicit_rating");
    const dataset = runtimeStore.snapshot();
    dataset.skillAttributionEvents = dataset.skillAttributionEvents.filter((event) => event.skillId !== ratedId);
  });

  it("emits the causal load+application pair when the session really loaded the skill", async () => {
    // MAJOR-1's positive half, under the EXACT facet set the tool receives: the session's
    // load is a hook event (metadata.loadedSkillNames), which only reaches the dataset
    // when the diet declares `host`.
    expect(mcpToolRefreshSections("hub_skill_rate")).toContain("host");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T06:00:00.000Z"));
    const sessionId = "session_rate_loaded";
    const loadEvent: HookEventRecord = {
      id: "hook_w2b_rate_loaded",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: SCOPE.actorId,
      surface: "mcp",
      sessionId,
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "record the session load that the verdict corrects",
      createdAt: "2026-09-12T05:59:00.000Z",
      metadata: { loadedSkillNames: ["W2b rate target"] }
    };
    runtimeStore.appendHookEvent(loadEvent);
    try {
      const { payload } = await dispatch<{
        recorded: boolean;
        attributionEvents: SkillAttributionEvent[];
      }>("hub_skill_rate", {
        ...SCOPE,
        slug: ratedSlug,
        outcome: "helped",
        why: "It named the exact verb sequence this task needed.",
        sessionId
      });
      expect(payload.recorded).toBe(true);
      const kinds = payload.attributionEvents.map((event) => event.eventKind);
      // load -> application -> verdict: the causal checkpoint an explicit rating earns.
      expect(kinds).toContain("load");
      expect(kinds).toContain("application");
      expect(kinds).toContain("verified_outcome");
      const application = payload.attributionEvents.find((event) => event.eventKind === "application");
      expect(application?.metadata).toMatchObject({ evidenceModel: "v2", outcome: "helped" });
      expect(application?.sessionId).toBe(sessionId);
      // and every row is durable, not just returned
      const persisted = runtimeStore.snapshot().skillAttributionEvents
        .filter((event) => payload.attributionEvents.some((returned) => returned.id === event.id));
      expect(persisted).toHaveLength(payload.attributionEvents.length);
    } finally {
      const dataset = runtimeStore.snapshot();
      dataset.hookEvents = dataset.hookEvents.filter((event) => event.id !== loadEvent.id);
      dataset.skillAttributionEvents = dataset.skillAttributionEvents
        .filter((event) => event.skillId !== ratedId);
    }
  });

  it("emits no causal application pair when the skill was never loaded this session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T05:00:00.000Z"));
    const { payload } = await dispatch<{ attributionEvents: SkillAttributionEvent[] }>("hub_skill_rate", {
      ...SCOPE,
      slug: ratedSlug,
      outcome: "helped",
      sessionId: "session_rate_unloaded"
    });
    // Fail closed: "helped" without an observed load is ONE self-report and nothing
    // else — no load row, no application row, so it can never feed the promotion gate.
    expect(payload.attributionEvents).toHaveLength(1);
    expect(payload.attributionEvents[0]).toMatchObject({
      eventKind: "verified_outcome",
      evidenceClass: "self_report",
      sourceKind: "self_report"
    });
    expect(payload.attributionEvents.map((event) => event.eventKind)).not.toContain("load");
    expect(payload.attributionEvents.map((event) => event.eventKind)).not.toContain("application");
  });

  it("requires a session id on a transport that tracks none", async () => {
    await expect(dispatch("hub_skill_rate", { ...SCOPE, slug: ratedSlug, outcome: "stale" }))
      .rejects.toThrow(/hub_skill_rate requires sessionId: this transport tracks no session of its own\./);
  });

  it("reports an unknown slug instead of inventing a verdict", async () => {
    const { payload } = await dispatch<{ recorded: boolean; reason: string }>("hub_skill_rate", {
      ...SCOPE,
      slug: "w2b-no-such-skill",
      outcome: "stale",
      sessionId: "session_rate_unknown"
    });
    expect(payload.recorded).toBe(false);
    expect(payload.reason).toContain("w2b-no-such-skill");
  });

  it("rejects an outcome outside the four verdicts", async () => {
    const receiptsBefore = runtimeStore.snapshot().receipts.length;
    const { raw, payload } = await dispatch<{
      error: string;
      requestedTool: string;
      rejectedFields: Array<{ field: string; code: string; message: string }>;
    }>("hub_skill_rate", {
      ...SCOPE,
      slug: ratedSlug,
      outcome: "amazing",
      sessionId: "session_rate_bad_enum"
    });
    // The verdict is refused at the schema boundary as a structured, field-named result — the
    // handler never runs, so nothing is rated and no receipt is minted.
    expect((raw as { isError?: boolean }).isError).toBe(true);
    expect(payload).toMatchObject({ error: "invalid_tool_input", requestedTool: "hub_skill_rate" });
    expect(payload.rejectedFields).toEqual([{
      field: "outcome",
      code: "invalid_value",
      message: 'Field "outcome" has an unsupported value for hub_skill_rate; expected one of: helped, neutral, misled, stale.'
    }]);
    expect(raw.content[0]!.text).not.toContain("amazing");
    expect(runtimeStore.snapshot().receipts).toHaveLength(receiptsBefore);
  });
});

describe("hub_skill_forge", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  type ForgeResponse = { decision?: unknown; approval?: { id: string } };

  /** Run the verb through the approval gate and return the DURABLE closeout rows. */
  async function forge(input: Record<string, unknown>): Promise<{
    action?: string;
    reason?: string;
    receiptMetadata?: Record<string, unknown>;
  }> {
    let payload = (await dispatch<ForgeResponse>("hub_skill_forge", input)).payload;
    if (payload.decision === "needs_approval") {
      const approvalId = payload.approval?.id;
      if (!approvalId) throw new Error("missing generated approval request");
      runtimeStore.decideApproval({
        ...SCOPE,
        approvalId,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: "approve W2 forge closeout test",
        ownerOverride: true
      });
      payload = (await dispatch<ForgeResponse>("hub_skill_forge", { ...input, approvalId })).payload;
    }
    // The governed envelope overwrites any output field named `decision`/`reason`/
    // `receipt` with its own (server-context invokeGovernedMcpTool), so the
    // evaluation's verdict object never reaches the wire — the durable rows are the
    // honest evidence that the closeout was RECORDED.
    expect(payload.decision).toBe("executed");
    const snapshot = runtimeStore.snapshot();
    const action = [...snapshot.forgeActionEvents]
      .reverse()
      .find((event) => event.sessionId === input.sessionId);
    const receipt = [...snapshot.receipts]
      .reverse()
      .find((row) => row.sessionId === input.sessionId && String(row.toolName).includes("skill_forge"));
    return {
      action: action?.actionKind,
      reason: action?.reason,
      receiptMetadata: receipt?.metadata as Record<string, unknown> | undefined
    };
  }

  it("records the caller's own no-skill verdict verbatim (SKR-30)", async () => {
    const reason = "Reviewed three receipts and fixed one typo; nothing here repeats across sessions.";
    const recorded = await forge({
      ...SCOPE,
      sessionId: "session_forge_declared",
      task: "declare a no-skill closeout through the forge verb",
      noSkillReason: reason
    });
    expect(recorded.action).toBe("no-skill");
    expect(recorded.reason).toBe(reason);
    expect(recorded.receiptMetadata).toMatchObject({
      noSkillReason: reason,
      explicitNoSkillCloseout: true,
      skillForgeCloseout: { action: "record-no-skill", noSkillReason: reason }
    });
  });

  it("refuses a junk no-skill reason with the same floor the CLI enforces", async () => {
    await expect(dispatch("hub_skill_forge", { ...SCOPE, sessionId: "session_forge_junk", noSkillReason: "n/a" }))
      .rejects.toThrow(/hub_skill_forge requires an honest skill closeout/);
  });

  it("refuses a declared closeout the governed catalog row cannot carry", async () => {
    // Feature detection, not hope: the catalog input schema is a closed allowlist, so a
    // row that predates migration 20260912010000 must fail loudly instead of recording
    // the evaluator's own sentence under the caller's name.
    const snapshot = runtimeStore.snapshot();
    const row = snapshot.tools.find((tool) => tool.name === "hub.evaluate_skill_forge");
    expect(row, "demo catalog is missing the native forge row").toBeDefined();
    const schema = row!.inputSchema as Record<string, unknown>;
    const restore = { ...schema };
    delete schema.noSkillReason;
    try {
      await expect(dispatch("hub_skill_forge", {
        ...SCOPE,
        sessionId: "session_forge_unadvertised",
        noSkillReason: "Pinned the catalog-detection path with a verdict long enough to pass the floor."
      })).rejects.toThrow(/hub_skill_forge requires a governed catalog row that advertises noSkillReason/);
    } finally {
      Object.assign(schema, restore);
    }
  });

  it("still evaluates without a declared closeout when the row is narrow", async () => {
    // The detection gate must only bite when the caller actually declared something.
    const snapshot = runtimeStore.snapshot();
    const row = snapshot.tools.find((tool) => tool.name === "hub.evaluate_skill_forge");
    const schema = row!.inputSchema as Record<string, unknown>;
    const restore = { ...schema };
    delete schema.noSkillReason;
    try {
      const { payload } = await dispatch<ForgeResponse>("hub_skill_forge", {
        ...SCOPE,
        sessionId: "session_forge_narrow",
        task: "evaluate without declaring a closeout"
      });
      expect(payload.decision).toBeDefined();
    } finally {
      Object.assign(schema, restore);
    }
  });
});

describe("hub_skill_doctor", () => {
  // Exact-name dispatch does not auto-load a deferred tool (only hub_call does),
  // so the domain is activated exactly as a real client's hub_load_tools would.
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  it.each(["idle", "ok", "drought", "unknown"] as const)("matches CLI ratingDrought for the same fixture (%s) and hashes the verdict stably", async (status) => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-24T12:00:00.000Z");
    const data = runtimeStore.snapshot();
    const original = { skills: data.skills, skillImprovements: data.skillImprovements, skillOutcomeEvents: data.skillOutcomeEvents };
    const fixture = createDemoDataset();
    const repaired = fixture.skills.find(skill => skill.workspaceId === SCOPE.workspaceId)!;
    const row: SkillImprovementRecommendation = {
      id: "doctor_drought_pending", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      scope: "project", skillId: repaired.id, skillName: repaired.name, status: "resolved", verdict: null,
      sources: [{ kind: "low-effectiveness", detail: "awaiting repair ratings", verification: {
        result: "pending-outcome-window", checkedAt: "2026-09-10T12:00:00.000Z", detail: "pending"
      } }], resolvedAt: "2026-09-10T12:00:00.000Z", createdAt: "2026-09-01T12:00:00.000Z", updatedAt: "2026-09-10T12:00:00.000Z"
    };
    const event = (skillId: string, index: number): SkillOutcomeEvent => ({
      id: `doctor_drought_rating_${index}`, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      scope: "project", skillId, outcome: "neutral", inferred: false,
      recordedAt: "2026-09-23T12:00:00.000Z", createdAt: "2026-09-23T12:00:00.000Z"
    });
    data.skills = fixture.skills;
    data.skillImprovements = status === "idle" ? [] : [row];
    data.skillOutcomeEvents = status === "ok" ? [event(repaired.id, 0)] : status === "unknown"
      ? Array.from({ length: 2000 }, (_, i) => event("unrelated", i)) : [];
    try {
      type DoctorOutput = { ratingDrought: SkillRatingDroughtAssessment; receipt: { outputHash: string } };
      const first = (await dispatch<DoctorOutput>("hub_skill_doctor", SCOPE)).payload;
      const second = (await dispatch<DoctorOutput>("hub_skill_doctor", SCOPE)).payload;
      expect(first.ratingDrought?.status).toBe(status);
      expect(second.receipt.outputHash).toBe(first.receipt.outputHash);
      const cli = await handleSkillsCommand({ command: "skill-doctor", flags: { repoRoot: REPO_ROOT, homeDir: REPO_ROOT },
        argv: [], runtimeStore, ...SCOPE,
        requireActorForCommand: actorId => actorId!, assertImportSurface: value => value as import("@serai/core").ImportSurface,
        persistSkillForgeEvaluation: result => result, flushRuntimeStore: async () => undefined
      }) as DoctorOutput;
      expect(first.ratingDrought).toEqual(cli.ratingDrought);
      if (status === "drought") {
        data.skillOutcomeEvents = [event(repaired.id, 0)];
        const rated = (await dispatch<DoctorOutput>("hub_skill_doctor", SCOPE)).payload;
        expect(rated.ratingDrought.status).toBe("ok");
        expect(rated.receipt.outputHash).not.toBe(first.receipt.outputHash);
      }
    } finally {
      Object.assign(data, original);
      vi.useRealTimers();
    }
  });

  it("reports per-skill usage and outcome state with an honest probe list", async () => {
    const { payload } = await dispatch<{
      skills: Array<{ slug: string; useCount: number; outcomes: Record<string, number> }>;
      findings: unknown[];
      probes: Record<string, boolean>;
      receipt: { toolName: string; riskLevel: string };
    }>("hub_skill_doctor", { ...SCOPE });
    expect(payload.skills.length).toBeGreaterThan(0);
    expect(payload.skills[0]!.outcomes).toMatchObject({ helped: expect.any(Number), misled: expect.any(Number) });
    expect(payload.probes).toEqual({ hubTools: true, repoPaths: false, cliVerbs: false });
    expect(payload.receipt).toMatchObject({ toolName: "hub_skill_doctor", riskLevel: "read" });
  });

  it("does not flag a body that still names an aliased tool as missing", async () => {
    const id = "skill_w2b_doctor_alias";
    runtimeStore.appendSkillCandidate(createSkillCandidate({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "W2b doctor alias body",
      description: "A body that still names the old tool name.",
      triggerReason: "Exercise the alias-aware staleness probe.",
      draftContent: "# Old names\n\nCall `hub_get_skill` and `hub_use_skill`, then `hub_not_a_real_tool`.",
      status: "active"
    }));
    try {
      const { payload } = await dispatch<{ findings: Array<{ skillId: string; kind: string; detail: string }> }>(
        "hub_skill_doctor",
        { ...SCOPE, slug: "w2b-doctor-alias-body" }
      );
      const details = payload.findings.filter((finding) => finding.skillId === id).map((finding) => finding.detail);
      expect(details).toContain("hub_not_a_real_tool");
      expect(details).not.toContain("hub_get_skill");
      expect(details).not.toContain("hub_use_skill");
    } finally {
      const dataset = runtimeStore.snapshot();
      dataset.skills = dataset.skills.filter((skill) => skill.id !== id);
    }
  });
});

describe("bootstrap discovery sees through an alias", () => {
  beforeAll(() => {
    toolLoader.loadDomain("skills");
  });

  it("answers hub_get_tool_schema on a retired name with the canonical schema", async () => {
    // MAJOR-2 regression pin: a legacy client that probes the schema BEFORE calling used
    // to be told `tool_not_found` / `stale_catalog` while tools/call still worked.
    const { payload } = await dispatch<{
      error?: string;
      name: string;
      kind: string;
      domain: string;
      inputSchema: { properties?: Record<string, unknown> };
      invokeWith: { arguments: { tool: string } };
      _deprecated?: Record<string, unknown>;
    }>("hub_get_tool_schema", { ...SCOPE, name: "hub_use_skill" });
    expect(payload.error).toBeUndefined();
    expect(payload.name).toBe("hub_skill");
    expect(payload.kind).toBe("hub");
    expect(payload.domain).toBe("skills");
    expect(payload.invokeWith.arguments.tool).toBe("hub_skill");
    expect(payload._deprecated).toEqual({
      alias: "hub_use_skill",
      use: "hub_skill",
      removeAfter: DEPRECATED_TOOL_ALIAS_REMOVE_AFTER
    });
    // the schema really is the canonical's, not an empty stand-in
    expect(Object.keys(payload.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["slug", "query"]));
  });

  it("leaves a canonical schema lookup unmarked", async () => {
    const { payload } = await dispatch<{ name: string; _deprecated?: unknown }>(
      "hub_get_tool_schema",
      { ...SCOPE, name: "hub_skill_get" }
    );
    expect(payload.name).toBe("hub_skill_get");
    expect(payload._deprecated).toBeUndefined();
  });

  it("still reports a genuinely unknown name as not found", async () => {
    const { payload } = await dispatch<{ error?: string; name: string }>(
      "hub_get_tool_schema",
      { ...SCOPE, name: "hub_not_a_real_tool" }
    );
    expect(payload.error).toBe("tool_not_found");
    expect(payload.name).toBe("hub_not_a_real_tool");
  });

  it("resolves an exact retired-name search to the canonical, and lists NO alias", async () => {
    // Decision (documented): discovery advertises canonical names only — an alias is
    // absent from tools/list, so listing it here would contradict the mechanism. A search
    // for the exact retired name still must not dead-end, so the query itself resolves.
    const { payload } = await dispatch<{
      query: string;
      requestedQuery?: string;
      hits: Array<{ name: string }>;
      _deprecated?: Record<string, unknown>;
    }>("hub_find_tools", { ...SCOPE, query: "hub_use_skill", scope: "hub", limit: 10 });
    expect(payload.query).toBe("hub_skill");
    expect(payload.requestedQuery).toBe("hub_use_skill");
    expect(payload._deprecated).toMatchObject({ alias: "hub_use_skill", use: "hub_skill" });
    expect(payload.hits.map((hit) => hit.name)).toContain("hub_skill");
    for (const [alias] of ALIASES) {
      expect(payload.hits.map((hit) => hit.name), `${alias} must not be listed`).not.toContain(alias);
    }
  });

  it("never lists an alias for an ordinary query", async () => {
    const { payload } = await dispatch<{ hits: Array<{ name: string }> }>(
      "hub_find_tools",
      { ...SCOPE, query: "skill", scope: "hub", limit: 50 }
    );
    const names = payload.hits.map((hit) => hit.name);
    expect(names.length).toBeGreaterThan(0);
    for (const [alias] of ALIASES) expect(names).not.toContain(alias);
  });
});

describe("governed-handler guard covers the renamed governed verbs", () => {
  const GOVERNED = [
    ["hub_skill_save", "hub.propose_skill"],
    ["hub_skill_sync", "hub.apply_skill_sync"],
    ["hub_skill_forge", "hub.evaluate_skill_forge"]
  ] as const;

  it.each(GOVERNED)("maps %s to the governed catalog tool %s", (name, catalogTool) => {
    expect(governedCatalogToolForDirectMcpTool(name)).toBe(catalogTool);
  });

  it("no longer keys the retired names, which register nothing", () => {
    for (const [alias] of ALIASES) {
      expect(Object.hasOwn(GOVERNED_DIRECT_MCP_TOOLS, alias), `${alias} is a dead key`).toBe(false);
    }
  });

  it.each(GOVERNED)("fires the assertion when %s stops routing through the governed wrapper", (name) => {
    // MAJOR-3 regression pin: the guard was disarmed for exactly these three verbs, so a
    // future edit could have swapped the governed route for a native direct path silently.
    const loader = new HubToolLoader(() => {});
    expect(() => loader.add(name, {
      description: "native direct path",
      inputSchema: {},
      handler: async () => ({ content: [] }),
      inspectionHandler: async () => ({ content: [] }),
      options: {}
    })).toThrow(new RegExp(`${name} maps to governed catalog tool`));
  });

  it.each(GOVERNED)("accepts the real %s handler, which does route through the wrapper", (name) => {
    // The live registration already ran through the same guard at module import, so a
    // registered entry IS the acceptance proof — if the real handler had stopped routing
    // through invokeGovernedMcpTool, importing tools/skills.ts would have thrown.
    expect(toolLoader.getEntry(name), `${name} is not registered`).toBeDefined();
  });
});

describe("HTTP tunnel surface", () => {
  it("has no direct skill handlers to rename (seam-map GAP 2)", async () => {
    const { tunnelToolExposure } = await import("../src/http.js");
    const cases = tunnelToolExposure(true).callableTools;
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.filter((name) => name.includes("skill"))).toEqual([]);
  });
});
