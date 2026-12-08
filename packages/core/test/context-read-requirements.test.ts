import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  assertContextReadHydrationPlan,
  cliDispatchHydrationOptions,
  cloneDatasetWithHydrationDiagnostics,
  contextReadHydrationOptions,
  contextReadPreflightOptions,
  contextReadRequirementsForCliCommand,
  ContextReadRequirementError,
  enforceContextReadRequirements,
  getDatasetHydrationDiagnostics,
  hydrationSectionsForContextRead,
  hydrationSectionsForHookEvent,
  resolveContextReadRequirements,
  resolveContextReadRequirementsForInput,
  resolveSourceLoadReadRequirements,
  resolveContextReadTuning,
  setDatasetHydrationDiagnostics,
  type ContextReadRequirements,
  type RuntimeHydrationDiagnostics
} from "../src/store/hydration.js";
import { DEFAULT_TUNING } from "../src/tuning/defaults.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset } from "../src/types.js";
import { createSeatTemplate } from "../src/seat-templates.js";
import { resolveActorAccess } from "../src/access.js";
import { resolveActorForSurface } from "../src/context/scope.js";
import { FacetFreshnessTracker } from "../src/supabase/facet-freshness.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
const generatedAt = "2026-10-09T00:00:00.000Z";

function stamp(dataset: HubDataset, plan: ContextReadRequirements, changes: Partial<RuntimeHydrationDiagnostics> = {}) {
  setDatasetHydrationDiagnostics(dataset, {
    source: "supabase", generatedAt, degraded: false, tables: [],
    readCoverage: { ...scope, selectedSections: [...plan.sections], appliedSections: [...plan.sections], reusedSections: [] },
    ...changes
  });
}

describe("shared context read requirements", () => {
  it("gives equivalent frame and bootstrap operations the same required state", () => {
    const frame = resolveContextReadRequirements();
    expect(hydrationSectionsForContextRead()).toEqual(frame.sections);
    for (const command of ["context-frame", "hook-postcompact"]) {
      expect(cliDispatchHydrationOptions(command).contextReadRequirements).toEqual(frame);
      expect(cliDispatchHydrationOptions(command).requiredSections).toEqual(frame.requiredSections);
    }
    expect(contextReadRequirementsForCliCommand("context", { verbose: true })).toEqual(frame);
    const boot = resolveContextReadRequirements({ mode: "bootstrap" });
    for (const command of ["session-start", "start", "hook-start"]) {
      expect(contextReadRequirementsForCliCommand(command)).toEqual(boot);
    }
    expect(hydrationSectionsForHookEvent("SessionStart")).toEqual(boot.sections);
    expect(hydrationSectionsForHookEvent("PostCompact")).toEqual(frame.sections);
    expect(boot.sections).not.toContain("retrieval");
    expect(boot.sections).not.toContain("policy");
    expect(boot.requiredSections).toEqual(expect.arrayContaining(["kernel", "resourceAudience", "approvals", "capabilities", "host", "tuning"]));
  });

  it("requires a fresh selected read even when the public tracker has warm facet stamps", () => {
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "memories" });
    const options = contextReadHydrationOptions(plan);
    expect(options.forceFresh).toBe(true);
    expect(contextReadPreflightOptions().forceFresh).toBe(true);
    expect(cliDispatchHydrationOptions("context-frame").forceFresh).toBe(true);
    expect(cliDispatchHydrationOptions("load").forceFresh).toBe(true);
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, now: () => Date.parse(generatedAt) });
    const scopeKey = "context-read-requirements:ws_demo:proj_serai";
    const initial = tracker.plan({ scopeKey, sections: options.sections })!;
    tracker.stampHydrated(scopeKey, initial.hydrate, []);
    const normal = tracker.plan({ scopeKey, sections: options.sections, requiredSections: options.requiredSections })!;
    expect(normal.skippedFresh).toEqual(expect.arrayContaining(["memory", "host", "workspace", "tuning"]));
    const current = tracker.plan({ scopeKey, ...options })!;
    expect(current.hydrate).toEqual(expect.arrayContaining(plan.sections));
    expect(current.skippedFresh).toEqual([]);
  });

  it("requires artifact authority without changing other source discovery diets", () => {
    const artifact = resolveSourceLoadReadRequirements(["compaction-artifact"], ["kernel", "documents", "skills"]);
    expect(artifact.sections).toEqual(["kernel", "executionControl"]);
    expect(artifact.requiredSections).toEqual(artifact.sections);
    expect(cliDispatchHydrationOptions("load", { resourceKind: "compaction-artifact" }).sections).toEqual(artifact.sections);
    const defaults = cliDispatchHydrationOptions("load");
    expect(defaults.requiredSections).toEqual(["kernel", "executionControl"]);
    expect(defaults.sections).toEqual(["kernel", "documents", "handoffs", "receipts", "resourceAudience", "executionControl"]);
    expect(resolveSourceLoadReadRequirements(["skill"], ["kernel", "skills"]).sections).toEqual(["kernel", "skills"]);
    expect(resolveSourceLoadReadRequirements(["skill"], ["kernel", "skills"]).requiredSections).toEqual(["kernel"]);
  });

  it("keeps previews and targeted recovery within their declared data sections", () => {
    const preview = resolveContextReadRequirements({ mode: "preview", include: ["receipts,tools", "receipts"] });
    expect(preview).toEqual(resolveContextReadRequirements({ mode: "preview", include: "receipts,tools" }));
    expect(preview.sections).toEqual(["kernel", "retrieval", "resourceAudience", "tuning", "workspace", "host", "capabilities", "receipts"]);
    const resource = resolveContextReadRequirements({ mode: "resource", rel: "receipts" });
    expect(resource.sections).toEqual(["kernel", "workspace", "policy", "resourceAudience", "host", "tuning", "receipts"]);
    expect(resource.optionalSections).toEqual(["receipts"]);
    expect(resource.sections).not.toEqual(expect.arrayContaining(["documents", "memory", "retrieval", "execution"]));
    expect(resolveContextReadRequirements({ mode: "resource", rel: "skill/example" }).sections).toContain("skills");
    expect(() => resolveContextReadRequirements({ mode: "resource", rel: "unknown" })).toThrow();
  });

  it("keeps explicit frame reads full even when their default lifecycle is session-start", () => {
    for (const lifecycle of ["session-start", "manual"] as const) {
      const plan = resolveContextReadRequirementsForInput({ lifecycle });
      expect(plan.mode).toBe("frame");
      expect(plan.sections).toEqual(expect.arrayContaining(["policy", "retrieval"]));
      expect(cliDispatchHydrationOptions("context-frame", { lifecycle }).contextReadRequirements).toEqual(plan);
      expect(cliDispatchHydrationOptions("context", { lifecycle, verbose: true }).contextReadRequirements).toEqual(plan);
    }
    expect(resolveContextReadRequirementsForInput({ lifecycle: "session-start", eventName: "SessionStart" }).mode).toBe("frame");
    expect(resolveContextReadRequirementsForInput(
      { lifecycle: "session-start", eventName: "SessionStart" }, "session-start"
    ).mode).toBe("bootstrap");
    expect(resolveContextReadRequirementsForInput({ lifecycle: "session-start", eventName: "PostCompact" }).mode).toBe("frame");
  });

  it("rejects widened or weakened actual read plans before hydration", () => {
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "memories" });
    const options = contextReadHydrationOptions(plan);
    expect(() => assertContextReadHydrationPlan(plan, options)).not.toThrow();
    expect(() => assertContextReadHydrationPlan(plan, { ...options, sections: [...options.sections, "execution"] })).toThrow(ContextReadRequirementError);
    expect(() => assertContextReadHydrationPlan(plan, { ...options, requiredSections: ["kernel"] })).toThrow(ContextReadRequirementError);
    expect(() => assertContextReadHydrationPlan(plan, { ...options, sections: options.sections.filter(section => section !== "memory") })).toThrow(ContextReadRequirementError);
    expect(() => assertContextReadHydrationPlan(plan, { ...options, forceFresh: false })).toThrow(ContextReadRequirementError);
    expect(() => assertContextReadHydrationPlan(plan, { ...options, forceFresh: undefined })).toThrow(ContextReadRequirementError);
  });
});

describe("context read availability at the compiler boundary", () => {
  it("distinguishes complete local stores from unobserved backend projections", () => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements();
    for (const backend of ["in-memory", "jsonl", "sqlite"] as const) {
      expect(enforceContextReadRequirements(dataset, plan, backend, scope).status).toBe("complete");
    }
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope)).toThrow(ContextReadRequirementError);
    expect(enforceContextReadRequirements(dataset, plan, "mirror", scope).status).toBe("complete");
    stamp(dataset, plan);
    expect(enforceContextReadRequirements(dataset, plan, "mirror", scope).status).toBe("complete");
  });

  it.each(["absent", "degraded"] as const)("refuses %s authority even when its section was applied", status => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements();
    stamp(dataset, plan, { tables: [{ table: "resource_scope_bindings", status, facet: "resourceAudience", returned: 0 }] });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope)).toThrow(expect.objectContaining({
      reason: "authority-degraded", sections: ["resourceAudience"]
    }));
  });

  it("does not accept a selected but unapplied authority section or another scope's read", () => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements();
    stamp(dataset, plan, { readCoverage: { ...scope, selectedSections: plan.sections, appliedSections: ["kernel"], reusedSections: [] } });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope)).toThrow(expect.objectContaining({ reason: "authority-unobserved" }));
    stamp(dataset, plan, { readCoverage: { workspaceId: "ws_other", projectId: scope.projectId, selectedSections: plan.sections, appliedSections: plan.sections, reusedSections: [] } });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope)).toThrow(expect.objectContaining({ reason: "scope-mismatch" }));
  });

  it.each([
    ["agent_identities", "kernel"],
    ["agent_harness_profiles", "host"], ["tool_trust_presets", "capabilities"],
    ["policy_rules", "policy"], ["policy_bundles", "policy"],
    ["resource_scope_bindings", "resourceAudience"], ["seat_templates", "workspace"]
  ] as const)("refuses a windowed current authority table %s", (table, facet) => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements();
    stamp(dataset, plan, { tables: [{ table, status: "windowed", returned: 1000, window: 1000 }] });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope))
      .toThrow(expect.objectContaining({ reason: "authority-windowed", sections: [facet] }));
  });

  it("allows bounded histories with a separate successful active tuning read", () => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements();
    const histories = ["hook_events", "policy_decision_events", "approval_requests", "workspace_tuning_overrides"]
      .map(table => ({ table, status: "windowed" as const, returned: 1000, window: 1000, countsAsSaturation: true }));
    stamp(dataset, plan, { tables: histories });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope))
      .toThrow(expect.objectContaining({ reason: "authority-windowed", sections: ["tuning"] }));
    stamp(dataset, plan, { tables: [...histories, { table: "workspace_tuning_overrides", status: "empty", returned: 0, window: 1, countsAsSaturation: false }] });
    expect(enforceContextReadRequirements(dataset, plan, "supabase", scope).status).toBe("complete");
  });

  it("refuses missing seat-template state before a custom restriction can become a role default", () => {
    const dataset = createDemoDataset();
    const template = createSeatTemplate({ dataset, workspaceId: scope.workspaceId, actorId: "agent_codex",
      key: "restricted-editor", label: "Restricted editor", baseRole: "editor", capabilities: { canAddSkills: false }, now: generatedAt }).template;
    dataset.seatTemplates.push(template);
    const sourceActor = dataset.actors.find(actor => actor.id === "agent_codex")!;
    dataset.actors.push({ ...sourceActor, id: "agent_restricted", ownerId: "user_restricted" });
    dataset.members.push({ ...dataset.members[0]!, id: "member_restricted", workspaceId: scope.workspaceId,
      userId: "user_restricted", role: "editor", status: "active", seatTemplateKey: template.key });
    expect(resolveActorAccess(dataset, scope.workspaceId, "agent_restricted").canAddSkills).toBe(false);
    dataset.seatTemplates = [];
    expect(resolveActorAccess(dataset, scope.workspaceId, "agent_restricted").canAddSkills).toBe(true);
    const plan = resolveContextReadRequirements({ mode: "preview" });
    stamp(dataset, plan, { tables: [{ table: "seat_templates", status: "absent", returned: 0 }] });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope))
      .toThrow(expect.objectContaining({ reason: "authority-degraded", sections: ["workspace"] }));
  });

  it("refuses a bounded actor set before an ambiguous surface becomes a false unique identity", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find(row => row.id === "agent_codex")!;
    dataset.actors = [actor, { ...actor, id: "agent_codex_other" }];
    const input = { ...scope, surface: "codex" as const };
    expect(resolveActorForSurface(dataset, input)).toMatchObject({ unbound: true, reason: "ambiguous" });
    dataset.actors = [actor];
    expect(resolveActorForSurface(dataset, input)).toEqual({ actorId: actor.id });
    const plan = resolveContextReadRequirements();
    stamp(dataset, plan, { tables: [{ table: "agent_identities", status: "windowed", returned: 1, window: 1 }] });
    expect(() => enforceContextReadRequirements(dataset, plan, "supabase", scope))
      .toThrow(expect.objectContaining({ reason: "authority-windowed", sections: ["kernel"] }));
  });

  it("preserves resolved scope and backend read evidence through isolation", () => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "receipts" });
    stamp(dataset, plan, { readCoverage: {
      ...scope, selectedSections: plan.sections.filter(section => section !== "kernel"),
      appliedSections: plan.sections.filter(section => section !== "kernel"), reusedSections: ["kernel"]
    } });
    const isolated = cloneDatasetWithHydrationDiagnostics(dataset);
    const coverage = getDatasetHydrationDiagnostics(isolated)!.readCoverage!;
    expect(coverage).toEqual(getDatasetHydrationDiagnostics(dataset)!.readCoverage);
    expect(coverage).not.toBe(getDatasetHydrationDiagnostics(dataset)!.readCoverage);
    const slugScope = { workspaceId: dataset.workspaces.find(row => row.id === scope.workspaceId)!.slug,
      projectId: dataset.projects.find(row => row.id === scope.projectId)!.slug };
    expect(enforceContextReadRequirements(isolated, plan, "supabase", slugScope).status).toBe("complete");
    expect(coverage.selectedSections).not.toContain("kernel");
    expect(coverage.reusedSections).toEqual(["kernel"]);
  });

  it("leaves optional missing context explicitly degraded without inventing successful reads", () => {
    const dataset = createDemoDataset();
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "memories" });
    stamp(dataset, plan, { readCoverage: { ...scope, selectedSections: plan.sections, appliedSections: plan.requiredSections, reusedSections: [] },
      tables: [{ table: "memories", facet: "memory", status: "degraded", returned: 0, reason: "optional budget expired" }] });
    expect(enforceContextReadRequirements(dataset, plan, "supabase", scope)).toEqual({ status: "degraded", missingOptionalSections: ["memory"] });
    expect(getDatasetHydrationDiagnostics(dataset)).toMatchObject({ degraded: true, degradedFacets: ["memory"], reason: "context_read_incomplete" });
    expect(getDatasetHydrationDiagnostics(dataset)!.readCoverage!.appliedSections).not.toContain("memory");
  });

  it("resolves validated tuning from the read snapshot and refuses an invalid active override", () => {
    const dataset = createDemoDataset();
    dataset.workspaceTuningOverrides = [];
    expect(resolveContextReadTuning(dataset, scope.workspaceId)).toBe(DEFAULT_TUNING);
    dataset.workspaceTuningOverrides.push({ id: "tuning_active", workspaceId: scope.workspaceId, revision: 1,
      status: "active", values: { "retrieval.rrfK": 40 }, proposedBy: "agent_codex", proposedAt: generatedAt });
    expect(resolveContextReadTuning(dataset, scope.workspaceId).knobs["retrieval.rrfK"]!.value).toBe(40);
    dataset.workspaceTuningOverrides[0]!.values = { "retrieval.rrfK": -1 };
    expect(() => resolveContextReadTuning(dataset, scope.workspaceId)).toThrow(ContextReadRequirementError);
  });

  it("propagates an actual hosted read failure through getContextAsync before compiling a stale frame", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(generatedAt));
    try {
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: ["sk", "FAKE_TEST_CONTEXT_READ_xxxxxxxxxxxxx"].join("-")
      });
      const before = store.snapshot().retrievalReceipts.length;
      const rejected = expect(store.getContextAsync({ ...scope, actorId: "agent_codex", surface: "codex", framePurpose: "gate" })).rejects.toBeDefined();
      // Exercise the real SDK's retry/deadline path without spending wall-clock seconds.
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(store.snapshot().retrievalReceipts).toHaveLength(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
