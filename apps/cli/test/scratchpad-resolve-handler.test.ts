import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { asCliProblem, type CliProblem } from "../src/cli-problem.js";
import {
  handleScratchpadCommand,
  handleScratchpadCommandWithPersistence,
  storeFlushAlreadyFinalized
} from "../src/handlers/scratchpad.js";

// Fast handler-level coverage of the `scratchpad resolve` subverb with an injected real store
// (no subprocess, no Supabase). Mirrors the injected-deps pattern in sync-handler.test.ts.
function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  return new InMemoryHubStore(dataset);
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

function write(store: InMemoryHubStore, content: string): { note: { id: string; status: string } } {
  return handleScratchpadCommand({
    argv: ["scratchpad", "write"],
    flags: { content, surface: "codex", kind: "bug" },
    runtimeStore: store,
    ...SCOPE
  }) as { note: { id: string; status: string } };
}

/** The failure envelope the CLI renders for a refused resolve/reopen. */
function missProblem(store: InMemoryHubStore, argv: string[], flags: Record<string, unknown>): CliProblem {
  let thrown: unknown;
  try {
    handleScratchpadCommand({ argv, flags, runtimeStore: store, ...SCOPE });
  } catch (error) {
    thrown = error;
  }
  expect(thrown, "the command was expected to refuse").toBeInstanceOf(Error);
  return asCliProblem(thrown);
}

describe("handleScratchpadCommand resolve/reopen subverbs", () => {
  it("resolves a note by positional id and returns a hub_scratchpad_resolve receipt", () => {
    const store = freshStore();
    const { note } = write(store, "hook-stop demanded a hub token");
    expect(note.status).toBe("open");

    const result = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      flags: { surface: "codex", reason: "fixed in F6" },
      runtimeStore: store,
      ...SCOPE
    }) as {
      note: { id: string; status: string; metadata?: { resolution?: { reason?: string; by?: string } } };
      receipt: { toolName: string; status: string };
    };

    expect(result.note.id).toBe(note.id);
    expect(result.note.status).toBe("resolved");
    expect(result.note.metadata?.resolution?.reason).toBe("fixed in F6");
    expect(result.note.metadata?.resolution?.by).toBe("agent_codex");
    expect(result.receipt.toolName).toBe("hub_scratchpad_resolve");
    expect(result.receipt.status).toBe("executed");
    // The store was mutated in place (not duplicated).
    const persisted = store.snapshot().scratchpadNotes.filter((entry) => entry.id === note.id);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.status).toBe("resolved");
  });

  it("honors an explicit --status wontfix (and ignores the receipt-status 'executed' default)", () => {
    const store = freshStore();
    const { note } = write(store, "won't fix this one");
    const result = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      // status:"executed" is the CLI flag default (a receipt status); only a real scratchpad status wins.
      flags: { surface: "codex", status: "wontfix" },
      runtimeStore: store,
      ...SCOPE
    }) as { note: { status: string } };
    expect(result.note.status).toBe("wontfix");
  });

  it("resolves a unique --ids batch from one hydrated store and preserves one receipt per note", () => {
    const store = freshStore();
    const first = write(store, "first batch note").note;
    const second = write(store, "second batch note").note;

    const result = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", `${first.id},${second.id}`],
      flags: {
        surface: "codex",
        noteIds: `${first.id},${second.id}`,
        reason: "fixed in batch contract"
      },
      runtimeStore: store,
      ...SCOPE
    }) as {
      notes: Array<{ id: string; status: string; metadata?: { resolution?: { reason?: string } } }>;
      receipts: Array<{ toolName: string; status: string }>;
      humanLines: string[];
    };

    expect(result.notes.map((note) => note.id)).toEqual([first.id, second.id]);
    expect(result.notes.every((note) => note.status === "resolved")).toBe(true);
    expect(result.notes.every((note) => note.metadata?.resolution?.reason === "fixed in batch contract")).toBe(true);
    expect(result.receipts).toHaveLength(2);
    expect(result.receipts.every((receipt) => receipt.toolName === "hub_scratchpad_resolve")).toBe(true);
    expect(result.receipts.every((receipt) => receipt.status === "executed")).toBe(true);
    expect(result.humanLines).toEqual(["scratchpad resolved notes=2 status=resolved"]);
  });

  it("returns an exact resumable suffix when a store call fails after a completed prefix", () => {
    const store = freshStore();
    const first = write(store, "completed prefix member").note;
    const second = write(store, "failed suffix member").note;
    const receiptCountBefore = store.snapshot().receipts.length;
    const originalResolve = store.resolveScratchpadNote.bind(store);
    let attempts = 0;
    store.resolveScratchpadNote = ((input) => {
      attempts += 1;
      if (attempts === 2) throw new Error("injected second-store failure");
      return originalResolve(input);
    }) as typeof store.resolveScratchpadNote;

    const partial = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", `${first.id},${second.id}`],
      flags: { surface: "codex", noteIds: `${first.id},${second.id}`, reason: "reviewed batch" },
      runtimeStore: store,
      ...SCOPE
    }) as {
      error: {
        code: string;
        completedIds: string[];
        completedReceiptIds: string[];
        failedId: string;
        failedIdMayBePartiallyApplied: boolean;
        resumeIds: string[];
      };
    };

    expect(partial.error).toMatchObject({
      code: "scratchpad_batch_partial",
      completedIds: [first.id],
      failedId: second.id,
      failedIdMayBePartiallyApplied: true,
      resumeIds: [second.id]
    });
    expect(partial.error.completedReceiptIds).toHaveLength(1);
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === first.id)?.status).toBe("resolved");
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === second.id)?.status).toBe("open");
    expect(store.snapshot().receipts).toHaveLength(receiptCountBefore + 1);

    // Resume only the suffix. The completed prefix is not replayed, so it does not mint a second
    // same-status receipt while the failed member finishes normally.
    store.resolveScratchpadNote = originalResolve;
    handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", partial.error.resumeIds.join(",")],
      flags: { surface: "codex", noteIds: partial.error.resumeIds.join(","), reason: "reviewed batch" },
      runtimeStore: store,
      ...SCOPE
    });
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === second.id)?.status).toBe("resolved");
    expect(store.snapshot().receipts).toHaveLength(receiptCountBefore + 2);
  });

  it("flushes each persisted note+receipt pair and reports the durable prefix on failure", async () => {
    const store = freshStore();
    const first = write(store, "durable prefix member").note;
    const second = write(store, "uncertain failed member").note;
    let flushes = 0;

    const partial = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "resolve", "--ids", `${first.id},${second.id}`],
      flags: { surface: "codex", noteIds: `${first.id},${second.id}`, reason: "durability boundary" },
      runtimeStore: store,
      flushRuntimeStore: async () => {
        flushes += 1;
        if (flushes === 2) throw new Error("injected deferred flush failure");
      },
      ...SCOPE
    }) as {
      error: {
        durableCompletedIds: string[];
        completedIds: string[];
        failedId: string;
        resumeIds: string[];
      };
    };

    expect(flushes).toBe(2);
    expect(partial.error).toMatchObject({
      durableCompletedIds: [first.id],
      completedIds: [first.id],
      failedId: second.id,
      resumeIds: [second.id]
    });
    expect(storeFlushAlreadyFinalized(partial)).toBe(true);
  });

  it("rejects an invalid --ids batch before mutating any note", () => {
    const store = freshStore();
    const first = write(store, "valid member of invalid batch").note;

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", `${first.id},missing-note`],
      flags: { surface: "codex", noteIds: `${first.id},missing-note` },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(expect.objectContaining({
      // The missing id is named in noteIds, not in the message (see the classifier cases below).
      message: "Scratchpad note not found in workspace/project scope; no note was changed.",
      noteIds: ["missing-note"]
    }));

    expect(store.snapshot().scratchpadNotes.find((note) => note.id === first.id)?.status).toBe("open");
  });

  it("answers a missing note id with the scratchpad_note_not_found code that merge uses", () => {
    const store = freshStore();

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", "missing-note"],
      flags: { surface: "codex", noteIds: "missing-note" },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(expect.objectContaining({
      code: "scratchpad_note_not_found",
      noteIds: ["missing-note"]
    }));
  });

  // The CLI builds the failure envelope from the thrown error and runs its message through the
  // transient classifier. A miss that repeated the requested ids let them decide the verdict: a
  // title passed where an id belongs ("timeout-in-fleet-sync") came back as backend_unavailable /
  // retryable, so a caller keying on scratchpad_note_not_found retried a miss that cannot succeed.
  it.each([
    ["resolve <id>", ["scratchpad", "resolve", "timeout-in-fleet-sync"], { surface: "codex" }, "timeout-in-fleet-sync"],
    ["resolve --ids", ["scratchpad", "resolve", "--ids", "note-503"], { surface: "codex", noteIds: "note-503" }, "note-503"],
    [
      "reopen --noteId",
      ["scratchpad", "reopen", "--noteId", "service unavailable"],
      { surface: "codex", noteId: "service unavailable", reason: "still broken" },
      "service unavailable"
    ]
  ])("keeps a %s miss a non-retryable scratchpad_note_not_found whatever the id spells", (_label, argv, flags, id) => {
    const store = freshStore();

    expect(missProblem(store, argv, flags)).toEqual({
      code: "scratchpad_note_not_found",
      message: "Scratchpad note not found in workspace/project scope; no note was changed.",
      noteIds: [id],
      hint: expect.stringContaining("noteIds"),
      retryable: false
    });
  });

  it("lists every missing id of a batch in noteIds, in request order, and changes nothing", () => {
    const store = freshStore();
    const kept = write(store, "valid member between two missing ids").note;
    const ids = `gone-b,${kept.id},gone-a`;

    expect(missProblem(store, ["scratchpad", "resolve", "--ids", ids], { surface: "codex", noteIds: ids })).toMatchObject({
      code: "scratchpad_note_not_found",
      message: "Scratchpad notes not found in workspace/project scope; no note was changed.",
      noteIds: ["gone-b", "gone-a"],
      retryable: false
    });
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === kept.id)?.status).toBe("open");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_scratchpad_resolve")).toEqual([]);
  });

  it.each([
    ["another workspace", { workspaceId: "ws_other" }],
    ["another project of the same workspace", { projectId: "proj_other" }]
  ])("answers a note in %s exactly like an id that does not exist", (_label, scope) => {
    const seed = freshStore();
    const foreignId = write(seed, "belongs to a different scope").note.id;
    const dataset = createDemoDataset();
    dataset.scratchpadNotes = structuredClone(seed.snapshot().scratchpadNotes).map((note) => ({ ...note, ...scope }));
    const store = new InMemoryHubStore(dataset);
    const problemFor = (id: string) => missProblem(store, ["scratchpad", "resolve", id], { surface: "codex" });

    const outOfScope = problemFor(foreignId);
    expect(outOfScope).toEqual({ ...problemFor("missing-note"), noteIds: [foreignId] });
    expect(outOfScope.code).toBe("scratchpad_note_not_found");
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === foreignId)?.status).toBe("open");
  });

  it("rejects duplicate batch ids instead of minting redundant receipts", () => {
    const store = freshStore();
    const { note } = write(store, "duplicate batch member");

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", `${note.id},${note.id}`],
      flags: { surface: "codex", noteIds: `${note.id},${note.id}` },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/must contain unique note ids/);
    expect(store.snapshot().scratchpadNotes.find((item) => item.id === note.id)?.status).toBe("open");
  });

  it("prevalidates every transition before mutating a mixed-state reopen batch", () => {
    const store = freshStore();
    const closed = write(store, "closed member").note;
    const alreadyOpen = write(store, "open member").note;
    handleScratchpadCommand({
      argv: ["scratchpad", "resolve", closed.id],
      flags: { surface: "codex", status: "resolved" },
      runtimeStore: store,
      ...SCOPE
    });

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", `${closed.id},${alreadyOpen.id}`, "--status", "open"],
      flags: {
        surface: "codex",
        noteIds: `${closed.id},${alreadyOpen.id}`,
        status: "open",
        reason: "reproduce both"
      },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/Invalid scratchpad note transition "open" -> "open"/);

    expect(store.snapshot().scratchpadNotes.find((note) => note.id === closed.id)?.status).toBe("resolved");
    expect(store.snapshot().scratchpadNotes.find((note) => note.id === alreadyOpen.id)?.status).toBe("open");
  });

  it("rejects mixed positional and --ids input before resolving either target", () => {
    const store = freshStore();
    const first = write(store, "positional member").note;
    const second = write(store, "flag member").note;

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", first.id, "--ids", second.id],
      flags: { surface: "codex", noteIds: second.id },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/either one positional.*or --noteIds\/--ids, not both/);
  });

  it("caps a batch at 1000 ids before scope inspection", () => {
    const store = freshStore();
    const noteIds = Array.from({ length: 1_001 }, (_, index) => `note-${index}`).join(",");

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", "--ids", noteIds],
      flags: { surface: "codex", noteIds },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/at most 1000 note ids per batch; received 1001/);
  });

  it.each(["resolved", "wontfix"] as const)(
    "reopens a %s note by --noteId with reasoned provenance and human output",
    (closedStatus) => {
      const store = freshStore();
      const { note } = write(store, `reopen ${closedStatus}`);
      handleScratchpadCommand({
        argv: ["scratchpad", "resolve", note.id],
        flags: { surface: "codex", status: closedStatus },
        runtimeStore: store,
        ...SCOPE
      });

      const result = handleScratchpadCommand({
        argv: ["scratchpad", "reopen"],
        flags: {
          surface: "codex",
          noteId: note.id,
          reason: "defect reproduced in production"
        },
        runtimeStore: store,
        ...SCOPE
      }) as {
        note: {
          id: string;
          status: string;
          metadata?: { reopened?: { from?: string; reason?: string } };
        };
        receipt: { toolName: string };
        humanLines: string[];
      };

      expect(result.note).toMatchObject({
        id: note.id,
        status: "open",
        metadata: {
          reopened: {
            from: closedStatus,
            reason: "defect reproduced in production"
          }
        }
      });
      expect(result.receipt.toolName).toBe("hub_scratchpad_resolve");
      expect(result.humanLines).toEqual([
        `scratchpad reopened note=${note.id} status=open`
      ]);
    }
  );

  it("requires --noteId and a non-empty --reason for reopen", () => {
    const store = freshStore();
    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "reopen"],
      flags: { surface: "codex", reason: "still broken" },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/^scratchpad reopen requires --noteId <id>\.$/);

    const { note } = write(store, "missing reopen reason");
    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "reopen"],
      flags: { surface: "codex", noteId: note.id, reason: "   " },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(/^scratchpad reopen requires --reason "\.\.\."\.$/);
  });

  it("reports resolve --status open as a reopen", () => {
    const store = freshStore();
    const { note } = write(store, "reopen through resolve status");
    handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      flags: { surface: "codex", status: "triaged" },
      runtimeStore: store,
      ...SCOPE
    });

    const result = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      flags: { surface: "codex", status: "open", reason: "triage was premature" },
      runtimeStore: store,
      ...SCOPE
    }) as { note: { status: string }; humanLines: string[] };

    expect(result.note.status).toBe("open");
    expect(result.humanLines).toEqual([
      `scratchpad reopened note=${note.id} status=open`
    ]);
  });

  it("teaches the complete transition rules when resolve receives an invalid target", () => {
    const store = freshStore();
    const { note } = write(store, "invalid status target");

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id, "--status", "closed"],
      flags: { surface: "codex", status: "closed" },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(
      /^Unknown scratchpad status "closed"\. Expected one of: open, triaged, resolved, wontfix\. Use open with a non-empty reason to reopen any non-open note; same-status non-open resolves are no-ops\.$/
    );
  });

  it("requires a note id", () => {
    const store = freshStore();
    expect(() =>
      handleScratchpadCommand({
        argv: ["scratchpad", "resolve"],
        flags: { surface: "codex" },
        runtimeStore: store,
        ...SCOPE
      })
    ).toThrow(/requires a note id/);
  });

  it("requires a bound agent identity", () => {
    const store = freshStore();
    const { note } = write(store, "needs an actor");
    expect(() =>
      handleScratchpadCommand({
        argv: ["scratchpad", "resolve", note.id],
        flags: { surface: "codex" },
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: undefined
      })
    ).toThrow(/requires a bound agent identity/);
  });
});


describe("scratchpad active list lifecycle", () => {
  it("automatically removes resolved findings from list/count/groups and supports historical reads and reopen", () => {
    const store = freshStore();
    const first = write(store, "active list first").note;
    const second = write(store, "active list second").note;
    const call = (verb: string, flags: Record<string, unknown> = {}, id?: string) => handleScratchpadCommand({
      argv: ["scratchpad", verb, ...(id ? [id] : [])], flags: { surface: "codex", ...flags }, runtimeStore: store, ...SCOPE
    }) as any;
    call("resolve", { reason: "fixed" }, first.id);
    expect(call("list", { status: "executed" })).toMatchObject({ totalCount: 1, returnedCount: 1, scratchpad: [{ id: second.id }] });
    expect(call("list", { countOnly: true, groupBy: "status" })).toMatchObject({ totalCount: 1, groups: [{ value: "open", count: 1 }] });
    expect(call("list", { status: "all" }).totalCount).toBe(2);
    expect(call("list", { status: "resolved" }).scratchpad.map((n: { id: string }) => n.id)).toEqual([first.id]);
    expect(() => call("list", { status: "typo" })).toThrow(/Invalid scratchpad list status/);
    call("reopen", { reason: "reproduced", noteId: first.id });
    expect(call("list").totalCount).toBe(2);
    expect(store.snapshot().scratchpadNotes).toHaveLength(2);
  });
});
