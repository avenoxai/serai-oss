import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createReceipt,
  InMemoryHubStore,
  type ToolCallReceipt
} from "@serai/core";
import {
  flushStoreUnlessFinalized,
  handleReceiptsListCommand,
  handleScratchpadCommand,
  handleScratchpadCommandWithPersistence,
  storeFlushAlreadyFinalized
} from "../src/handlers/scratchpad.js";
import { resolveCommandSurface } from "../src/surface-resolution.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

describe("scratchpad persisted truth", () => {
  it("returns the persisted note id and a warning when the post-note receipt flush fails", async () => {
    const store = freshStore();
    let flushes = 0;
    const flushRuntimeStore = async () => {
      flushes += 1;
      if (flushes === 2) throw new Error("receipt backend unavailable");
    };
    const result = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", kind: "bug", area: "persistence", content: "The receipt flush failed." },
      runtimeStore: store,
      flushRuntimeStore,
      ...SCOPE
    }) as { note: { id: string }; receipt: null; warning: string };

    expect(store.snapshot().scratchpadNotes.some((note) => note.id === result.note.id)).toBe(true);
    expect(result.receipt).toBeNull();
    expect(result.warning).toMatch(/note persisted; receipt append failed: receipt backend unavailable/);
    await flushStoreUnlessFinalized(result, flushRuntimeStore);
    expect(flushes).toBe(2);
  });

  it("keeps the process-session audit but still throws when the note itself does not persist", async () => {
    const store = freshStore();
    let flushes = 0;
    const flushRuntimeStore = async () => {
      flushes += 1;
      throw new Error("scratchpad_notes upsert failed");
    };
    let rejected: unknown;
    try {
      await handleScratchpadCommandWithPersistence({
        argv: ["scratchpad", "write"],
        flags: { surface: "codex", content: "This note cannot persist." },
        runtimeStore: store,
        flushRuntimeStore,
        ...SCOPE
      });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toMatch(/scratchpad_notes upsert failed/);
    await flushStoreUnlessFinalized(rejected, flushRuntimeStore);
    expect(flushes).toBe(1);
    expect(store.snapshot().receipts).toEqual([
      expect.objectContaining({ toolName: "hub_set_session_intent", status: "executed" })
    ]);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_scratchpad_write")).toBe(false);
  });

  it("preserves frozen structured first-flush failures while suppressing the generic retry", async () => {
    const store = freshStore();
    const failure = Object.freeze({
      code: "scratchpad_write_failed",
      metadata: Object.freeze({ table: "scratchpad_notes" })
    });
    const flushRuntimeStore = vi.fn(async () => {
      throw failure;
    });
    let rejected: unknown;
    try {
      await handleScratchpadCommandWithPersistence({
        argv: ["scratchpad", "write"],
        flags: { surface: "codex", content: "Preserve the structured failure." },
        runtimeStore: store,
        flushRuntimeStore,
        ...SCOPE
      });
    } catch (error) {
      rejected = error;
    }

    expect(rejected).toBe(failure);
    expect(rejected).toMatchObject(failure);
    expect(storeFlushAlreadyFinalized(rejected)).toBe(true);
    await flushStoreUnlessFinalized(rejected, flushRuntimeStore);
    expect(flushRuntimeStore).toHaveBeenCalledTimes(1);
  });
});

describe("scratchpad resolve hydration trust", () => {
  function seedNote(store: InMemoryHubStore) {
    return store.createScratchpadNote({
      dataset: store.snapshot(),
      ...SCOPE,
      surface: "codex",
      body: "Resolve only from authoritative state."
    }).record;
  }

  it("returns a retryable degraded error and performs no whole-row write", () => {
    const store = freshStore();
    const note = seedNote(store);
    const before = structuredClone(store.snapshot().scratchpadNotes);
    const receiptsBefore = store.snapshot().receipts.length;
    Object.assign(store, {
      lastHydrationDegrade: { facets: ["executionControl"], reason: "scratchpad_notes read timed out" }
    });

    expect(() => handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      flags: { status: "resolved", reason: "fixed" },
      runtimeStore: store,
      ...SCOPE
    })).toThrow(expect.objectContaining({
      code: "store_hydration_failed",
      retryable: true,
      message: expect.stringContaining("no note was changed")
    }));
    expect(store.snapshot().scratchpadNotes).toEqual(before);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("keeps healthy resolution behavior unchanged", () => {
    const store = freshStore();
    const note = seedNote(store);

    const result = handleScratchpadCommand({
      argv: ["scratchpad", "resolve", note.id],
      flags: { status: "resolved", reason: "verified" },
      runtimeStore: store,
      ...SCOPE
    }) as { note: { status: string; metadata?: { resolution?: { reason?: string } } } };

    expect(result.note.status).toBe("resolved");
    expect(result.note.metadata?.resolution?.reason).toBe("verified");
    expect(store.snapshot().scratchpadNotes.find((item) => item.id === note.id)?.status).toBe("resolved");
  });
});

describe("surface precedence", () => {
  it.each([
    ["explicit flag", { explicitSurface: "codex" as const, enrollmentSurface: "hermes" as const, env: { CLAUDECODE: "1" } }, "codex", "flag", "claude-code"],
    ["declared runtime over enrollment", { enrollmentSurface: "codex" as const, env: { SERAI_RUNTIME_MEDIUM: "claude-code" } }, "claude-code", "env", "claude-code"],
    // An inherited CLAUDECODE sniff must NOT override the surface credential: a hand-run
    // codex agent inside a Claude Code Bash call inherits the marker while holding a
    // Codex-bound token. The contradictory medium stays recorded, AND the resolution now
    // carries an explicit `conflict` so per-surface readouts can count the disagreement
    // (SKR-14); the surface it returns is unchanged.
    ["enrollment over legacy sniff", { enrollmentSurface: "codex" as const, env: { CLAUDECODE: "1" } }, "codex", "enrollment", "claude-code", {
      observedMedium: "claude-code",
      observedSurface: "claude-code",
      observedMedia: ["claude-code"],
      resolvedSurface: "codex",
      signal: "enrollment"
    }],
    ["legacy sniff without enrollment", { env: { CLAUDECODE: "1" } }, "claude-code", "env", "claude-code"],
    ["enrollment", { enrollmentSurface: "codex" as const, env: {} }, "codex", "enrollment", null],
    ["default", { env: {} }, "codex", "default", null],
    ["policy-mapped runtime", { enrollmentSurface: "hermes" as const, env: { SERAI_RUNTIME_MEDIUM: "omp" } }, "codex", "env", "omp"]
  ])("uses %s ahead of lower-priority signals", (_label, input, expectedSurface, expectedSource, observedMedium, expectedConflict?) => {
    expect(resolveCommandSurface(input)).toEqual({
      surface: expectedSurface,
      source: expectedSource,
      observedMedium,
      observedMedia: observedMedium === null ? [] : [observedMedium],
      ...(expectedConflict ? { conflict: expectedConflict } : {})
    });
  });
});

function receipt(index: number): ToolCallReceipt {
  const created = createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: `test.receipt.${index}`,
    riskLevel: "read",
    status: "executed",
    input: { index }
  });
  created.startedAt = new Date(Date.UTC(2026, 6, 10, 0, 0, index)).toISOString();
  return created;
}

describe("bounded newest-first list commands", () => {
  it("honors an explicit receipts limit and returns exactly the newest N", () => {
    const store = freshStore();
    store.snapshot().receipts.push(...Array.from({ length: 12 }, (_, index) => receipt(index)));
    const result = handleReceiptsListCommand({
      argv: ["receipts", "--limit", "8"],
      flags: { limit: 8 },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(result.receipts).toHaveLength(8);
    expect(result.receipts.map((item) => item.toolName)).toEqual(
      Array.from({ length: 8 }, (_, offset) => `test.receipt.${11 - offset}`)
    );
  });

  it("defaults receipts to 50 even though the shared CLI flag default is 16", () => {
    const store = freshStore();
    store.snapshot().receipts.push(...Array.from({ length: 60 }, (_, index) => receipt(index)));
    const result = handleReceiptsListCommand({
      argv: ["receipts"],
      flags: { limit: 16 },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(result.receipts).toHaveLength(50);
  });

  it("applies the same explicit/default bounds to scratchpad list", () => {
    vi.useFakeTimers();
    try {
      const store = freshStore();
      for (let index = 0; index < 55; index += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 6, 10, 0, 0, index)));
        store.createScratchpadNote({
          dataset: store.snapshot(),
          ...SCOPE,
          surface: "codex",
          body: `note ${index}`
        });
      }
      const defaults = handleScratchpadCommand({
        argv: ["scratchpad", "list"],
        flags: { limit: 16 },
        runtimeStore: store,
        ...SCOPE
      }) as { scratchpad: Array<{ body: string }>; totalCount: number; returnedCount: number; truncated: boolean };
      const explicit = handleScratchpadCommand({
        argv: ["scratchpad", "list", "--limit", "8"],
        flags: { limit: 8 },
        runtimeStore: store,
        ...SCOPE
      }) as { scratchpad: Array<{ body: string }> };

      expect(defaults.scratchpad).toHaveLength(50);
      expect(defaults).toMatchObject({ totalCount: 55, returnedCount: 50, truncated: true });
      expect(explicit.scratchpad).toHaveLength(8);
      expect(explicit).toMatchObject({ totalCount: 55, returnedCount: 8, truncated: true });
      expect(explicit.scratchpad[0]?.body).toBe("note 54");
    } finally {
      vi.useRealTimers();
    }
  });
});
