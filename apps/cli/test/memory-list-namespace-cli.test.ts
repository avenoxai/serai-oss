import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, Parser } from "@oclif/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDemoDataset, InMemoryHubStore, type HubStore } from "@serai/core";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("memory list namespace provenance through the public CLI", () => {
  let root: string;
  let Hub: typeof import("../src/index.js").Hub;
  let runtimeStore: HubStore;
  let visibleIds: string[];
  let fetchSpy: MockInstance<typeof globalThis.fetch>;
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00.000Z"));
    root = mkdtempSync(join(tmpdir(), "serai-memory-list-namespace-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SERAI_STORE_MODE", "");
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
    vi.stubEnv("SERAI_RETRIEVAL_LOCAL_VECTOR", "off");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Namespace fixture prohibits network"));
    vi.resetModules();
    const runtime = await import("../src/runtime-store.js");
    runtimeStore = runtime.runtimeStore;
    expect(runtimeStore.capabilities.backendKind).toBe("in-memory");
    const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
    try { ({ Hub } = await import("../src/index.js")); }
    finally { autoRun.mockRestore(); }
  });

  beforeEach(() => {
    process.exitCode = originalExitCode;
    vi.setSystemTime(new Date("2026-10-10T12:00:00.000Z"));
    const seed = createDemoDataset();
    seed.actors.find((actor) => actor.id === scope.actorId)!.ownerId = "user_ayse";
    seed.memories = [];
    seed.resourceMarkings = seed.resourceMarkings.filter((row) => row.resourceKind !== "memory");
    const fixture = new InMemoryHubStore(seed);
    visibleIds = ["agent.note", "repo.gotcha"].map((namespace) => {
      const { memory } = fixture.recordMemory({ ...scope, namespace, subject: namespace, content: `Fixture ${namespace}` });
      vi.setSystemTime(Date.now() + 1000);
      return memory.id;
    });
    const { memory: privateMemory } = fixture.recordMemory({ ...scope, namespace: "repo.gotcha", subject: "private", content: "Another seat's memory" });
    fixture.markResourceAudience({ ...scope, resourceKind: "memory", resourceId: privateMemory.id, audience: "seat-private", seatOwnerId: "other-fixture-owner" });
    const example = fixture.snapshot().memories[0]!;
    fixture.snapshot().memories.push(
      { ...example, id: "foreign-workspace-memory", workspaceId: "ws_other" },
      { ...example, id: "foreign-project-memory", projectId: "proj_other" },
      { ...example, id: "expired-memory", validUntil: "2026-10-09T12:00:00.000Z" }
    );
    // Reset the process-owned in-memory runtime to a fresh real fixture for every invocation.
    Object.assign(runtimeStore.snapshot(), fixture.snapshot());
    fetchSpy.mockClear();
  });

  afterAll(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function list(verb: string[], args: string[]) {
    const argv = [...verb, "--json", "--surface", "codex", "--projectRoot", root, ...args];
    process.argv = ["node", "hub", ...argv];
    const parsed = await Parser.parse(argv, { flags: Hub.flags, args: Hub.args, strict: false });
    const instance = Object.create(Hub.prototype);
    instance.argv = argv;
    instance.parse = async () => parsed;
    instance.log = vi.fn();
    // Only the authenticated identity boundary is fixture-provided. The parser, public run,
    // dispatcher, memory handler and core scope/audience filters are all production code.
    instance.resolveAuthenticatedScope = async () => scope;
    const before = structuredClone(runtimeStore.snapshot());
    // JSON output goes through the awaited stdout writer, which waits for the write callback.
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, encodingOrDone?: unknown, done?: unknown) => {
      written.push(String(chunk));
      const callback = typeof encodingOrDone === "function" ? encodingOrDone : done;
      if (typeof callback === "function") callback();
      return true;
    }) as typeof process.stdout.write);
    try { await instance.run(); } finally { write.mockRestore(); }
    expect(process.exitCode).toBe(originalExitCode);
    expect(instance.log).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    expect(written[0]!.endsWith("\n")).toBe(true);
    const result = JSON.parse(written[0]!) as { memories: Array<{ id: string }> };
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runtimeStore.snapshot()).toEqual(before);
    return { ids: result.memories.map((row) => row.id), parsed };
  }

  for (const verb of [["memory", "list"], ["memory:list"]]) {
    it.each([
      [], ["--", "--namespace", "repo.gotcha"], ["--", "--namespace=repo.gotcha"],
      ["--", "--", "--namespace", "repo.gotcha"]
    ].map((args) => ({ args })))(`${verb.join(" ")} does not filter on non-flag namespace tokens $args`, async ({ args }) => {
      const { ids, parsed } = await list(verb, args);
      expect(parsed.flags.namespace).toBe("agent.note");
      expect(parsed.raw.some((token) => token.type === "flag" && token.flag === "namespace")).toBe(false);
      expect(ids).toEqual([...visibleIds].reverse());
    });

    it.each([
      ["--namespace", "repo.gotcha"], ["--namespace=repo.gotcha"],
      ["--namespace", "repo.gotcha", "--", "--namespace", "agent.note"],
      ["--subject", "--", "--namespace", "repo.gotcha"]
    ].map((args) => ({ args })))(`${verb.join(" ")} honors a parsed namespace flag $args`, async ({ args }) => {
      const { ids, parsed } = await list(verb, args);
      expect(parsed.flags.namespace).toBe("repo.gotcha");
      expect(parsed.raw.some((token) => token.type === "flag" && token.flag === "namespace")).toBe(true);
      expect(ids).toEqual([visibleIds[1]]);
    });

    it(`${verb.join(" ")} still honors an explicitly requested default namespace`, async () => {
      const { ids } = await list(verb, ["--namespace", "agent.note"]);
      expect(ids).toEqual([visibleIds[0]]);
    });
  }
});
