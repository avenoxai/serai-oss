import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryHubStore,
  MirrorSnapshotStore,
  StoreHydrationError,
  createDemoDataset,
  createEmptyDataset,
  persistMirrorSnapshot,
  type HubDataset
} from "@serai/core";
import * as core from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliDispatchHydrationOptionsForLabel, hydrationEventNameForCliCommand } from "../src/dispatch/helpers.js";
import { resolveSeraiCacheDir } from "../src/agent-config.js";
import {
  CLI_MIRROR_FIRST_WRITES_ENV,
  hydrateRuntimeStore,
  mirrorFirstWriteCommandKey,
  resolveMirrorFirstWriteStore,
  resolveStoreForCommand,
  runtimeStore
} from "../src/runtime-store.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
const WRITE_ENV = { [CLI_MIRROR_FIRST_WRITES_ENV]: "1" };
const roots: string[] = [];

function boundRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-mirror-first-selection-"));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ workspace: SCOPE.workspaceId, project: SCOPE.projectId, schemaVersion: 1 })}\n`
  );
  return root;
}

function liveStore(dataset: HubDataset = createDemoDataset()): InMemoryHubStore {
  return new InMemoryHubStore(dataset);
}

function healthyMirror(root: string, dataset: HubDataset = createDemoDataset()): string {
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) throw new Error("expected bound mirror directory");
  persistMirrorSnapshot(mirrorDir, dataset, SCOPE);
  return mirrorDir;
}

/** A healthy mirror rewritten in the pre-header layout (no projection/tuning version, no contract hash). */
function legacyHeaderMirror(root: string): string {
  const mirrorDir = healthyMirror(root);
  const snapshotPath = join(mirrorDir, "snapshot.json");
  const {
    projectionVersion: _projectionVersion,
    tuningVersion: _tuningVersion,
    contractHash: _contractHash,
    ...legacy
  } = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
  writeFileSync(snapshotPath, JSON.stringify(legacy));
  return mirrorDir;
}

/**
 * Pass-through spy over the REAL `loadMirrorSnapshot` that deletes `snapshot.json` the moment the
 * resolver's own load returns. The `MirrorSnapshotStore` constructor reloads through a binding
 * local to @serai/core, which no namespace spy can count; with the file gone, such a second read
 * finds nothing and boots the store cold, so what the store holds shows which parse it adopted.
 */
function removeSnapshotAfterFirstLoad() {
  const realLoad = core.loadMirrorSnapshot;
  return vi.spyOn(core, "loadMirrorSnapshot").mockImplementation((dir, options) => {
    const loaded = realLoad(dir, options);
    rmSync(join(dir, "snapshot.json"), { force: true });
    return loaded;
  });
}

function writeArgv(command: "scratchpad" | "report-tool-issue" = "scratchpad"): string[] {
  return command === "scratchpad"
    ? ["scratchpad", "write", "--surface", "codex", "--actor", "agent_codex"]
    : ["report-tool-issue", "--surface", "codex", "--actor", "agent_codex"];
}

afterEach(() => {
  vi.restoreAllMocks();
  resolveStoreForCommand({ command: "not-a-command", liveStore: liveStore(), env: {} });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("mirror-first append-only command allowlist", () => {
  it("hands the kernel-checked snapshot to the write store instead of reading the file again", () => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const selfLoaded = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, { expectedScope: SCOPE, clone: false });
    const expectedJson = JSON.stringify(selfLoaded.snapshot());
    const load = removeSnapshotAfterFirstLoad();
    const live = liveStore();

    const resolution = resolveMirrorFirstWriteStore({
      command: "scratchpad", argv: writeArgv(), root, ...SCOPE, mirrorDir,
      liveStore: live, env: WRITE_ENV
    });

    expect(load).toHaveBeenCalledTimes(1);
    expect(existsSync(join(mirrorDir, "snapshot.json"))).toBe(false);
    expect(resolution).toMatchObject({ servedFromMirror: true, durability: "pending-sync" });
    expect(resolution.store).not.toBe(live);
    // A store that re-read the (now absent) file instead of adopting the hand-off boots cold.
    expect(resolution.store.snapshot().workspaces.length).toBeGreaterThan(0);
    expect(JSON.stringify(resolution.store.snapshot())).toBe(expectedJson);
  });

  it("still routes to a legacy-header mirror, which the store re-reads rather than adopts", () => {
    const root = boundRepo();
    const mirrorDir = legacyHeaderMirror(root);
    const load = vi.spyOn(core, "loadMirrorSnapshot");

    const resolution = resolveMirrorFirstWriteStore({
      command: "scratchpad", argv: writeArgv(), root, ...SCOPE, mirrorDir,
      liveStore: liveStore(), env: WRITE_ENV
    });

    expect(load).toHaveBeenCalledTimes(1);
    expect(resolution).toMatchObject({ servedFromMirror: true, durability: "pending-sync" });
    expect(resolution.store.snapshot().workspaces.length).toBeGreaterThan(0);
  });

  it("falls back live when the store did not boot from the generation the kernel check was about", () => {
    const root = boundRepo();
    // The store re-reads a legacy-header file, which is gone by then: it would boot cold and take
    // the write on an empty dataset.
    const mirrorDir = legacyHeaderMirror(root);
    const load = removeSnapshotAfterFirstLoad();
    const live = liveStore();

    expect(resolveMirrorFirstWriteStore({
      command: "scratchpad", argv: writeArgv(), root, ...SCOPE, mirrorDir,
      liveStore: live, env: WRITE_ENV
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-unavailable" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("admits memory ADD but keeps revision-checked mutations on the live path", () => {
    expect(mirrorFirstWriteCommandKey("scratchpad", ["scratchpad", "write"])).toBe("scratchpad:write");
    expect(mirrorFirstWriteCommandKey("report-tool-issue", ["report-tool-issue"])).toBe("report-tool-issue");
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record"])).toBe("memory:record");
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--operation=ADD"])).toBe("memory:record");
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--operation", "UPDATE"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--operation=DELETE"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("memory:delete", ["memory", "delete", "memory_1"])).toBeUndefined();
    // Priors, approval ids and run ids only mean something on the live governed path.
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--memoryPriors", "[]"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--approvalId=approval_1"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("memory:record", ["memory", "record", "--runId", "run_1"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("scratchpad", ["scratchpad", "list"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("scratchpad", ["scratchpad", "resolve", "note_1"])).toBeUndefined();
    expect(mirrorFirstWriteCommandKey("log", ["log"])).toBeUndefined();
  });

  it("defaults eligible feedback writes to the scoped mirror", () => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const live = liveStore();

    expect(resolveMirrorFirstWriteStore({
      command: "scratchpad",
      argv: writeArgv(),
      root,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      env: {}
    })).toMatchObject({ servedFromMirror: true, durability: "pending-sync" });
  });

  // stack-0928: #152 made the switch default-on for feedback intake; #158's memory ADD candidate
  // keeps the default-off posture its admission/replay contract shipped under.
  it.each([
    [{}, false],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: "" }, false],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: "0" }, false],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: "yes" }, false],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: "1" }, true],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: " TRUE " }, true],
    [{ [CLI_MIRROR_FIRST_WRITES_ENV]: "on" }, true]
  ] as const)("routes a memory ADD mirror-first only when the switch is explicitly on (%j)", (env, mirrored) => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const live = liveStore();
    const resolution = resolveMirrorFirstWriteStore({
      command: "memory:record", argv: ["memory", "record", "--operation", "ADD", "--surface", "codex", "--actor", "agent_codex"], root,
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir, liveStore: live, env
    });
    if (mirrored) {
      expect(resolution).toMatchObject({ servedFromMirror: true, command: "memory:record", durability: "pending-sync" });
      expect(resolution.store).not.toBe(live);
    } else {
      expect(resolution).toMatchObject({ store: live, servedFromMirror: false, reason: "disabled" });
    }
  });

  it("keeps feedback intake default-on while a memory ADD in the same env stays live", () => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const common = { root, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, mirrorDir, env: {} };
    expect(resolveMirrorFirstWriteStore({ ...common, command: "scratchpad", argv: writeArgv(), liveStore: liveStore() }))
      .toMatchObject({ servedFromMirror: true, command: "scratchpad:write" });
    const live = liveStore();
    expect(resolveMirrorFirstWriteStore({ ...common, command: "memory:record", argv: ["memory", "record", "--surface", "codex", "--actor", "agent_codex"], liveStore: live }))
      .toMatchObject({ store: live, servedFromMirror: false, reason: "disabled" });
  });

  it("keeps the explicit off switch for live feedback writes", () => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const live = liveStore();
    expect(resolveMirrorFirstWriteStore({
      command: "report-tool-issue", argv: writeArgv("report-tool-issue"), root,
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir, liveStore: live, env: { [CLI_MIRROR_FIRST_WRITES_ENV]: "0" }
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "disabled" });
  });

  it.each([
    ["scratchpad", writeArgv("scratchpad"), "scratchpad:write"],
    ["report-tool-issue", writeArgv("report-tool-issue"), "report-tool-issue"]
  ] as const)("selects a healthy scope-valid mirror for %s", (command, argv, commandKey) => {
    const root = boundRepo();
    const mirrorDir = healthyMirror(root);
    const live = liveStore();
    const resolution = resolveStoreForCommand({
      command,
      argv,
      root,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      env: WRITE_ENV
    });

    expect(resolution).toMatchObject({ servedFromMirror: true, command: commandKey, durability: "pending-sync" });
    expect(resolution.store).not.toBe(live);
    expect(runtimeStore.capabilities.backendKind).toBe("mirror");
  });

  it.each([
    ["scratchpad", writeArgv("scratchpad")],
    ["report-tool-issue", writeArgv("report-tool-issue")]
  ] as const)("serves %s writes from an identity-ready mirror without a governing surface profile", (command, argv) => {
    const root = boundRepo();
    const dataset = createDemoDataset();
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({ ...profile, surface: "mcp" }));
    const mirrorDir = healthyMirror(root, dataset);
    const live = liveStore();
    const resolution = resolveStoreForCommand({
      command,
      argv,
      root,
      ...SCOPE,
      mirrorDir,
      liveStore: live,
      env: WRITE_ENV
    });

    expect(resolution).toMatchObject({ servedFromMirror: true, durability: "pending-sync" });
    expect(resolution.store).not.toBe(live);
    expect(runtimeStore.capabilities.backendKind).toBe("mirror");
  });

  it.each(["approval", "approval:decide", "connect", "enroll-agent", "owner-grant", "log"])(
    "never selects the mirror for %s",
    (command) => {
      const root = boundRepo();
      const mirrorDir = healthyMirror(root);
      const live = liveStore();
      const resolution = resolveStoreForCommand({
        command,
        argv: [command, "--surface", "codex", "--actor", "agent_codex"],
        root,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        mirrorDir,
        liveStore: live,
        env: WRITE_ENV
      });

      expect(resolution.store).toBe(live);
      expect(resolution.servedFromMirror).toBe(false);
    }
  );

  it("falls back to live for a missing or foreign-scope mirror", () => {
    const missingRoot = boundRepo();
    const missingDir = resolveSeraiCacheDir(missingRoot);
    if (!missingDir) throw new Error("expected bound mirror directory");
    const missingLive = liveStore();
    expect(resolveMirrorFirstWriteStore({
      command: "scratchpad",
      argv: writeArgv(),
      root: missingRoot,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: missingDir,
      liveStore: missingLive,
      env: WRITE_ENV
    })).toMatchObject({ store: missingLive, servedFromMirror: false, reason: "snapshot-unavailable" });

    const foreignRoot = boundRepo();
    const foreignDir = resolveSeraiCacheDir(foreignRoot);
    if (!foreignDir) throw new Error("expected bound mirror directory");
    persistMirrorSnapshot(foreignDir, createDemoDataset(), {
      workspaceId: "ws_foreign",
      projectId: "proj_foreign"
    });
    const foreignLive = liveStore();
    expect(resolveMirrorFirstWriteStore({
      command: "scratchpad",
      argv: writeArgv(),
      root: foreignRoot,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: foreignDir,
      liveStore: foreignLive,
      env: WRITE_ENV
    })).toMatchObject({ store: foreignLive, servedFromMirror: false, reason: "snapshot-unavailable" });
  });

  it("keeps enrollment resolution on the live store while a write is mirror-served", async () => {
    const root = boundRepo();
    const dataset = createDemoDataset();
    const tokenHash = "sha256-FAKE_TEST_ENROLLMENT_HASH_xxxxxxxxxxxxxxxx";
    dataset.agentEnrollments = [{
      id: "11111111-1111-4111-8111-111111111111",
      agentId: "agent_codex",
      tokenHash,
      tokenPreview: "sat_FAKE...xxxx",
      status: "claimed",
      claimExpiresAt: new Date("2026-07-22T00:00:00.000Z").toISOString(),
      createdAt: new Date("2026-07-22T00:00:00.000Z").toISOString()
    }];
    const mirrorDir = healthyMirror(root, dataset);

    const resolution = resolveStoreForCommand({
      command: "scratchpad",
      argv: writeArgv(),
      root,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: liveStore(),
      env: WRITE_ENV
    });
    expect(resolution.servedFromMirror).toBe(true);
    await expect(resolution.store.resolveAgentEnrollment(tokenHash)).resolves.toMatchObject({ agentId: "agent_codex" });
    await expect(runtimeStore.resolveAgentEnrollment(tokenHash)).resolves.toBeNull();
  });
});


describe("runtime hydration retry deadline", () => {
  it.each(["hook-stop", "hook-session-end", "hook-precompact"])("passes only the remaining final dispatch budget to %s retry", async (command) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T00:00:00Z"));
    const budgets: Array<number | undefined> = [];
    const attemptsAt: number[] = [];
    class TransientStore extends InMemoryHubStore {
      async refresh(_input: unknown, options?: { hydrationBudgetMs?: number }) {
        budgets.push(options?.hydrationBudgetMs);
        attemptsAt.push(Date.now());
        if (budgets.length === 1) {
          vi.setSystemTime(Date.now() + 500);
          throw new StoreHydrationError({ facet: "receipts", table: "tool_call_receipts", message: "fetch failed" });
        }
      }
    }
    try {
      resolveStoreForCommand({ command, root: boundRepo(), liveStore: new TransientStore(createDemoDataset()), env: {} });
      const hydration = hydrateRuntimeStore(SCOPE, cliDispatchHydrationOptionsForLabel(command, {
        eventName: hydrationEventNameForCliCommand(command, {})
      }));
      await vi.runAllTimersAsync();
      await hydration;
      expect(attemptsAt).toHaveLength(2);
      expect(budgets).toEqual([8_000, 8_000 - (attemptsAt[1]! - attemptsAt[0]!)]);
      expect(budgets[1]).toBeLessThanOrEqual(5_500);
    } finally {
      vi.useRealTimers();
    }
  });
});
