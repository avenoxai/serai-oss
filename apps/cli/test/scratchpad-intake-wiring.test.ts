import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  pendingScratchpadAudit
} from "@serai/core";
import {
  handleReportToolIssueCommandWithPersistence,
  handleScratchpadCommandWithPersistence
} from "../src/handlers/scratchpad.js";
import { resolveCommandSurface } from "../src/surface-resolution.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

/** The persisted spelling of a resolver source, for a caller that did not pass --surface itself. */
function provenanceSourceOf(source: string): string {
  return source === "env" ? "runtime-detected" : source === "enrollment" ? "agent-enrollment" : source === "flag" ? "flag-explicit" : "default";
}

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

describe("CLI scratchpad intake wiring", () => {
  it("identifies a deduplicated occurrence and attributes it to the submitting session", async () => {
    const store = freshStore();
    const write = (session: string) => handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", kind: "bug", area: "intake", content: "Repeated observation.", session },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as Promise<{ note: { id: string; sessionId?: string }; outcome: string; occurrenceCount: number; occurrenceId: string; sessionId: string }>;
    const first = await write("session_first");
    const second = await write("session_second");

    expect(first.outcome).toBe("created");
    expect(second).toMatchObject({ outcome: "aggregated", occurrenceCount: 2, sessionId: "session_second" });
    expect(second.note.id).toBe(first.note.id);
    expect(second.occurrenceId).not.toBe(first.occurrenceId);
    expect(second.note.sessionId).toBe("session_first");
  });
  it("persists session/task/run attribution and truthful surface provenance for both alias faces", async () => {
    const scratchpadStore = freshStore();
    const issueStore = freshStore();
    const correlation = {
      session: "session_cli_attribution",
      taskId: "11111111-2222-3333-4444-555555555555",
      runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    };
    const surfaceResolution = {
      surface: "claude-code" as const,
      source: "env" as const,
      observedMedium: "claude-code" as const,
      observedMedia: ["claude-code" as const]
    };

    const scratchpad = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "claude-code", content: "Attributed scratchpad alias.", ...correlation },
      surfaceResolution,
      runtimeStore: scratchpadStore,
      flushRuntimeStore: async () => undefined,
      ...SCOPE,
      actorId: "agent_claude_code"
    }) as { note: { metadata?: Record<string, unknown> } };
    const issue = await handleReportToolIssueCommandWithPersistence({
      argv: ["report-tool-issue"],
      flags: { surface: "claude-code", tool: "native.test", content: "Attributed issue alias.", ...correlation },
      surfaceResolution,
      runtimeStore: issueStore,
      flushRuntimeStore: async () => undefined,
      ...SCOPE,
      actorId: "agent_claude_code"
    }) as { issue: { metadata?: Record<string, unknown> } };

    for (const [store, note] of [[scratchpadStore, scratchpad.note], [issueStore, issue.issue]] as const) {
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(1);
      expect(store.snapshot().scratchpadNoteOccurrences[0]).toMatchObject({
        surface: "claude-code",
        sessionId: correlation.session,
        taskId: correlation.taskId,
        runId: correlation.runId
      });
      expect(note.metadata).toMatchObject({
        surfaceProvenance: {
          requested: "claude-code",
          source: "runtime-detected",
          observedMedium: "claude-code",
          observedMedia: ["claude-code"]
        }
      });
    }
  });

  it("persists every observed medium on a corroborated no-conflict row", async () => {
    const store = freshStore();
    const env = {
      SERAI_INVOKING_SURFACE: "codex",
      SERAI_RUNTIME_MEDIUM: "omp",
      CLAUDECODE: "1"
    };
    const surfaceResolution = resolveCommandSurface({ enrollmentSurface: "codex", env });
    expect(surfaceResolution.conflict).toBeUndefined();

    const result = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", content: "Multiple runtime signals." },
      surfaceResolution,
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { note: { metadata?: { surfaceProvenance?: Record<string, unknown> } } };

    expect(result.note.metadata?.surfaceProvenance).toEqual({
      requested: "codex",
      source: "runtime-detected",
      observedMedium: "omp",
      observedMedia: ["omp", "claude-code"]
    });
  });

  // `scratchpad write` is covered by the argument preflight; `report-tool-issue` has no preflight
  // spec, so before the handler checked the value a scalar or array was dropped without a word.
  it.each(["42", '["array"]', '"text"', "not json"])(
    "rejects non-object --metadata %s on both alias faces without writing a note",
    async (metadata) => {
      const store = freshStore();
      const common = { runtimeStore: store, flushRuntimeStore: async () => undefined, ...SCOPE };

      await expect(handleScratchpadCommandWithPersistence({
        argv: ["scratchpad", "write"],
        flags: { surface: "codex", content: "Scalar metadata.", metadata },
        ...common
      })).rejects.toThrow(/^--metadata must be a JSON object\.$/);
      await expect(handleReportToolIssueCommandWithPersistence({
        argv: ["report-tool-issue"],
        flags: { surface: "codex", tool: "native.test", content: "Scalar metadata.", metadata },
        ...common
      })).rejects.toThrow(/^--metadata must be a JSON object\.$/);

      expect(store.snapshot().scratchpadNotes).toEqual([]);
      expect(store.snapshot().scratchpadNoteOccurrences).toEqual([]);
    }
  );

  it.each([undefined, ""])("treats an absent or empty --metadata (%j) as no caller metadata", async (metadata) => {
    const store = freshStore();

    const result = await handleReportToolIssueCommandWithPersistence({
      argv: ["report-tool-issue"],
      flags: { surface: "codex", tool: "native.test", content: "No caller metadata.", ...(metadata === undefined ? {} : { metadata }) },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { issue: { metadata?: Record<string, unknown> } };

    expect(result.issue.metadata).toMatchObject({ reportKind: "tool-issue", toolName: "native.test" });
    expect(store.snapshot().scratchpadNotes).toHaveLength(1);
  });

  it("never lets --metadata supply the observed media: the row records what the resolver saw", async () => {
    const store = freshStore();
    const surfaceResolution = resolveCommandSurface({ enrollmentSurface: "codex", env: { CLAUDECODE: "1" } });
    expect(surfaceResolution.conflict).toBeDefined();

    const result = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: {
        surface: "codex",
        content: "Caller-supplied provenance.",
        metadata: JSON.stringify({
          kept: "caller metadata survives",
          surfaceProvenance: { requested: "codex", source: "flag-explicit", observedMedium: "codex", observedMedia: ["codex"] }
        })
      },
      surfaceResolution,
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { note: { metadata?: Record<string, unknown> } };

    expect(result.note.metadata?.kept).toBe("caller metadata survives");
    expect(result.note.metadata?.surfaceProvenance).toMatchObject({
      source: provenanceSourceOf(surfaceResolution.source),
      observedMedium: "claude-code",
      observedMedia: ["claude-code"]
    });
    expect(JSON.stringify(result.note.metadata?.surfaceProvenance)).not.toContain("flag-explicit");
  });

  it("keeps the clean write response keys byte-stable while routing through intakeObservation", async () => {
    const store = freshStore();
    const intake = vi.spyOn(store, "intakeScratchpadNote");
    const result = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", kind: "bug", area: "intake", content: "Clean intake." },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as Record<string, unknown>;

    expect(intake).toHaveBeenCalledTimes(1);
    expect(Object.keys(result).sort()).toEqual(["durability", "humanLines", "note", "occurrenceCount", "occurrenceId", "outcome", "receipt", "sessionId"]);
    expect(result).toMatchObject({
      durability: "confirmed",
      receipt: { toolName: "hub_scratchpad_write", status: "executed" }
    });
  });

  it("retains the honest warning and durable marker when receipt persistence fails", async () => {
    const store = freshStore();
    let flushes = 0;
    const result = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: {
        surface: "codex",
        kind: "bug",
        area: "intake",
        content: "The note survives the receipt failure."
      },
      runtimeStore: store,
      flushRuntimeStore: async () => {
        flushes += 1;
        if (flushes === 3) throw new Error("tool_call_receipts insert failed: TimeoutError");
      },
      ...SCOPE
    }) as {
      note: { id: string };
      receipt: null;
      warning: string;
      durability: string;
      humanLines: string[];
    };

    expect(Object.keys(result).sort()).toEqual([
      "durability",
      "humanLines",
      "note",
      "occurrenceCount",
      "occurrenceId",
      "outcome",
      "receipt",
      "sessionId",
      "warning"
    ]);
    expect(result.receipt).toBeNull();
    expect(result.warning).toMatch(
      /^note persisted; receipt append failed: tool_call_receipts insert failed: TimeoutError; pending audit marker retained/
    );
    expect(pendingScratchpadAudit(
      store.snapshot().scratchpadNotes.find((note) => note.id === result.note.id)!
    )).toMatchObject({ status: "pending" });
  });

  it("routes report-tool-issue through the same intake seam and preserves its response face", async () => {
    const store = freshStore();
    const intake = vi.spyOn(store, "intakeScratchpadNote");
    const result = await handleReportToolIssueCommandWithPersistence({
      argv: ["report-tool-issue"],
      flags: {
        surface: "codex",
        tool: "mcp__test__broken",
        content: "The tool returned a malformed payload."
      },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as Record<string, unknown>;

    expect(intake).toHaveBeenCalledTimes(1);
    expect(Object.keys(result).sort()).toEqual(["durability", "humanLines", "issue", "occurrenceCount", "occurrenceId", "outcome", "receipt", "sessionId"]);
    expect(result).toMatchObject({
      issue: { area: "tool:mcp__test__broken" },
      receipt: { toolName: "hub_report_tool_issue", status: "executed" }
    });
  });

  it("defaults reconciliation to dry-run, applies only with --apply, and is idempotent", async () => {
    const store = freshStore();
    let flushes = 0;
    await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", content: "Needs audit repair." },
      runtimeStore: store,
      flushRuntimeStore: async () => {
        flushes += 1;
        if (flushes === 3) throw new Error("receipt unavailable");
      },
      ...SCOPE
    });

    const dryRun = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "reconcile-audits"],
      flags: { surface: "codex" },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { reconciliation: { dryRun: boolean; pending: number; appended: number } };
    expect(dryRun.reconciliation).toMatchObject({ dryRun: true, pending: 1, appended: 0 });

    const appendReceipt = vi.spyOn(store, "appendReceipt");
    const applied = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "reconcile-audits"],
      flags: { surface: "codex", apply: true },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { reconciliation: { dryRun: boolean; pending: number; appended: number; cleared: number } };
    expect(applied.reconciliation).toMatchObject({
      dryRun: false,
      pending: 1,
      appended: 0,
      alreadyRecorded: 1,
      cleared: 1
    });

    const replay = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "reconcile-audits"],
      flags: { surface: "codex", apply: true },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { reconciliation: { pending: number; appended: number } };
    expect(replay.reconciliation).toMatchObject({ pending: 0, appended: 0 });
    expect(appendReceipt).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(2);
  });

  it("rejects contradictory reconcile modes with an exact message", async () => {
    const store = freshStore();
    await expect(handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "reconcile-audits"],
      flags: { surface: "codex", apply: true, dryRun: true },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    })).rejects.toThrow(
      /^scratchpad reconcile-audits accepts either --dryRun or --apply, not both\.$/
    );
  });

  it("fails closed on a degraded pending-marker snapshot with an exact retryable message", async () => {
    const store = freshStore();
    Object.assign(store, {
      lastHydrationDegrade: {
        facets: ["executionControl"],
        reason: "scratchpad_notes select timed out"
      }
    });

    await expect(handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "reconcile-audits"],
      flags: { surface: "codex", apply: true },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    })).rejects.toThrow(
      /^scratchpad reconcile-audits cannot safely inspect pending markers from a degraded executionControl snapshot: scratchpad_notes select timed out\. Retry after authoritative hydration recovers; no audit was reconciled\.$/
    );
  });
});
