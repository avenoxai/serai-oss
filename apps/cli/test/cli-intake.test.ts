import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  type ScratchpadNote
} from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { handleHarnessReportCommand } from "../src/handlers/harness-report.js";
import { handleIntakeCommandWithPersistence } from "../src/handlers/intake.js";
import {
  handleReportToolIssueCommandWithPersistence,
  handleScratchpadCommand,
  handleScratchpadCommandWithPersistence,
  resolveObservationContent
} from "../src/handlers/scratchpad.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

function intake(
  store: InMemoryHubStore,
  flags: Record<string, unknown>
): Promise<unknown> {
  return handleIntakeCommandWithPersistence({
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    flushRuntimeStore: async () => undefined,
    ...SCOPE
  });
}

function scratchpadWrite(
  store: InMemoryHubStore,
  flags: Record<string, unknown>
): Promise<unknown> {
  return handleScratchpadCommandWithPersistence({
    argv: ["scratchpad", "write"],
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    flushRuntimeStore: async () => undefined,
    ...SCOPE
  });
}

describe("unified CLI intake", () => {
  it("reads shell-sensitive bodies from files across intake and both aliases", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-observation-content-"));
    const contentFile = join(directory, "body.md");
    const body = "Backticks `stay literal`, $() stays literal,\nand newlines survive.";
    writeFileSync(contentFile, body, "utf8");
    try {
      const intakeStore = freshStore();
      const scratchpadStore = freshStore();
      const issueStore = freshStore();
      await intake(intakeStore, { contentFile });
      await scratchpadWrite(scratchpadStore, { contentFile });
      await handleReportToolIssueCommandWithPersistence({
        argv: ["report-tool-issue"],
        flags: { surface: "codex", tool: "native.file-test", contentFile },
        runtimeStore: issueStore,
        flushRuntimeStore: async () => undefined,
        ...SCOPE
      });
      expect(intakeStore.snapshot().scratchpadNotes[0]?.body).toBe(body);
      expect(scratchpadStore.snapshot().scratchpadNotes[0]?.body).toBe(body);
      expect(issueStore.snapshot().scratchpadNotes[0]?.body).toBe(body);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("supports --contentFile - through the shared stdin sentinel", async () => {
    await expect(resolveObservationContent(
      { contentFile: "-" },
      "intake",
      async () => "stdin `literal`\nsecond line"
    )).resolves.toBe("stdin `literal`\nsecond line");
  });

  it.each([
    [{}, "neither source"],
    [{ content: "inline", contentFile: "body.md" }, "both sources"]
  ])("rejects %s when exactly one content source is required (%s)", async (flags, _label) => {
    await expect(resolveObservationContent(flags, "intake", async () => "unused"))
      .rejects.toThrow("intake requires exactly one of --content or --contentFile.");
  });

  it("persists the same session/task/run and surface attribution as both aliases", async () => {
    const store = freshStore();
    await handleIntakeCommandWithPersistence({
      flags: {
        surface: "codex",
        content: "Attributed top-level intake.",
        session: "session_top_level_intake",
        taskId: "11111111-2222-3333-4444-555555555555",
        runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
      },
      surfaceResolution: {
        surface: "codex",
        source: "flag",
        observedMedium: "omp",
        observedMedia: ["omp"]
      },
      runtimeStore: store,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    });

    expect(store.snapshot().scratchpadNoteOccurrences[0]).toMatchObject({
      surface: "codex",
      sessionId: "session_top_level_intake",
      taskId: "11111111-2222-3333-4444-555555555555",
      runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    });
    expect(store.snapshot().scratchpadNotes[0]?.metadata).toMatchObject({
      surfaceProvenance: {
        requested: "codex",
        source: "flag-explicit",
        observedMedium: "omp",
        observedMedia: ["omp"]
      }
    });
  });

  it("passes through every canonical envelope field and keeps human rendering out of JSON", async () => {
    const store = freshStore();
    await intake(store, {
      content: "Existing approval observation.",
      kind: "bug",
      area: "approvals"
    });

    const result = await intake(store, {
      content: "A second approval observation.",
      kind: "bug",
      area: "approvals",
      title: "Second approval observation",
      labels: "ux,reliability"
    }) as {
      noteId: string;
      canonicalNoteId: string;
      outcome: string;
      occurrenceCount: number;
      firstSeenAt: string;
      lastSeenAt: string;
      similarOpen: Array<{ id: string; title: string; area?: string; occurrenceCount: number }>;
      humanLines: string[];
    };

    expect(Object.keys(result).sort()).toEqual([
      "canonicalNoteId",
      "firstSeenAt",
      "lastSeenAt",
      "noteId",
      "occurrenceCount",
      "outcome",
      "similarOpen"
    ]);
    expect(result).toMatchObject({
      canonicalNoteId: result.noteId,
      outcome: "created",
      occurrenceCount: 1,
      firstSeenAt: expect.stringMatching(/Z$/),
      lastSeenAt: expect.stringMatching(/Z$/),
      similarOpen: [{
        id: expect.any(String),
        title: "Existing approval observation.",
        area: "approvals",
        occurrenceCount: 1
      }]
    });
    const snapshot = store.snapshot();
    const receipt = snapshot.receipts.at(-1);
    const occurrence = snapshot.scratchpadNoteOccurrences.find((item) => item.noteId === result.noteId);
    expect(receipt?.toolName).toBe("hub_scratchpad_write");
    expect(occurrence).toBeDefined();
    expect(result.humanLines).toEqual([
      "intake outcome=created occurrenceCount=1",
      `note=${result.noteId} canonical=${result.canonicalNoteId}`,
      `receipt=${receipt?.id} occurrence=${occurrence?.id}`,
      "similar open: Existing approval observation."
    ]);
  });

  it("routes intake and both aliases through the same atomic store seam", async () => {
    const intakeStore = freshStore();
    const scratchpadStore = freshStore();
    const issueStore = freshStore();
    const intakeCall = vi.spyOn(intakeStore, "intakeScratchpadNote");
    const scratchpadCall = vi.spyOn(scratchpadStore, "intakeScratchpadNote");
    const issueCall = vi.spyOn(issueStore, "intakeScratchpadNote");

    await intake(intakeStore, { content: "Unified path.", labels: "dx,reliability" });
    const scratchpadResult = await scratchpadWrite(scratchpadStore, {
      content: "Alias path.",
      labels: "dx,reliability"
    }) as { note: ScratchpadNote };
    const issueResult = await handleReportToolIssueCommandWithPersistence({
      argv: ["report-tool-issue"],
      flags: {
        surface: "codex",
        tool: "native.test",
        content: "Issue alias path.",
        labels: "tooling,reliability"
      },
      runtimeStore: issueStore,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { issue: ScratchpadNote };

    expect(intakeCall).toHaveBeenCalledTimes(1);
    expect(scratchpadCall).toHaveBeenCalledTimes(1);
    expect(issueCall).toHaveBeenCalledTimes(1);
    expect(scratchpadResult.note.labels).toEqual(["dx", "reliability"]);
    expect(issueResult.issue.labels).toEqual(["reliability", "tooling"]);
  });

  it("returns replayed for a repeated idempotency key without inflating occurrences", async () => {
    const store = freshStore();
    const flags = {
      content: "Replay-safe observation.",
      idempotencyKey: "cli-intake-replay-1"
    };
    const created = await intake(store, flags) as { noteId: string; outcome: string; occurrenceCount: number };
    const replayed = await intake(store, flags) as { noteId: string; outcome: string; occurrenceCount: number };

    expect(created).toMatchObject({ outcome: "created", occurrenceCount: 1 });
    expect(replayed).toMatchObject({
      noteId: created.noteId,
      outcome: "replayed",
      occurrenceCount: 1
    });
  });

  it("routes harness-report to the existing handler unchanged", async () => {
    const report = JSON.stringify({
      schemaVersion: "harness-run-report.v1",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: "codex",
      sessionId: "session_intake_harness",
      status: "succeeded",
      summary: "Harness report through intake.",
      receiptIds: [],
      changedFiles: [],
      checks: [{ command: "pnpm test", status: "passed" }],
      warnings: [],
      nextActions: [],
      safeOutput: { gate: "green" },
      createdAt: "2026-07-24T12:00:00.000Z"
    });
    const directStore = freshStore();
    const intakeStore = freshStore();
    const direct = handleHarnessReportCommand({
      flags: { content: report },
      runtimeStore: directStore,
      ...SCOPE
    }) as { receipt: { toolName: string }; warRoomEvent: { eventType: string } };
    const unified = await intake(intakeStore, {
      face: "harness-report",
      content: report
    }) as typeof direct;

    expect(unified).toMatchObject({
      receipt: { toolName: direct.receipt.toolName },
      warRoomEvent: { eventType: direct.warRoomEvent.eventType }
    });
  });

  it("surfaces core label validation and rejects empty content", async () => {
    const store = freshStore();
    await expect(intake(store, {
      content: "Too many labels.",
      labels: "optimization,performance,reliability,ux,dx,docs,security,tooling,integration"
    })).rejects.toThrow("Scratchpad labels must contain at most 8 unique labels.");
    await expect(intake(store, {
      content: "Long label.",
      labels: `component:${"x".repeat(41)}`
    })).rejects.toThrow(/^Invalid scratchpad label/);
    await expect(intake(store, { content: "  " }))
      .rejects.toThrow("intake observation body must be non-empty.");
  });
});

describe("scratchpad DTO list parity", () => {
  it("plumbs every additive filter into ScratchpadListItem output", () => {
    const store = freshStore();
    const base = store.createScratchpadNote({
      dataset: store.snapshot(),
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      area: "approvals",
      severity: "high",
      body: "Canonical recurring issue.",
      now: "2026-07-24T10:00:00.000Z"
    }).record;
    store.appendScratchpadNote({
      ...base,
      labels: ["reliability", "ux"],
      occurrenceCount: 3,
      firstSeenAt: "2026-07-23T10:00:00.000Z",
      lastSeenAt: "2026-07-24T10:00:00.000Z"
    });
    const duplicateBase = store.createScratchpadNote({
      dataset: store.snapshot(),
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      area: "approvals",
      severity: "high",
      body: "Duplicate issue.",
      now: "2026-07-24T11:00:00.000Z"
    }).record;
    store.appendScratchpadNote({
      ...duplicateBase,
      labels: ["reliability", "ux"],
      occurrenceCount: 4,
      duplicateOfId: base.id
    });

    const result = handleScratchpadCommand({
      argv: [
        "scratchpad",
        "list",
        "--face",
        "scratchpad",
        "--labels",
        "ux,reliability",
        "--severity",
        "high",
        "--minOccurrenceCount",
        "2",
        "--updatedSince",
        "2026-07-24T09:00:00.000Z",
        "--canonicalOnly"
      ],
      flags: {
        face: "scratchpad",
        labels: "ux,reliability",
        severity: "high",
        minOccurrenceCount: 2,
        updatedSince: "2026-07-24T09:00:00.000Z",
        canonicalOnly: true
      },
      runtimeStore: store,
      ...SCOPE
    }) as { scratchpad: Array<Record<string, unknown>>; totalCount: number; returnedCount: number; truncated: boolean };

    expect(result.scratchpad).toEqual([expect.objectContaining({
      id: base.id,
      face: "scratchpad",
      severity: "high",
      labels: ["reliability", "ux"],
      occurrenceCount: 3
    })]);
    expect(result.scratchpad[0]).not.toHaveProperty("body");
    expect(result.scratchpad[0]).toHaveProperty("reporterActorIds");
    expect(result).toMatchObject({ totalCount: 1, returnedCount: 1, truncated: false });
  });

  it("keeps legacy note rows intact while adding the summary envelope", () => {
    const store = freshStore();
    const note = store.createScratchpadNote({
      dataset: store.snapshot(),
      ...SCOPE,
      surface: "codex",
      body: "Legacy list shape."
    }).record;
    const result = handleScratchpadCommand({
      argv: ["scratchpad", "list"],
      flags: {},
      runtimeStore: store,
      ...SCOPE
    }) as { scratchpad: ScratchpadNote[]; totalCount: number; returnedCount: number; truncated: boolean };

    expect(result).toEqual({ scratchpad: [note], totalCount: 1, returnedCount: 1, truncated: false });
    expect(result.scratchpad[0]).toHaveProperty("body", "Legacy list shape.");
    expect(result.scratchpad[0]).not.toHaveProperty("face");
  });

  it("returns count-only facet rollups without dumping note DTOs", () => {
    const store = freshStore();
    for (const [index, [kind, severity]] of ([["bug", "high"], ["bug", "high"], ["friction", "low"]] as const).entries()) {
      store.createScratchpadNote({
        dataset: store.snapshot(),
        ...SCOPE,
        surface: "codex",
        kind,
        severity,
        body: `${kind} ${severity} ${index}`
      });
    }

    const result = handleScratchpadCommand({
      argv: ["scratchpad", "list", "--countOnly", "--groupBy", "kind"],
      flags: { countOnly: true, groupBy: "kind" },
      runtimeStore: store,
      ...SCOPE
    }) as Record<string, unknown>;

    expect(result).toEqual({
      totalCount: 3,
      returnedCount: 0,
      truncated: true,
      groupBy: "kind",
      groups: [
        { value: "bug", count: 2 },
        { value: "friction", count: 1 }
      ]
    });
    expect(result).not.toHaveProperty("scratchpad");
  });
});

describe("scratchpad merge", () => {
  function seed(store: InMemoryHubStore, body: string): ScratchpadNote {
    return store.createScratchpadNote({
      dataset: store.snapshot(),
      ...SCOPE,
      surface: "codex",
      body
    }).record;
  }

  it("sets only the duplicate link and keeps both notes", () => {
    const store = freshStore();
    const duplicate = seed(store, "Duplicate");
    const canonical = seed(store, "Canonical");
    const result = handleScratchpadCommand({
      argv: ["scratchpad", "merge", duplicate.id, "--into", canonical.id],
      flags: { into: canonical.id },
      runtimeStore: store,
      ...SCOPE
    }) as {
      duplicate: ScratchpadNote;
      canonical: ScratchpadNote;
      receipt: { toolName: string };
    };

    expect(result.duplicate).toMatchObject({ id: duplicate.id, duplicateOfId: canonical.id });
    expect(result.canonical).toEqual(canonical);
    expect(result.receipt.toolName).toBe("hub_scratchpad_merge");
    expect(store.snapshot().scratchpadNotes).toHaveLength(2);
  });

  it("rejects self-merge and converts missing ids to a stable problem envelope", () => {
    const store = freshStore();
    const note = seed(store, "Only note");
    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "merge", note.id, "--into", note.id],
      flags: { into: note.id },
      runtimeStore: store,
      ...SCOPE
    })).toThrow("scratchpad merge requires different duplicate and canonical note ids.");

    let problem;
    try {
      handleScratchpadCommand({
        argv: ["scratchpad", "merge", "missing-duplicate", "--into", note.id],
        flags: { into: note.id },
        runtimeStore: store,
        ...SCOPE
      });
    } catch (error) {
      problem = asCliProblem(error);
    }
    expect({ error: problem }).toEqual({
      error: {
        code: "scratchpad_note_not_found",
        message: "Scratchpad duplicate note not found in workspace/project scope.",
        noteId: "missing-duplicate",
        role: "duplicate",
        retryable: false
      }
    });

    problem = undefined;
    try {
      handleScratchpadCommand({
        argv: ["scratchpad", "merge", note.id, "--into", "missing-canonical"],
        flags: { into: "missing-canonical" },
        runtimeStore: store,
        ...SCOPE
      });
    } catch (error) {
      problem = asCliProblem(error);
    }
    expect({ error: problem }).toEqual({
      error: {
        code: "scratchpad_note_not_found",
        message: "Scratchpad canonical note not found in workspace/project scope.",
        noteId: "missing-canonical",
        role: "canonical",
        retryable: false
      }
    });
  });

  it.each(["note-503", "note-timeout", "service unavailable", "ECONNRESET"])(
    "answers a missing merge id %s as a non-retryable scratchpad_note_not_found",
    (missing) => {
      const store = freshStore();
      const note = seed(store, "Only note");
      for (const [argv, flags, role] of [
        [["scratchpad", "merge", missing, "--into", note.id], { into: note.id }, "duplicate"],
        [["scratchpad", "merge", note.id, "--into", missing], { into: missing }, "canonical"]
      ] as const) {
        let problem;
        try {
          handleScratchpadCommand({ argv: [...argv], flags: { ...flags }, runtimeStore: store, ...SCOPE });
        } catch (error) {
          problem = asCliProblem(error);
        }
        expect(problem).toMatchObject({ code: "scratchpad_note_not_found", noteId: missing, role, retryable: false });
      }
    }
  );
});

describe("scratchpad kind and severity membership", () => {
  // `hub intake` already refuses an unknown kind/severity; the scratchpad write, list and
  // report-tool-issue paths used to drop it silently (default kind persisted, filter ignored).
  it("refuses an unknown kind or severity on scratchpad write", async () => {
    const store = freshStore();
    await expect(scratchpadWrite(store, { content: "note", kind: "bogus" })).rejects.toThrow(
      'Unknown scratchpad kind "bogus". Expected one of: friction, bug, improvement, idea, praise'
    );
    await expect(scratchpadWrite(store, { content: "note", severity: "urgent" })).rejects.toThrow(
      'Unknown scratchpad severity "urgent". Expected one of: low, medium, high'
    );
    expect(store.snapshot().scratchpadNotes).toHaveLength(0);
  });

  it("refuses an unknown kind or severity filter on scratchpad list", () => {
    const store = freshStore();
    const list = (flags: Record<string, unknown>) =>
      handleScratchpadCommand({ argv: ["scratchpad", "list"], flags, runtimeStore: store, ...SCOPE });
    expect(() => list({ kind: "bogus" })).toThrow('Unknown scratchpad kind "bogus"');
    expect(() => list({ severity: "urgent" })).toThrow('Unknown scratchpad severity "urgent"');
  });

  it("refuses an unknown severity on report-tool-issue", async () => {
    const store = freshStore();
    await expect(
      handleReportToolIssueCommandWithPersistence({
        argv: ["report-tool-issue"],
        flags: { surface: "codex", tool: "hub_x", content: "it broke", severity: "urgent" },
        runtimeStore: store,
        flushRuntimeStore: async () => undefined,
        ...SCOPE
      })
    ).rejects.toThrow('Unknown scratchpad severity "urgent"');
  });
});
