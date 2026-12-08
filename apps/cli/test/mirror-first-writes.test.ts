import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryHubStore,
  createDemoDataset,
  drainOutbox,
  invokeToolThroughHub,
  persistMirrorSnapshot,
  readOutboxRecords
} from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSeraiCacheDir } from "../src/agent-config.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleMemoryCommand } from "../src/handlers/memory.js";
import {
  handleReportToolIssueCommandWithPersistence,
  handleScratchpadCommandWithPersistence
} from "../src/handlers/scratchpad.js";
import {
  CLI_MIRROR_FIRST_WRITES_ENV,
  flushRuntimeStore,
  isSelectedMirrorFirstWrite,
  liveStoreBackendKind,
  mirrorFirstWriteCommandKey,
  releaseMirrorFirstWriteSelection,
  resolveStoreForCommand,
  runtimeStore
} from "../src/runtime-store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;
const roots: string[] = [];

function mirrorFixture(options: { yolo?: boolean; yoloSessionId?: string } = {}): { root: string; mirrorDir: string; live: InMemoryHubStore } {
  const root = mkdtempSync(join(tmpdir(), "serai-mirror-first-write-"));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ workspace: SCOPE.workspaceId, project: SCOPE.projectId, schemaVersion: 1 })}\n`
  );
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  if (!options.yolo) dataset.receipts = [];
  if (options.yolo) {
    new InMemoryHubStore(dataset, { clone: false }).applyMode({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: "codex",
      mode: "yolo",
      scope: options.yoloSessionId ? "session" : "project",
      ...(options.yoloSessionId ? { sessionId: options.yoloSessionId } : {})
    });
  }
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) throw new Error("expected bound mirror directory");
  persistMirrorSnapshot(mirrorDir, dataset, {
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId
  });
  return { root, mirrorDir, live: new InMemoryHubStore(structuredClone(dataset)) };
}

function selectMirror(input: { root: string; mirrorDir: string; live: InMemoryHubStore }, command = "scratchpad") {
  const argv = command === "scratchpad"
    ? ["scratchpad", "write", "--surface", "codex", "--actor", SCOPE.actorId]
    : command === "memory:record"
      ? ["memory", "record", "--surface", "codex", "--actor", SCOPE.actorId]
    : [command, "--surface", "codex", "--actor", SCOPE.actorId];
  return resolveStoreForCommand({
    command,
    argv,
    root: input.root,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    mirrorDir: input.mirrorDir,
    liveStore: input.live,
    // Feedback intake selects the mirror by default (#152); a memory ADD candidate needs the
    // switch explicitly on (#158's default-off posture), so its fixtures opt in.
    env: command === "memory:record" ? { [CLI_MIRROR_FIRST_WRITES_ENV]: "1" } : {}
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  resolveStoreForCommand({
    command: "not-a-command",
    liveStore: new InMemoryHubStore(createDemoDataset()),
    env: {}
  });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("mirror-first scratchpad durability", () => {
  it("makes zero live-backend writes, returns pending-sync, and replays through the existing drain", async () => {
    const fixture = mirrorFixture();
    const liveNote = vi.spyOn(fixture.live, "appendScratchpadNote");
    const liveReceipt = vi.spyOn(fixture.live, "appendReceipt");
    expect(selectMirror(fixture)).toMatchObject({ servedFromMirror: true, durability: "pending-sync" });

    const payload = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: {
        surface: "codex",
        kind: "bug",
        area: "mirror-first",
        content: "Queue this note locally."
      },
      runtimeStore,
      flushRuntimeStore,
      ...SCOPE
    }) as {
      note: { id: string };
      receipt: { id: string };
      durability: string;
      humanLines: string[];
    };

    expect(liveNote).not.toHaveBeenCalled();
    expect(liveReceipt).not.toHaveBeenCalled();
    expect(payload.durability).toBe("pending-sync");
    expect(payload.humanLines.join("\n")).toMatch(/pending-sync.*awaiting mirror outbox sync/i);

    const records = readOutboxRecords(fixture.mirrorDir);
    expect(records.map((record) => record.method)).toEqual([
      "setSessionIntentState",
      "intakeScratchpadNote",
      "appendScratchpadNote",
      "appendReceipt",
      "appendScratchpadNote"
    ]);

    const durableDataset = createDemoDataset();
    durableDataset.scratchpadNotes = [];
    durableDataset.scratchpadNoteOccurrences = [];
    durableDataset.receipts = [];
    const durable = new InMemoryHubStore(durableDataset);
    const drained = await drainOutbox(fixture.mirrorDir, durable);
    expect(drained).toMatchObject({ pushed: 5, deferred: false, errors: [] });
    expect(durable.snapshot().scratchpadNotes.some((note) => note.id === payload.note.id)).toBe(true);
    expect(durable.snapshot().scratchpadNoteOccurrences).toEqual([
      expect.objectContaining({ noteId: payload.note.id })
    ]);
    expect(durable.snapshot().receipts.some((receipt) => receipt.id === payload.receipt.id)).toBe(true);

    const human: string[] = [];
    printHuman("scratchpad", payload, (line) => human.push(line));
    const humanOutput = human.join("\n");
    const occurrenceId = durable.snapshot().scratchpadNoteOccurrences[0]!.id;
    expect(humanOutput).toMatch(/durability=pending-sync.*awaiting mirror outbox sync/i);
    expect(humanOutput).toContain(`note=${payload.note.id}`);
    expect(humanOutput).toContain(`receipt=${payload.receipt.id}`);
    expect(humanOutput).toContain(`occurrence=${occurrenceId}`);
  });

  it("routes report-tool-issue through the same outbox boundary", async () => {
    const fixture = mirrorFixture();
    const liveNote = vi.spyOn(fixture.live, "appendScratchpadNote");
    const liveReceipt = vi.spyOn(fixture.live, "appendReceipt");
    expect(selectMirror(fixture, "report-tool-issue")).toMatchObject({
      servedFromMirror: true,
      durability: "pending-sync"
    });

    const payload = await handleReportToolIssueCommandWithPersistence({
      argv: ["report-tool-issue"],
      flags: {
        surface: "codex",
        tool: "mcp__test_fake_tool",
        content: "The fake tool failed."
      },
      runtimeStore,
      flushRuntimeStore,
      ...SCOPE
    }) as { issue: { id: string }; durability: string; humanLines: string[] };

    expect(liveNote).not.toHaveBeenCalled();
    expect(liveReceipt).not.toHaveBeenCalled();
    expect(payload.durability).toBe("pending-sync");
    expect(payload.humanLines.join("\n")).toContain("pending-sync");
    expect(readOutboxRecords(fixture.mirrorDir).map((record) => record.method)).toEqual([
      "setSessionIntentState",
      "intakeScratchpadNote",
      "appendScratchpadNote",
      "appendReceipt",
      "appendScratchpadNote"
    ]);
  });

  it("falls back network-first and reports confirmed when no mirror exists", async () => {
    const fixture = mirrorFixture();
    rmSync(fixture.mirrorDir, { recursive: true, force: true });
    const liveNote = vi.spyOn(fixture.live, "appendScratchpadNote");
    const liveIntake = vi.spyOn(fixture.live, "intakeScratchpadNote");
    const liveReceipt = vi.spyOn(fixture.live, "appendReceipt");
    expect(selectMirror(fixture)).toMatchObject({ store: fixture.live, servedFromMirror: false });

    const payload = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", content: "Persist through the live backend." },
      runtimeStore,
      flushRuntimeStore: async () => undefined,
      ...SCOPE
    }) as { durability: string; humanLines: string[] };

    expect(liveIntake).toHaveBeenCalledTimes(1);
    // Canonical note, pending marker, then marker cleanup.
    expect(liveNote).toHaveBeenCalledTimes(3);
    expect(liveReceipt).toHaveBeenCalledTimes(2);
    expect(payload.durability).toBe("confirmed");
    expect(payload.humanLines.join("\n")).toMatch(/durability=confirmed.*durable backend/i);
  });

  it("fails before note intake when the process-session outbox append fails and never calls the live backend", async () => {
    const fixture = mirrorFixture();
    const liveNote = vi.spyOn(fixture.live, "appendScratchpadNote");
    const liveReceipt = vi.spyOn(fixture.live, "appendReceipt");
    expect(selectMirror(fixture)).toMatchObject({ servedFromMirror: true });
    mkdirSync(join(fixture.mirrorDir, "outbox.seq.json"));

    await expect(handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", content: "This append must fail closed." },
      runtimeStore,
      flushRuntimeStore,
      ...SCOPE
    })).rejects.toThrow(/Mirror outbox append failed for setSessionIntentState/);

    expect(liveNote).not.toHaveBeenCalled();
    expect(liveReceipt).not.toHaveBeenCalled();
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });

  it("keeps the accepted note pending-sync when the receipt outbox append fails", async () => {
    const fixture = mirrorFixture();
    expect(selectMirror(fixture)).toMatchObject({ servedFromMirror: true });
    let flushes = 0;
    const sabotageAfterMarker = async () => {
      flushes += 1;
      if (flushes !== 2) return;
      rmSync(join(fixture.mirrorDir, "outbox.seq.json"), { force: true });
      mkdirSync(join(fixture.mirrorDir, "outbox.seq.json"));
    };

    const payload = await handleScratchpadCommandWithPersistence({
      argv: ["scratchpad", "write"],
      flags: { surface: "codex", content: "The note survives a receipt append failure." },
      runtimeStore,
      flushRuntimeStore: sabotageAfterMarker,
      ...SCOPE
    }) as { note: { id: string }; receipt: null; warning: string; durability: string; humanLines: string[] };

    expect(payload.receipt).toBeNull();
    expect(payload.warning).toMatch(/receipt append failed: Mirror outbox append failed for appendReceipt/);
    expect(payload.warning).toMatch(/pending audit marker retained/);
    expect(payload.durability).toBe("pending-sync");
    expect(payload.humanLines.join("\n")).toContain("pending-sync");
    expect(readOutboxRecords(fixture.mirrorDir).map((record) => record.method)).toEqual([
      "setSessionIntentState",
      "intakeScratchpadNote",
      "appendScratchpadNote"
    ]);
  });
});

describe("mirror-first memory ADD", () => {
  function memoryFlags(subject: string, extra: Record<string, unknown> = {}) {
    return {
      surface: "codex",
      namespace: "agent",
      subject,
      content: `Remember ${subject}.`,
      sourceReceipt: "receipt_context",
      idempotencyKey: `idem-${subject.replace(/\s+/g, "-")}`,
      ...extra
    };
  }

  /** The index.ts fallback, minus hydration: the fixture's live store is already hydrated. */
  function liveFallback() {
    return { useLiveStore: vi.fn(async () => { releaseMirrorFirstWriteSelection(); }) };
  }

  /** The governed invoke the CLI runs, bound to whatever store the command currently selects. */
  function governedInvoke(idempotencyKey: string) {
    return vi.fn(async (toolName: string, toolInput: Record<string, unknown>) => invokeToolThroughHub({
      store: runtimeStore,
      ...SCOPE,
      surface: "codex",
      idempotencyKey,
      toolName,
      toolInput
    }));
  }

  it("queues an admitted ADD without touching the live store and replays it once", async () => {
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
    vi.stubEnv("SERAI_SESSION_ID", "sess_ambient_memory");
    const fixture = mirrorFixture({ yolo: true, yoloSessionId: "sess_ambient_memory" });
    const liveReconcile = vi.spyOn(fixture.live, "reconcileMemory");
    expect(selectMirror(fixture, "memory:record")).toMatchObject({
      servedFromMirror: true,
      durability: "pending-sync"
    });
    expect(isSelectedMirrorFirstWrite("memory:record")).toBe(true);
    const fallback = liveFallback();

    const memoryInput = {
      command: "memory:record",
      argv: ["memory", "record"],
      flags: memoryFlags("outbox probe"),
      runtimeStore,
      ...SCOPE,
      mirrorFirstWrite: fallback,
      invokeGovernedCliTool: vi.fn(async () => { throw new Error("live invocation was reached"); })
    };
    const payload = await handleMemoryCommand(memoryInput);
    await handleMemoryCommand(memoryInput);

    expect(payload).toEqual({ queued: true, durability: "pending-sync", idempotencyKey: "idem-outbox-probe" });
    expect(fallback.useLiveStore).not.toHaveBeenCalled();
    expect(liveReconcile).not.toHaveBeenCalled();
    expect(readOutboxRecords(fixture.mirrorDir).map((record) => record.method)).toEqual([
      "invokeMemoryAdd",
      "invokeMemoryAdd"
    ]);
    expect(readOutboxRecords(fixture.mirrorDir)[0]?.args[0]).toMatchObject({ sessionId: "sess_ambient_memory" });

    const durable = new InMemoryHubStore(structuredClone(fixture.live.snapshot()));
    const first = await drainOutbox(fixture.mirrorDir, durable);
    expect(first).toMatchObject({ pushed: 2, deferred: false, errors: [] });
    expect(durable.snapshot().memories.filter((memory) => memory.subject === "outbox probe")).toHaveLength(1);
    const second = await drainOutbox(fixture.mirrorDir, durable);
    expect(second.pushed).toBe(0);
    expect(durable.snapshot().memories.filter((memory) => memory.subject === "outbox probe")).toHaveLength(1);
  });

  it("takes the live governed invoke for an approval-required ADD, and queues nothing", async () => {
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
    const fixture = mirrorFixture({ yolo: false });
    expect(selectMirror(fixture, "memory:record")).toMatchObject({ servedFromMirror: true });
    const liveApprovalsBefore = fixture.live.snapshot().approvals.length;
    const fallback = liveFallback();
    const invoke = governedInvoke("idem-needs-approval");

    const result = await handleMemoryCommand({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: memoryFlags("needs approval"),
      runtimeStore,
      ...SCOPE,
      mirrorFirstWrite: fallback,
      invokeGovernedCliTool: invoke
    });

    // Exactly the flag-off behaviour: the live gate opens the approval, the outbox stays empty.
    expect(fallback.useLiveStore).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("hub.record_memory", expect.objectContaining({ operation: "ADD" }));
    expect(result).toMatchObject({ decision: "needs_approval" });
    expect(fixture.live.snapshot().approvals.length).toBe(liveApprovalsBefore + 1);
    expect(isSelectedMirrorFirstWrite("memory:record")).toBe(false);
    expect(runtimeStore.snapshot()).toBe(fixture.live.snapshot());
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });

  it("takes the live path for an ADD with --memoryPriors instead of throwing", async () => {
    const fixture = mirrorFixture({ yolo: true });
    const priors = JSON.stringify([{ id: "memory_prior", expectedRevision: 1, relation: "supersedes" }]);
    // Selection already routes it live when the flag is on the command line...
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--memoryPriors", priors])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", `--memoryPriors=${priors}`])).toBeUndefined();
    // ...and admission refuses it if the mirror was selected anyway.
    expect(selectMirror(fixture, "memory:record")).toMatchObject({ servedFromMirror: true });
    const fallback = liveFallback();
    const invoke = vi.fn(async () => ({ decision: "executed" }));

    await handleMemoryCommand({
      command: "memory:record",
      argv: ["memory", "record", "--memoryPriors", priors],
      flags: memoryFlags("with priors", { memoryPriors: priors }),
      runtimeStore,
      ...SCOPE,
      mirrorFirstWrite: fallback,
      invokeGovernedCliTool: invoke
    });

    expect(fallback.useLiveStore).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("hub.record_memory", expect.objectContaining({
      operation: "ADD",
      priors: [expect.objectContaining({ id: "memory_prior" })]
    }));
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });

  it.each([
    ["--approvalId", "approval_1"],
    ["--runId", "run_1"]
  ])("never selects the mirror for a memory ADD carrying %s", (flag, value) => {
    const fixture = mirrorFixture({ yolo: true });
    for (const argv of [
      ["memory", "record", flag, value],
      ["memory", "record", `${flag}=${value}`]
    ]) {
      expect(mirrorFirstWriteCommandKey("memory:record", argv)).toBeUndefined();
      expect(resolveStoreForCommand({
        command: "memory:record",
        argv,
        root: fixture.root,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        mirrorDir: fixture.mirrorDir,
        liveStore: fixture.live,
        env: { [CLI_MIRROR_FIRST_WRITES_ENV]: "1" }
      })).toMatchObject({ servedFromMirror: false, store: fixture.live });
    }
  });

  it("binds honest-write tracking and the fallback to the live store behind the mirror", () => {
    const fixture = mirrorFixture({ yolo: true });
    selectMirror(fixture, "memory:record");
    expect(runtimeStore.capabilities.backendKind).toBe("mirror");
    expect(liveStoreBackendKind()).toBe(fixture.live.capabilities.backendKind);

    expect(releaseMirrorFirstWriteSelection()).toBe(fixture.live);
    expect(runtimeStore.capabilities.backendKind).toBe(fixture.live.capabilities.backendKind);
    expect(isSelectedMirrorFirstWrite("memory:record")).toBe(false);
  });

  it("rejects an unknown surface on the queue path", async () => {
    const fixture = mirrorFixture({ yolo: true });
    selectMirror(fixture, "memory:record");

    await expect(handleMemoryCommand({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: memoryFlags("bad surface", { surface: "not-a-surface" }),
      runtimeStore,
      ...SCOPE,
      mirrorFirstWrite: liveFallback(),
      invokeGovernedCliTool: vi.fn(async () => { throw new Error("live invocation was reached"); })
    })).rejects.toThrow(/Unknown surface "not-a-surface"/);
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });

  it("uses the governed live invocation when mirror selection was not made", async () => {
    const fixture = mirrorFixture({ yolo: true });
    expect(selectMirror(fixture, "memory:record")).toMatchObject({ servedFromMirror: true });
    expect(isSelectedMirrorFirstWrite("memory:record")).toBe(true);
    resolveStoreForCommand({ command: "memory:record", argv: ["memory", "record"], liveStore: fixture.live, env: {} });
    expect(isSelectedMirrorFirstWrite("memory:record")).toBe(false);
    const invoke = vi.fn(async () => ({ decision: "executed" }));
    await handleMemoryCommand({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: memoryFlags("live path"),
      runtimeStore,
      ...SCOPE,
      invokeGovernedCliTool: invoke
    });
    expect(invoke).toHaveBeenCalledWith("hub.record_memory", expect.objectContaining({ operation: "ADD" }));
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });

  it("fails closed when the local outbox cannot accept an admitted ADD", async () => {
    const fixture = mirrorFixture({ yolo: true });
    const liveReconcile = vi.spyOn(fixture.live, "reconcileMemory");
    expect(selectMirror(fixture, "memory:record")).toMatchObject({ servedFromMirror: true });
    mkdirSync(join(fixture.mirrorDir, "outbox.seq.json"));
    const fallback = liveFallback();

    await expect(handleMemoryCommand({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: memoryFlags("outbox failure"),
      runtimeStore,
      ...SCOPE,
      mirrorFirstWrite: fallback,
      invokeGovernedCliTool: vi.fn(async () => { throw new Error("live invocation was reached"); })
    })).rejects.toThrow(/Mirror outbox append failed for invokeMemoryAdd/);
    expect(fallback.useLiveStore).not.toHaveBeenCalled();
    expect(liveReconcile).not.toHaveBeenCalled();
    expect(readOutboxRecords(fixture.mirrorDir)).toEqual([]);
  });
});
