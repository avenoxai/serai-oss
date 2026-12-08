import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cliDispatchHydrationOptions, contextReadHydrationOptions, createDemoDataset, getDatasetHydrationDiagnostics, InMemoryHubStore,
  resolveContextReadRequirements, setDatasetHydrationDiagnostics, SqliteHubStore, type ContextReadRequirements
} from "@serai/core";
import { harnessRefreshSections } from "../src/harness-sections.js";
import { resolveAuthenticatedScope, resolveHarnessHookOutput } from "../src/harness-hook-core.js";

let fixtureHome: string;
beforeEach(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-context-requirements-"));
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-09T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(fixtureHome, { recursive: true, force: true });
});

describe("CLI hook context read requirements", () => {
  it("uses the same bounded frame and bootstrap declarations as ordinary context commands", () => {
    expect(harnessRefreshSections("SessionStart")).toEqual(resolveContextReadRequirements({ mode: "bootstrap" }).sections);
    expect(harnessRefreshSections("PostCompact")).toEqual(resolveContextReadRequirements().sections);
    expect(harnessRefreshSections("SessionStart")).not.toContain("retrieval");
  });

  it.each([
    { command: "hook-start", mode: "bootstrap" as const },
    { command: "hook-postcompact", mode: "frame" as const }
  ])("$command refuses missing authority without failing the host lifecycle", async ({ command, mode }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = resolveContextReadRequirements({ mode });
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase", generatedAt: new Date().toISOString(), degraded: false,
      readCoverage: { workspaceId: "ws_demo", projectId: "proj_serai", selectedSections: plan.sections,
        appliedSections: plan.sections, reusedSections: [] },
      tables: [{ table: "workspace_tuning_overrides", facet: "tuning", status: "absent", returned: 0 }]
    });
    const receiptsBefore = store.snapshot().retrievalReceipts.length;
    const output = await resolveHarnessHookOutput(store, {
      command, surface: "codex",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
      payload: { sessionId: "session_context_read", cwd: fixtureHome },
      flags: { harness: true, homeDir: fixtureHome, projectRoot: fixtureHome }
    });
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain("hydration-failure");
    expect(output.stdout).toContain("degraded");
    expect(output.stdout).not.toContain("bootstrap=complete");
    expect(store.snapshot().retrievalReceipts).toHaveLength(receiptsBefore);
  });
});

describe("real CLI authenticated dispatch preparation", () => {
  let runtime: typeof import("../src/runtime-store.js");
  let Hub: typeof import("../src/index.js").Hub;

  beforeAll(async () => {
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    runtime = await import("../src/runtime-store.js");
    expect(runtime.runtimeStore.capabilities.backendKind).toBe("in-memory");
    // Suppress only the executable's automatic entrypoint; the private scope method,
    // local store, hydration guard and authentication code below are all real.
    const { Command } = await import("@oclif/core");
    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    try { ({ Hub } = await import("../src/index.js")); } finally { autoRun.mockRestore(); }
  });
  afterAll(() => vi.unstubAllEnvs());
  beforeEach(() => {
    Object.assign(runtime.runtimeStore.snapshot(), createDemoDataset());
    setDatasetHydrationDiagnostics(runtime.runtimeStore.snapshot(), {
      source: "derived", generatedAt: new Date().toISOString(), degraded: false, tables: []
    });
  });

  async function prepare(command: string, flags: Record<string, unknown> = {}) {
    const instance = Object.create(Hub.prototype) as {
      argv: string[];
      resolveAuthenticatedScope(command: string, flags: Record<string, unknown>, options: ReturnType<typeof cliDispatchHydrationOptions>):
        Promise<{ hydrated?: boolean }>;
    };
    instance.argv = [command];
    const options = cliDispatchHydrationOptions(command, {
      lifecycle: "session-start", ...flags
    });
    return instance.resolveAuthenticatedScope(command, {
      workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", surface: "codex",
      lifecycle: "session-start", projectRoot: fixtureHome, homeDir: fixtureHome, ...flags
    }, options);
  }

  function stamp(plan: ContextReadRequirements, table: "seat_templates" | "memories", facet: "workspace" | "memory") {
    setDatasetHydrationDiagnostics(runtime.runtimeStore.snapshot(), {
      source: "supabase", generatedAt: new Date().toISOString(), degraded: facet === "memory",
      ...(facet === "memory" ? { degradedFacets: [facet] } : {}),
      readCoverage: { workspaceId: "ws_demo", projectId: "proj_serai", selectedSections: plan.sections,
        appliedSections: plan.sections.filter(section => facet !== "memory" || section !== "memory"), reusedSections: [] },
      tables: [{ table, facet, status: "absent", returned: 0 }]
    });
  }

  it.each([
    { command: "context", flags: { include: "receipts" } },
    { command: "context-frame", flags: {} },
    { command: "session-start", flags: {} },
    { command: "load", flags: { resourceKind: "compaction-artifact" } }
  ])("preserves the full declared read after $command's kernel auth gate", async ({ command, flags }) => {
    const calls = vi.spyOn(runtime, "hydrateRuntimeStore");
    try {
      const result = await prepare(command, flags);
      expect(result.hydrated).toBe(true);
      expect(calls).toHaveBeenCalledTimes(2);
      expect(calls.mock.calls[0]![1]).toMatchObject({ sections: ["kernel"], requiredSections: ["kernel"], forceFresh: true });
      const expected = cliDispatchHydrationOptions(command, { lifecycle: "session-start", ...flags });
      expect(calls.mock.calls[1]![1]).toMatchObject({
        sections: expected.sections, requiredSections: expected.requiredSections,
        contextReadRequirements: expected.contextReadRequirements, forceFresh: true
      });
    } finally { calls.mockRestore(); }
  });

  it("prepares full history before a continuation resolves its original recipe lifecycle", async () => {
    const calls = vi.spyOn(runtime, "hydrateRuntimeStore");
    try {
      await prepare("context-frame", { contextSnapshotId: "snapshot_original", include: "receipts" });
      expect(calls.mock.calls[1]![1]?.contextReadRequirements).toEqual(resolveContextReadRequirements());
      expect(calls.mock.calls[1]![1]?.sections).toEqual(expect.arrayContaining(["retrieval", "policy"]));
    } finally { calls.mockRestore(); }
  });

  it("refuses missing required authority before scope can be marked hydrated", async () => {
    const plan = resolveContextReadRequirements({ mode: "preview" });
    stamp(plan, "seat_templates", "workspace");
    await expect(prepare("context")).rejects.toMatchObject({ reason: "authority-degraded", sections: ["workspace"] });
  });

  it("marks successful optional reads degraded without hiding their missing state", async () => {
    const plan = resolveContextReadRequirements({ mode: "preview" });
    stamp(plan, "memories", "memory");
    expect(await prepare("context")).toMatchObject({ hydrated: true });
    expect(getDatasetHydrationDiagnostics(runtime.runtimeStore.snapshot())).toMatchObject({
      degraded: true, degradedFacets: ["memory"], reason: "context_read_incomplete"
    });
  });

  it.each(["cli", "hook"] as const)("%s preflight observes a peer SQLite seat revocation before granting context scope", async surface => {
    const seed = createDemoDataset();
    seed.actors.find(actor => actor.id === "agent_codex")!.ownerId = "user_ayse";
    const databasePath = join(fixtureHome, "context-authority.sqlite");
    const reader = new SqliteHubStore(seed, databasePath);
    const peer = new SqliteHubStore(seed, databasePath);
    const priorStore = runtime.resolveStoreForCommand({ command: "context-frame", root: fixtureHome }).store;
    const compile = vi.spyOn(reader, "getContext");
    try {
      const member = peer.snapshot().members.find(row => row.userId === "user_ayse")!;
      expect(reader.snapshot().members.find(row => row.id === member.id)?.status).toBe("active");
      peer.updateWorkspaceMember({ ...member, status: "disabled", disabledAt: new Date().toISOString() });
      // snapshot() alone is deliberately resident RAM; only the declared read boundary catches up.
      expect(reader.snapshot().members.find(row => row.id === member.id)?.status).toBe("active");
      if (surface === "cli") {
        runtime.resolveStoreForCommand({ command: "context-frame", root: fixtureHome, liveStore: reader });
        await expect(prepare("context-frame")).rejects.toThrow(/no active workspace role/);
      } else {
        await expect(resolveAuthenticatedScope(reader, "hook-start", {
          workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", surface: "codex",
          projectRoot: fixtureHome, homeDir: fixtureHome
        }, { ...contextReadHydrationOptions(resolveContextReadRequirements({ mode: "bootstrap" })), bestEffort: true }))
          .rejects.toThrow(/no active workspace role/);
      }
      expect(reader.snapshot().members.find(row => row.id === member.id)?.status).toBe("disabled");
      expect(compile).not.toHaveBeenCalled();
    } finally {
      compile.mockRestore();
      runtime.resolveStoreForCommand({ command: "context-frame", root: fixtureHome, liveStore: priorStore });
      peer.close();
      reader.close();
    }
  });
});
