import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { intakeObservation } from "../src/scratchpad.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import {
  CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
  GOVERNED_INVOCATION_FULL_SECTIONS,
  GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES,
  GOVERNED_INVOCATION_PHASE_ONE_SECTIONS,
  GOVERNED_INVOCATION_PHASE_TWO_SECTIONS,
  assertGovernedInvocationPhaseOneFacetAccess,
  cliDispatchHydrationOptions,
  governedInvocationPhaseTwoSections,
  hydrateGovernedInvocationPhaseTwo,
  hydrationSectionsForCliCommand,
  hydrationSectionsForMcpTool,
  type RefreshableHydrationStore
} from "../src/store/hydration.js";
import { normalizeRefreshSections, shouldRefreshSection } from "../src/supabase/refresh-config.js";
import type { HubStoreHydrationFacetName } from "../src/store/hydration.js";

// The 2026-07-10 fleet-load regression: naming the "governance" ALIAS inside
// requiredSections silently hard-required tool_call_receipts (and resourceAudience/
// encryption) for EVERY CLI command, because shouldRefreshSection expands aliases in the
// required set too. These tests pin the effective-required semantics — what actually
// hard-fails a command — via the same expansion the store applies at refresh time.
function effectiveRequired(required: HubStoreHydrationFacetName[] | undefined, facet: HubStoreHydrationFacetName): boolean {
  const normalized = normalizeRefreshSections(required);
  return normalized ? shouldRefreshSection(normalized, facet) : false;
}

describe("CLI dispatch required-refresh set (fail-safe without the governance freight)", () => {
  it("keeps the fail-safe facets required: policy and approvals must hydrate before acting", () => {
    for (const facet of ["kernel", "approvals", "policy", "capabilities", "host"] as const) {
      expect(effectiveRequired(CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS, facet), facet).toBe(true);
    }
  });

  it("no longer hard-requires receipts, resourceAudience, or encryption for every command", () => {
    for (const facet of ["receipts", "resourceAudience", "encryption"] as const) {
      expect(effectiveRequired(CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS, facet), facet).toBe(false);
    }
  });

  it("does not carry the governance alias itself", () => {
    expect(CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS).not.toContain("governance");
  });
});

describe("cliDispatchHydrationOptions per-command required tiers", () => {
  it("invoke-tool hard-requires exactly the phase-one decision facets", () => {
    const options = cliDispatchHydrationOptions("invoke-tool");
    for (const facet of GOVERNED_INVOCATION_PHASE_ONE_SECTIONS) {
      expect(effectiveRequired(options.requiredSections, facet), facet).toBe(true);
    }
    for (const facet of ["approvals", "executionControl", "executionEvents", "host", "encryption"] as const) {
      expect(effectiveRequired(options.requiredSections, facet), facet).toBe(false);
    }
  });

  it("compact context requires fresh preview authority and verbose context also requires policy/approvals", () => {
    const options = cliDispatchHydrationOptions("context");
    // PR #987's preview declaration keeps a narrower authority floor than a full frame.
    expect(options.requiredSections).toEqual(["kernel", "resourceAudience", "tuning", "workspace", "host", "capabilities"]);
    expect(options.forceFresh).toBe(true);
    expect(effectiveRequired(options.requiredSections, "executionEvents")).toBe(false);
    expect(effectiveRequired(options.requiredSections, "executionControl")).toBe(false);
    expect(effectiveRequired(options.requiredSections, "approvals")).toBe(false);
    expect(effectiveRequired(options.requiredSections, "policy")).toBe(false);
    const verbose = cliDispatchHydrationOptions("context", { verbose: true });
    expect(effectiveRequired(verbose.requiredSections, "approvals")).toBe(true);
    expect(effectiveRequired(verbose.requiredSections, "policy")).toBe(true);
  });

  it("keeps compact context on its declared preview diet and restores the full diet only for verbose", () => {
    expect(hydrationSectionsForCliCommand("context")).toEqual([
      "kernel",
      "documents",
      "retrieval",
      "memory",
      "skills",
      "goals",
      "resourceAudience",
      "tuning",
      "workspace",
      "host",
      "capabilities"
    ]);
    expect(hydrationSectionsForCliCommand("context", { include: "receipts" })).toEqual([
      "kernel",
      "retrieval",
      "resourceAudience",
      "tuning",
      "workspace",
      "host",
      "capabilities",
      "receipts"
    ]);
    expect(hydrationSectionsForCliCommand("context", { include: "skills,memories" })).toEqual([
      "kernel",
      "retrieval",
      "resourceAudience",
      "tuning",
      "workspace",
      "host",
      "capabilities",
      "skills",
      "memory"
    ]);
    expect(hydrationSectionsForCliCommand("context", { verbose: true }))
      .toEqual(hydrationSectionsForCliCommand("context-frame"));
  });

  it("an unknown command keeps the full fail-safe required set", () => {
    const options = cliDispatchHydrationOptions("some-future-verb");
    expect(options.requiredSections).toEqual(CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS);
  });

  it.each(["scratchpad", "scratchpad:write", "report-tool-issue", "log"])(
    "append-only feedback verb %s hard-requires kernel ONLY — nothing else may block it",
    (command) => {
      const options = cliDispatchHydrationOptions(command);
      expect(options.requiredSections).toEqual(["kernel"]);
      for (const facet of ["receipts", "executionEvents", "executionControl", "approvals", "policy", "capabilities", "host"] as const) {
        expect(effectiveRequired(options.requiredSections, facet), `${command} must not require ${facet}`).toBe(false);
      }
      expect(effectiveRequired(options.requiredSections, "kernel")).toBe(true);
      expect(options.degradeOnError).toBe(true);
    }
  );

  it("keeps append-only worklog writes off execution and receipt hydration", () => {
    const options = cliDispatchHydrationOptions("log");
    expect(options.sections).toEqual(["kernel", "worklog"]);
    expect(options.sections).not.toContain("execution");
    expect(options.sections).not.toContain("receipts");
  });
});

describe("scratchpad hydration diet (the friction-logging path stays lean)", () => {
  it.each(["scratchpad:write", "report-tool-issue"])(
    "%s does not hydrate scratchpad history before append-only intake",
    (command) => {
      const options = cliDispatchHydrationOptions(command);
      const selected = normalizeRefreshSections(options.sections);
      expect(selected).toBeDefined();
      expect(shouldRefreshSection(selected, "scratchpad")).toBe(false);
      expect(shouldRefreshSection(selected, "executionControl")).toBe(false);
      expect(shouldRefreshSection(selected, "executionEvents")).toBe(false);
      expect(shouldRefreshSection(selected, "receipts")).toBe(false);
      expect(shouldRefreshSection(selected, "documents")).toBe(false);
    }
  );

  it.each(["scratchpad:write", "report-tool-issue"])(
    "%s does not scan scratchpad notes before append-only intake",
    (command) => {
      expect(cliDispatchHydrationOptions(command).sections).toEqual(["kernel"]);
    }
  );

  it("hydrates note history for the bare scratchpad list", () => {
    expect(cliDispatchHydrationOptions("scratchpad").sections).toEqual(["kernel", "scratchpad"]);
  });

  it("keeps scratchpad reads on their projection without executionControl", () => {
    const selected = normalizeRefreshSections(cliDispatchHydrationOptions("scratchpad").sections);
    expect(selected).toBeDefined();
    expect(shouldRefreshSection(selected, "scratchpad")).toBe(true);
    expect(shouldRefreshSection(selected, "executionControl")).toBe(false);
    expect(shouldRefreshSection(selected, "executionEvents")).toBe(false);
    expect(shouldRefreshSection(selected, "receipts")).toBe(false);
    expect(shouldRefreshSection(selected, "documents")).toBe(false);
  });

  it.each([
    "scratchpad:resolve",
    "scratchpad:reopen",
    "scratchpad:merge",
    "scratchpad:archive",
    "scratchpad:delete",
    "scratchpad:reconcile-audits"
  ])("%s keeps scratchpad + executionControl for read-modify-write safety", (command) => {
    const options = cliDispatchHydrationOptions(command);
    expect(options.sections).toEqual(["kernel", "scratchpad", "executionControl"]);
    expect(options.requiredSections).toContain("scratchpad");
    expect(options.requiredSections).toContain("executionControl");
  });

  it("applies the standard read budget only to append-only write variants", () => {
    vi.stubEnv("SERAI_READ_HYDRATION_BUDGET_MS", "4321");
    try {
      for (const command of ["scratchpad", "scratchpad:write", "report-tool-issue"]) {
        expect(cliDispatchHydrationOptions(command).hydrationBudgetMs, command).toBe(4321);
      }
      for (const command of ["scratchpad:resolve", "scratchpad:merge", "scratchpad:reconcile-audits"]) {
        expect(cliDispatchHydrationOptions(command).hydrationBudgetMs, command).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes a note, occurrence, and receipt through intake against the demo dataset with the lean diet active", async () => {
    const options = cliDispatchHydrationOptions("scratchpad:write");
    expect(options.sections).toEqual(["kernel"]);
    expect(options.requiredSections).toEqual(["kernel"]);

    const dataset = createDemoDataset();
    dataset.scratchpadNotes = [];
    dataset.scratchpadNoteOccurrences = [];
    dataset.receipts = [];
    const store = new InMemoryHubStore(dataset);
    const result = await intakeObservation({
      dataset: store.snapshot(),
      repository: {
        intakeScratchpadNote: (request) => store.intakeScratchpadNote(request),
        appendScratchpadNote: (note) => store.appendScratchpadNote(note),
        appendReceipt: (receipt) => store.appendReceipt(receipt)
      },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, {
      kind: "friction",
      area: "hydration",
      body: "Lean scratchpad hydration write",
      idempotencyKey: "g001-lean-write"
    }, {
      now: "2026-08-21T00:00:00.000Z"
    });

    expect(result.outcome).toBe("created");
    expect(store.snapshot().scratchpadNotes).toContainEqual(result.note);
    expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(1);
    expect(store.snapshot().receipts).toContainEqual(result.audit.receipt);
  });
});

describe("governed invocation two-phase hydration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-29T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("pins an explicit, disjoint phase partition on both invocation surfaces", () => {
    expect(GOVERNED_INVOCATION_PHASE_ONE_SECTIONS).toEqual([
      "kernel",
      "workspace",
      "capabilities",
      "policy",
      "resourceAudience",
      "receipts"
    ]);
    expect(GOVERNED_INVOCATION_PHASE_TWO_SECTIONS).toEqual([
      "documents",
      "retrieval",
      "memory",
      "skills",
      "skillUsage",
      "worklog",
      "goals",
      "operations",
      "handoffs",
      "tuning",
      "approvals",
      "execution",
      "host",
      "encryption",
      "versionLedger"
    ]);
    expect(
      GOVERNED_INVOCATION_PHASE_ONE_SECTIONS.filter((facet) =>
        GOVERNED_INVOCATION_PHASE_TWO_SECTIONS.includes(facet)
      )
    ).toEqual([]);
    expect(GOVERNED_INVOCATION_FULL_SECTIONS).toEqual([
      ...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS,
      ...GOVERNED_INVOCATION_PHASE_TWO_SECTIONS
    ]);
    expect(hydrationSectionsForCliCommand("invoke-tool")).toEqual(GOVERNED_INVOCATION_PHASE_ONE_SECTIONS);
    expect(hydrationSectionsForMcpTool("hub_invoke_tool")).toEqual(GOVERNED_INVOCATION_PHASE_ONE_SECTIONS);
  });

  it("proves every phase-one decision read is selected and rejects the empty-as-safe hazard loudly", () => {
    for (const facets of Object.values(GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES)) {
      expect(() => assertGovernedInvocationPhaseOneFacetAccess(facets)).not.toThrow();
    }
    expect(() =>
      assertGovernedInvocationPhaseOneFacetAccess(["kernel", "approvals"])
    ).toThrow(/phase one consulted unselected facet "approvals".*read as empty/i);
  });

  it("skips refresh rather than triggering the full-workspace fallback for an empty phase two", async () => {
    const refresh = vi.fn<NonNullable<RefreshableHydrationStore["refresh"]>>();
    const selected = await hydrateGovernedInvocationPhaseTwo(
      { refresh },
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        tool: {
          name: "hub.get_agent_first_contract",
          provider: "native",
          riskLevel: "read",
          requiresApproval: false
        },
        policyDecision: "allow"
      }
    );

    expect(selected).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("fails safe to the full phase-two diet for an unclassified native identity", () => {
    expect(
      governedInvocationPhaseTwoSections({
        tool: {
          name: "hub.future_native_handler",
          provider: "native",
          riskLevel: "read",
          requiresApproval: false
        },
        policyDecision: "allow"
      })
    ).toEqual(GOVERNED_INVOCATION_PHASE_TWO_SECTIONS);
  });

  it("hydrates approvals, credentials, and host state only after the chosen identity needs them", async () => {
    const refresh = vi.fn<NonNullable<RefreshableHydrationStore["refresh"]>>(async () => createDemoDataset());
    const tool = {
      name: "provider.publish",
      provider: "mcp" as const,
      riskLevel: "external" as const,
      requiresApproval: true,
      connectionId: "conn_provider",
      executorBackend: "local-mcp" as const
    };

    expect(governedInvocationPhaseTwoSections({ tool, policyDecision: "needs_approval" })).toEqual([
      "approvals",
      "encryption",
      "host"
    ]);
    await hydrateGovernedInvocationPhaseTwo(
      { refresh },
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { tool, policyDecision: "needs_approval" }
    );
    expect(refresh).toHaveBeenCalledWith(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        sections: ["kernel", "capabilities", "policy", "resourceAudience", "receipts", "approvals", "encryption", "host"],
        requiredSections: ["kernel", "capabilities", "policy", "resourceAudience", "receipts", "approvals", "encryption", "host"]
      }
    );
  });

  it("preserves the approval decision while deepening the selected store before the gate", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset) as InMemoryHubStore & RefreshableHydrationStore;
    const refresh = vi.fn<NonNullable<RefreshableHydrationStore["refresh"]>>(async () => dataset);
    store.refresh = refresh;

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.record_memory",
      toolInput: {
        operation: "ADD",
        candidate: {
          namespace: "tests",
          subject: "phase-two",
          content: "approval behavior remains gated",
          source: "agent",
          confidence: 0.9,
          audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
        },
        priors: [],
        sourceReceiptIds: ["receipt_context"],
        rationale: "Exercise phase-two hydration with a valid governed memory proposal."
      },
      idempotencyKey: "dispatch-hydration-memory-add"
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]?.[1]).toMatchObject({
      sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS, "memory", "retrieval", "approvals", "encryption"],
      requiredSections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS, "memory", "retrieval", "approvals", "encryption"]
    });
  });
});


describe("cold approval tuning hydration", () => {
  it.each(["delegate", "delegate-batch", "fleet:launch", "fleet:conductor-daemon", "schedules-run-now", "schedules-due", "recipes-plan-run"])(
    "%s loads workspace tuning without broad governance hydration", (command) => {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toContain("tuning");
      expect(facets).not.toContain("governance");
    }
  );

  it.each(["hub_delegate_task", "hub_create_workflow_task", "hub_delegate_batch"])(
    "%s loads active TTL settings in its cold snapshot", (tool) => {
      expect(hydrationSectionsForMcpTool(tool)).toContain("tuning");
    }
  );

  it.each(["hub.plan_recipe_run", "hub.create_workflow_task", "hub.delegate_task", "hub.run_workflow_schedule"])(
    "%s retains tuning through conditional native phase-two hydration", (name) => {
      expect(governedInvocationPhaseTwoSections({
        tool: { name, provider: "native", riskLevel: "write", requiresApproval: false },
        policyDecision: "allow", enrichment: false
      })).toContain("tuning");
    }
  );
});
