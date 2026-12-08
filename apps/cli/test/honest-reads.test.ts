import { describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import {
  HONEST_READ_PATHS_BY_FACET,
  attachCliHydrationDegradedEnvelope,
  attachHydrationEnvelope,
  buildCliHydrationDegradedEnvelope,
  markHydrationDependentResult,
  possiblyDegradedNotFoundError
} from "../src/dispatch/honest-reads.js";
import { resetHydrationTiming } from "../src/runtime-store.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import { handleDocumentsCommand } from "../src/handlers/documents.js";
import { handleScratchpadCommand } from "../src/handlers/scratchpad.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function emptyStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.documents = [];
  dataset.documentRevisions = [];
  dataset.documentChunks = [];
  dataset.workflowTasks = [];
  dataset.delegationMessages = [];
  dataset.scratchpadNotes = [];
  return new InMemoryHubStore(dataset);
}

function delegationInput(
  store: InMemoryHubStore,
  command: string,
  degradedFacets: readonly string[] = []
) {
  return {
    command,
    flags: { surface: "codex" },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: command.startsWith("task:")
      ? ["task", command.slice("task:".length)]
      : [command],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {},
    degradedFacets
  };
}

describe("dispatch hydration envelope", () => {
  it("keeps execution leaf failures when a command selected their parent alias", () => {
    const degraded = { facets: ["executionControl", "executionEvents"], reason: "refresh_degraded" };
    const statuses = [
      { table: "workflow_tasks", facet: "executionControl", status: "degraded" as const, returned: 0 },
      { table: "run_events", facet: "executionEvents", status: "degraded" as const, returned: 0 }
    ];
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel", "execution"])).toMatchObject({
      facets: ["executionControl", "executionEvents"],
      tables: ["run_events", "workflow_tasks"],
      reason: "refresh_degraded"
    });
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel", "executionControl"]))
      .toMatchObject({ facets: ["executionControl"], tables: ["workflow_tasks"] });
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel"]))
      .toBeUndefined();
  });

  it("reports audience marking failures added by the effective skills and memory diets", () => {
    const degraded = { facets: ["resourceAudience"], reason: "refresh_degraded" };
    const statuses = [{
      table: "resource_scope_bindings", facet: "resourceAudience", status: "degraded" as const, returned: 0
    }];
    for (const sections of [["kernel", "skills"], ["kernel", "memory"]] as const) {
      expect(buildCliHydrationDegradedEnvelope(degraded, statuses, sections)).toMatchObject({
        facets: ["resourceAudience"], tables: ["resource_scope_bindings"]
      });
    }
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel"]))
      .toBeUndefined();
  });

  it("ignores unrelated table saturation and labels relevant saturation without implying a failed refresh", () => {
    const degraded = { facets: [], windowSaturated: ["sessions", "workflow_tasks"] };
    const statuses = [
      { table: "sessions", status: "windowed" as const, returned: 1000, window: 1000 },
      { table: "workflow_tasks", status: "windowed" as const, returned: 1000, window: 1000 }
    ];
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel"])).toEqual({
      facets: [], tables: ["sessions"], reason: "window_saturated",
      retryHint: expect.any(String)
    });
    expect(buildCliHydrationDegradedEnvelope(degraded, statuses, ["kernel", "executionControl"])?.tables)
      .toEqual(["sessions", "workflow_tasks"]);
    expect(buildCliHydrationDegradedEnvelope(
      { facets: [], windowSaturated: ["sessions"] },
      [{ ...statuses[0]!, countsAsSaturation: false }],
      ["kernel"]
    )).toBeUndefined();
  });
  it("attaches CLI degradation to every JSON shape with failing facets and tables", () => {
    const degraded = buildCliHydrationDegradedEnvelope(
      {
        facets: ["scratchpad", "scratchpad"],
        reason: "hydration_budget_exceeded",
        windowSaturated: ["workflow_tasks"]
      },
      [
        { table: "scratchpad_notes", status: "degraded", returned: 0 },
        { table: "receipts", status: "complete", returned: 2 }
      ]
    );

    expect(attachCliHydrationDegradedEnvelope({ updated: true }, degraded)).toEqual({
      updated: true,
      degraded: {
        facets: ["scratchpad"],
        tables: ["scratchpad_notes", "workflow_tasks"],
        reason: "hydration_budget_exceeded",
        retryHint: "Retry after hub hydration recovers; required identity/policy facets were preserved."
      }
    });
    expect(attachCliHydrationDegradedEnvelope("ok", degraded)).toEqual({ result: "ok", degraded });
    expect(attachCliHydrationDegradedEnvelope({
      store: "hub",
      degraded: { facets: ["memory"], reason: "memory refresh timed out" }
    }, degraded)).toEqual({
      store: "hub",
      degraded: { facets: ["memory"], reason: "memory refresh timed out" },
      hydrationDegraded: degraded
    });
    expect(attachCliHydrationDegradedEnvelope({ degraded: true }, degraded)).toEqual({
      degraded: true,
      hydrationDegraded: degraded
    });
    expect(attachCliHydrationDegradedEnvelope({ updated: true }, undefined)).toEqual({ updated: true });
  });

  it("omits point reads that explicitly do not count as window saturation", () => {
    const degraded = buildCliHydrationDegradedEnvelope(
      { facets: [], windowSaturated: ["workspaces"] },
      [{
        table: "workspaces",
        status: "windowed",
        returned: 1,
        window: 1,
        countsAsSaturation: false
      }]
    );

    expect(degraded).toBeUndefined();
  });

  it("keeps a real saturation when the same table also reports a non-counting point read", () => {
    // The tuning hydration issues TWO reads against `workspace_tuning_overrides` — a windowed
    // history read and a `limit: 1` active point read — so one table now produces two status
    // rows. The point read must not be able to mask the history read's genuine saturation.
    const degraded = buildCliHydrationDegradedEnvelope(
      { facets: [], windowSaturated: ["workspace_tuning_overrides"] },
      [
        { table: "workspace_tuning_overrides", status: "windowed", returned: 500, window: 500 },
        {
          table: "workspace_tuning_overrides",
          status: "windowed",
          returned: 1,
          window: 1,
          countsAsSaturation: false
        }
      ]
    );

    expect(degraded?.tables).toEqual(["workspace_tuning_overrides"]);
  });

  it("adds the optional hydration envelope only when the just-run command degraded", () => {
    expect(attachHydrationEnvelope({ documents: [] }, [])).toEqual({ documents: [] });
    expect(attachHydrationEnvelope({ documents: [] }, ["executionEvents", "documents", "documents"])).toEqual({
      documents: [],
      hydration: {
        degradedFacets: ["documents", "executionEvents"],
        impact: "results from these facets may be stale or incomplete"
      }
    });
  });

  it("wraps a non-record degraded result without changing clean output", () => {
    expect(attachHydrationEnvelope("ok", [])).toBe("ok");
    expect(attachHydrationEnvelope("ok", ["documents"])).toEqual({
      result: "ok",
      hydration: {
        degradedFacets: ["documents"],
        impact: "results from these facets may be stale or incomplete"
      }
    });
  });

  it("prints exactly one degraded-read line to stderr for human output and stays silent when clean", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const log = vi.fn();

    printHuman("unknown", { documents: [] }, log, []);
    expect(stderr).not.toHaveBeenCalled();

    printHuman("unknown", { documents: [] }, log, ["executionEvents", "documents", "documents"]);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(
      "[serai] degraded read: documents, executionEvents — results may be incomplete\n"
    );

    stderr.mockRestore();
  });
});

describe("facet-aware read confidence", () => {
  it("exports one facet-to-path mapping for every scoped liar", () => {
    expect(HONEST_READ_PATHS_BY_FACET).toEqual({
      documents: ["documents", "document-search", "sources"],
      memory: ["memory:search", "memory:list"],
      skills: ["skill-list", "skill-find"],
      worklog: ["worklog"],
      scratchpad: ["scratchpad:list"],
      metrics: ["metrics", "metrics:snapshot", "metrics:trend"],
      goals: ["goals"],
      operations: ["datasets", "dataset:list", "dataset:query", "operations"],
      handoffs: ["handoffs"],
      executionControl: [
        "runs",
        "task:messages",
        "task:watch",
        "tasks-list",
        "tasks:list",
        "schedules",
        "schedules-list",
        "schedules:list",
        "fleet:status",
        "fleet:doctor",
        "lane:status",
        "triggers",
        "inbound-events",
        "war-room-snapshot"
      ],
      executionEvents: [
        "run-timeline",
        "policy-timeline",
        "fleet:status",
        "fleet:doctor",
        "war-room-snapshot"
      ],
      receipts: ["receipts", "policy-timeline"],
      resourceAudience: [
        "documents",
        "document-search",
        "memory:search",
        "memory:list",
        "skill-list",
        "skill-find",
        "war-room-snapshot"
      ],
      versionLedger: ["versions"],
      workspace: [
        "members",
        "seats",
        "projects",
        "souls",
        "crew",
        "seat-profiles",
        "seat-templates",
        "seat-template:list",
        "registrations"
      ],
      tuning: ["tuning:revisions"]
    });
  });

  it("marks only mapped paths whose required facet degraded", () => {
    expect(markHydrationDependentResult("documents", { documents: [] }, ["documents"])).toEqual({
      documents: [],
      resultConfidence: "degraded"
    });
    expect(markHydrationDependentResult("documents", { documents: [] }, [])).toEqual({ documents: [] });
    expect(markHydrationDependentResult("documents", { documents: [] }, ["executionControl"])).toEqual({ documents: [] });
    expect(markHydrationDependentResult("document-content", { content: "x" }, ["documents"])).toEqual({ content: "x" });
  });

  it("marks zero-row reads when any actually-consumed facet degraded", () => {
    expect(markHydrationDependentResult("receipts", { receipts: [] }, ["receipts"])).toEqual({
      receipts: [],
      resultConfidence: "degraded"
    });
    expect(markHydrationDependentResult("memory:search", { memories: [] }, ["resourceAudience"])).toEqual({
      memories: [],
      resultConfidence: "degraded"
    });
    expect(markHydrationDependentResult("war-room-snapshot", { events: [] }, ["executionEvents"])).toEqual({
      events: [],
      resultConfidence: "degraded"
    });
  });

  it("marks tuning revisions from the leaf facet the refresh actually reports", () => {
    // `workspace_tuning_overrides` hydrates under its own `tuning` section, so a degraded
    // hydration puts "tuning" — never the "governance" alias group — into `degradedFacets`.
    expect(markHydrationDependentResult("tuning:revisions", { overrides: [] }, ["tuning"])).toEqual({
      overrides: [],
      resultConfidence: "degraded"
    });
    expect(markHydrationDependentResult("tuning:revisions", { overrides: [] }, ["approvals"])).toEqual({
      overrides: []
    });
  });

  it("keeps non-degraded zero-row reads plain and clean", () => {
    const payload = { receipts: [] };
    const before = JSON.stringify(payload);
    const result = markHydrationDependentResult("receipts", payload, []);

    expect(result).toBe(payload);
    expect(JSON.stringify(result)).toBe(before);
  });

  it("keeps every clean successful read byte-identical", () => {
    const payload = {
      receipts: [{ id: "receipt_1", status: "executed" }],
      nested: { order: ["a", "b"] }
    };
    const before = JSON.stringify(payload);
    const result = markHydrationDependentResult("receipts", payload, ["documents"]);

    expect(result).toBe(payload);
    expect(JSON.stringify(result)).toBe(before);
  });

  it("removes the old bare-empty document search behavior under document degradation", async () => {
    const result = await handleDocumentsCommand({
      command: "document-search",
      flags: { surface: "codex", query: "missing needle" },
      runtimeStore: emptyStore(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      degradedFacets: ["documents"]
    }) as { items: unknown[]; resultConfidence?: string };

    expect(result.items).toEqual([]);
    expect(result.resultConfidence).toBe("degraded");
  });

  it("marks document list only when documents hydration degraded", async () => {
    const store = emptyStore();
    const degraded = await handleDocumentsCommand({
      command: "documents",
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      degradedFacets: ["documents"]
    }) as { documents: unknown[]; resultConfidence?: string };
    const clean = await handleDocumentsCommand({
      command: "documents",
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      degradedFacets: []
    }) as { documents: unknown[]; resultConfidence?: string };

    expect(degraded.resultConfidence).toBe("degraded");
    expect(clean.resultConfidence).toBeUndefined();
  });

  it.each(["task:messages", "tasks-list", "tasks:list"])(
    "marks %s only when executionControl hydration degraded",
    async (command) => {
      const store = emptyStore();
      const degraded = await handleDelegationCommand(
        delegationInput(store, command, ["executionControl"])
      ) as { resultConfidence?: string };
      const clean = await handleDelegationCommand(
        delegationInput(store, command)
      ) as { resultConfidence?: string };

      expect(degraded.resultConfidence).toBe("degraded");
      expect(clean.resultConfidence).toBeUndefined();
    }
  );

  it("marks scratchpad list only when scratchpad hydration degraded", () => {
    const store = emptyStore();
    const base = {
      argv: ["scratchpad", "list"],
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    };
    const degraded = handleScratchpadCommand({
      ...base,
      degradedFacets: ["scratchpad"]
    }) as { resultConfidence?: string };
    const clean = handleScratchpadCommand({
      ...base,
      degradedFacets: []
    }) as { resultConfidence?: string };

    expect(degraded.resultConfidence).toBe("degraded");
    expect(clean.resultConfidence).toBeUndefined();
  });
});

describe("degraded document lookup honesty", () => {
  it("replaces false not-found with a retryable degradation error", async () => {
    await expect(handleDocumentsCommand({
      command: "document-content",
      flags: { surface: "codex", documentId: "doc_missing" },
      runtimeStore: emptyStore(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      degradedFacets: ["documents"]
    })).rejects.toThrow(/possibly degraded: documents failed to hydrate — retry/i);
  });

  it("preserves the real not-found error when document hydration was complete", async () => {
    await expect(handleDocumentsCommand({
      command: "document-content",
      flags: { surface: "codex", documentId: "doc_missing" },
      runtimeStore: emptyStore(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      degradedFacets: []
    })).rejects.toThrow(/Document doc_missing was not found in scope\./);
  });
});

describe("possiblyDegradedNotFoundError unit tests", () => {
  it("returns original error untouched when facet is not in degradedFacets", () => {
    const originalError = new Error("Document missing: not found in index");
    const result = possiblyDegradedNotFoundError(originalError, "documents", ["memory", "skills"]);
    expect(result).toBe(originalError);
  });

  it("returns original error untouched when error message does not match 'not found'", () => {
    const originalError = new Error("Permission denied for documents read");
    const result = possiblyDegradedNotFoundError(originalError, "documents", ["documents"]);
    expect(result).toBe(originalError);
  });

  it("wraps 'not found' errors with retryable degradation when facet is degraded", () => {
    const originalError = new Error("Item doc_123 was not found");
    const result = possiblyDegradedNotFoundError(originalError, "documents", ["documents"]);

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe(
      "possibly degraded: documents failed to hydrate — retry (Item doc_123 was not found)"
    );
    expect((result as Error & { cause?: unknown }).cause).toBe(originalError);
  });

  it("handles case-insensitive 'not found' patterns", () => {
    const originalErrorUpper = new Error("RESOURCE NOT FOUND");
    const resultUpper = possiblyDegradedNotFoundError(originalErrorUpper, "memory", ["memory"]);

    expect(resultUpper).toBeInstanceOf(Error);
    expect((resultUpper as Error).message).toBe(
      "possibly degraded: memory failed to hydrate — retry (RESOURCE NOT FOUND)"
    );
  });

  it("handles non-Error input types correctly", () => {
    const stringErr = "raw query result: NOT FOUND";
    const resultString = possiblyDegradedNotFoundError(stringErr, "worklog", ["worklog"]);
    expect(resultString).toBeInstanceOf(Error);
    expect((resultString as Error).message).toBe(
      "possibly degraded: worklog failed to hydrate — retry (raw query result: NOT FOUND)"
    );
    expect((resultString as Error & { cause?: unknown }).cause).toBe(stringErr);

    const customObj = { toString: () => "record not found" };
    const resultObj = possiblyDegradedNotFoundError(customObj, "goals", ["goals"]);
    expect(resultObj).toBeInstanceOf(Error);
    expect((resultObj as Error).message).toBe(
      "possibly degraded: goals failed to hydrate — retry (record not found)"
    );
    expect((resultObj as Error & { cause?: unknown }).cause).toBe(customObj);

    const nonMatchingObj = { message: "not found" }; // String(nonMatchingObj) is "[object Object]"
    const resultNonMatch = possiblyDegradedNotFoundError(nonMatchingObj, "goals", ["goals"]);
    expect(resultNonMatch).toBe(nonMatchingObj);
  });

  it("uses currentHydrationTiming().degradedFacets as default degradedFacets argument", () => {
    resetHydrationTiming();
    const originalError = new Error("document not found");

    // With reset hydration timing (empty degradedFacets), default argument yields no degradation
    const cleanResult = possiblyDegradedNotFoundError(originalError, "documents");
    expect(cleanResult).toBe(originalError);
  });
});
