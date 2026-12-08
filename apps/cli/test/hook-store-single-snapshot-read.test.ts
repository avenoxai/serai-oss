import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, persistMirrorSnapshot, type HubDataset } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSeraiCacheDir } from "../src/agent-config.js";
import { mirrorHasRequiredHookKernel } from "../src/hook-mirror-readiness.js";
import { createHookRuntimeStoreExtras, shouldUseFullRuntimeFallbackForHook } from "../src/runtime-store-hook.js";

/**
 * A hook STORE RESOLVE must parse `snapshot.json` AT MOST ONCE.
 *
 * It used to parse it twice on every governed tool call: the mirror-readiness predicate
 * fully parsed the file, kept a boolean, and threw the dataset away, and then the
 * `MirrorSnapshotStore` constructor parsed the identical bytes again. On a cold or
 * scope-mismatched mirror the fallback predicate re-entered the resolver and paid a
 * third parse. With a dogfood-scale snapshot (tens of MB) that is more than the entire
 * optimized hook budget, on the hottest path in the product.
 *
 * The bound is per RESOLVE — `createHookRuntimeStoreExtras()` — and deliberately not per
 * PROCESS, because two further reads live outside it and are supposed to:
 *
 *   - `readSessionCloseoutSignals` (packages/core/src/store/mirror.ts) re-reads the file
 *     on purpose during `hook-stop`, to observe peer processes' writes rather than this
 *     process's own in-place mutations;
 *   - a lifecycle hook that falls through to the DURABLE runtime re-resolves through
 *     `apps/cli/src/runtime-store.ts`'s full twin. The slim selector hands its decision
 *     across the deferred import so that twin does not parse the same file again.
 *
 * These tests count REAL `fs.readFileSync` calls (the wrapper delegates to the original,
 * so the real load/validate/construct code runs end to end — nothing here mocks a core
 * internal). The counting spans the `@serai/core` boundary, which is why it catches both
 * the CLI-side predicate and the store constructor.
 */

const require = createRequire(import.meta.url);
const SNAPSHOT_SUFFIX = join("x", "snapshot.json").slice(1); // separator + file name

interface FsReadModule {
  readFileSync: (...args: unknown[]) => unknown;
}

async function countSnapshotReads<T>(run: () => Promise<T>): Promise<{ result: T; reads: string[] }> {
  const fs = require("node:fs") as FsReadModule;
  const original = fs.readFileSync;
  const reads: string[] = [];
  fs.readFileSync = function patched(this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].endsWith(SNAPSHOT_SUFFIX)) reads.push(args[0]);
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try {
    return { result: await run(), reads };
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
}

const HOOK_STOP_ARGV = ["node", "hub", "hook-stop", "--surface", "codex", "--json"];
const HOOK_PRETOOL_ARGV = ["node", "hub", "hook-pretool", "--surface", "codex", "--json"];
/** No demo actor serves this surface, so the mirror KERNEL check fails on a file that loads fine. */
const HOOK_PRETOOL_UNSERVED_SURFACE_ARGV = [
  "node",
  "hub",
  "hook-pretool",
  "--surface",
  "no-such-surface-xyz",
  "--json"
];
const BOUND_SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

const roots: string[] = [];
let previousCwd: string;
let previousArgv: string[];
const ENV_KEYS = [
  "SERAI_STORE_MODE",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE",
  "SERAI_CONTEXT_CACHE_PATH",
  "SERAI_CACHE_DIR",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NODE_ENV"
] as const;
let previousEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  previousCwd = process.cwd();
  previousArgv = process.argv;
  previousEnv = {};
  for (const key of ENV_KEYS) {
    previousEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  process.chdir(previousCwd);
  process.argv = previousArgv;
  for (const key of ENV_KEYS) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  // `runtime-store.js` binds a process-wide root singleton (`initializedRuntimeRoot`) the
  // first time the durable fallback defer-imports it, and refuses to reopen for a second
  // root. Every case here runs in its own temp repo, so the registry has to be cleared or
  // the SECOND case to take that branch dies on a stale root instead of on its assertions.
  vi.resetModules();
});

function boundRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-hook-single-read-"));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`
  );
  return root;
}

function unboundRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-hook-single-read-unbound-")));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  return root;
}

function persistBoundSnapshot(
  root: string,
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string } = { workspaceId: "ws_demo", projectId: "proj_serai" }
): void {
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) throw new Error("expected bound repo mirror directory");
  persistMirrorSnapshot(mirrorDir, dataset, scope);
}

/** Enter the repo the way a hook process does: cwd + argv are the only inputs. */
function enterHook(root: string, argv: readonly string[]): void {
  process.chdir(root);
  process.argv = [...argv];
}

describe("hook store resolution reads snapshot.json at most once", () => {
  it("uses the hosted store when explicit mirror mode has no resolvable cache directory", async () => {
    const root = unboundRepo();
    enterHook(root, HOOK_STOP_ARGV);
    process.env.SERAI_STORE_MODE = "mirror";
    process.env.SUPABASE_URL = "https://runtime-fixture.invalid";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE";

    const selected: string[] = [];
    const store = await createHookRuntimeStoreExtras((mode) => selected.push(mode));

    expect(resolveSeraiCacheDir(root)).toBeUndefined();
    expect(store.capabilities.backendKind).toBe("supabase");
    expect(selected).toEqual(["network"]);
  });

  it("keeps a store named by path when explicit mirror mode has no cache directory", async () => {
    const root = unboundRepo();
    enterHook(root, HOOK_STOP_ARGV);
    process.env.SERAI_STORE_MODE = "mirror";
    process.env.SERAI_STORE_PATH = join(root, "hub.jsonl");
    process.env.SUPABASE_URL = "https://runtime-fixture.invalid";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE";

    const selected: string[] = [];
    const store = await createHookRuntimeStoreExtras((mode) => selected.push(mode));

    // The hosted credentials are present, and core precedence would pick them over a JSONL
    // path: the hook must stay on the path the operator named and must not report a fallback.
    expect(store.capabilities.backendKind).toBe("jsonl");
    expect(selected).toEqual([]);
  });

  it("keeps the demo runtime local when explicit mirror mode has no cache directory", async () => {
    const root = unboundRepo();
    enterHook(root, HOOK_STOP_ARGV);
    process.env.SERAI_STORE_MODE = "mirror";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SUPABASE_URL = "https://runtime-fixture.invalid";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE";

    const selected: string[] = [];
    const store = await createHookRuntimeStoreExtras((mode) => selected.push(mode));

    expect(store.capabilities.backendKind).toBe("in-memory");
    expect(selected).toEqual([]);
  });

  it.each([
    ["an unset mode", {}],
    ["explicit mirror mode", { SERAI_STORE_MODE: "mirror" }]
  ])("applies the same fallback guards to %s without a cache directory", (_label, modeEnv) => {
    const root = unboundRepo();
    const pathEnv = { SERAI_STORE_PATH: join(root, "hub.jsonl") };

    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { ...modeEnv })).toBe(true);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, root, { ...modeEnv })).toBe(true);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { ...modeEnv, ...pathEnv })).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { ...modeEnv, SERAI_RUNTIME_MODE: "demo" })).toBe(false);
    // Not a hook the mirror serves: the fallback predicate never applies.
    expect(shouldUseFullRuntimeFallbackForHook(["node", "hub", "receipts", "--json"], root, { ...modeEnv })).toBe(false);
  });

  it("keeps explicit mirror mode on the mirror when the cache directory resolves", () => {
    const root = boundRepo();
    expect(resolveSeraiCacheDir(root)).toBeDefined();
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { SERAI_STORE_MODE: "mirror" })).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, root, { SERAI_STORE_MODE: "mirror" })).toBe(false);
  });

  it("reads it exactly once on a ready mirror and boots the store warm from that parse", async () => {
    const root = boundRepo();
    persistBoundSnapshot(root, createDemoDataset());
    enterHook(root, HOOK_STOP_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    expect(reads).toHaveLength(1);
    expect(process.env.SERAI_STORE_MODE).toBe("mirror");
    expect(store.capabilities.backendKind).toBe("mirror");
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain("ws_demo");
  });

  it("reads it exactly once on a cold decision hook whose snapshot is scope-mismatched", async () => {
    const root = boundRepo();
    persistBoundSnapshot(root, createDemoDataset(), { workspaceId: "ws_other", projectId: "proj_other" });
    enterHook(root, HOOK_PRETOOL_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    // Cold PreToolUse still stays local, and the foreign snapshot is still rejected —
    // the only change is that the rejection costs one parse instead of two.
    expect(reads).toHaveLength(1);
    expect(store.capabilities.backendKind).toBe("mirror");
    expect(store.snapshot().workspaces).toEqual([]);
  });

  it("hands over a scope-matched snapshot the kernel check rejected and still boots warm", async () => {
    const root = boundRepo();
    persistBoundSnapshot(root, createDemoDataset());
    // Precondition asserted, not assumed: this file LOADS (scope matches the binding) and
    // only the kernel check fails. If demo fixtures ever grow an actor for this surface the
    // test goes red rather than silently testing nothing.
    expect(mirrorHasRequiredHookKernel(createDemoDataset(), BOUND_SCOPE, HOOK_PRETOOL_UNSERVED_SURFACE_ARGV))
      .toBe(false);
    enterHook(root, HOOK_PRETOOL_UNSERVED_SURFACE_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    expect(reads).toHaveLength(1);
    expect(store.capabilities.backendKind).toBe("mirror");
    // The hand-off must carry a kernel-INCOMPLETE file too: `hook-pretool` and
    // `hook-permission-request` stay on the mirror when the kernel check fails, and the
    // store's own load would have succeeded on exactly these bytes. Narrowing the hand-off
    // to `kernelReady ? file : null` would cold-boot every such PreToolUse — this is the
    // only assertion in the suite that would catch it (mode-only tests would stay green).
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain(BOUND_SCOPE.workspaceId);
    expect(store.snapshot().actors.length).toBeGreaterThan(0);
  });

  it("reads it exactly once when a non-decision hook rejects the mirror and resolves the mode once", async () => {
    const root = boundRepo();
    persistBoundSnapshot(root, createDemoDataset(), { workspaceId: "ws_other", projectId: "proj_other" });
    // A store path keeps the whole resolve local: `fullRuntimeFallbackForMode` returns false
    // when SERAI_STORE_PATH is set, so this case pins the RESOLVE, not the durable fallback
    // (the case below covers that branch). The resolver work under test is identical.
    process.env.SERAI_STORE_PATH = join(root, "hub.jsonl");
    enterHook(root, HOOK_STOP_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    // Pins the double-resolve dedupe: the mode resolve and the fallback predicate used to
    // walk the selector twice, so a rejected mirror cost two parses and produced no store.
    expect(reads).toHaveLength(1);
    expect(process.env.SERAI_STORE_MODE).toBeUndefined();
    expect(store.capabilities.backendKind).not.toBe("mirror");
  });

  // The durable-fallback branch with a mirror actually on disk: no SERAI_STORE_PATH and no
  // demo mode, so `fullRuntimeFallbackForMode` is true and the resolve defer-imports
  // `runtime-store.js`, whose full twin must accept the carried cold decision. Every other case
  // either stays local or (the unbound one below) reaches the branch with no mirror to read.
  it("reuses the cold-mirror decision when a lifecycle hook falls through to the durable runtime", async () => {
    const root = boundRepo();
    persistBoundSnapshot(root, createDemoDataset(), { workspaceId: "ws_other", projectId: "proj_other" });
    enterHook(root, HOOK_STOP_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    // The fallback was actually taken: a mirror-mode store would mean the branch was skipped.
    expect(process.env.SERAI_STORE_MODE).toBeUndefined();
    expect(store.capabilities.backendKind).not.toBe("mirror");
    // The real deferred-import path must preserve the slim probe as the only parse. Reverting
    // the hand-off makes this 2, so this assertion is the regression rather than a mode proxy.
    expect(reads).toHaveLength(1);
  });

  it("reports the mirror only for a store that is the mirror, and the network only for the durable fallback", async () => {
    const warm = boundRepo();
    persistBoundSnapshot(warm, createDemoDataset());
    enterHook(warm, HOOK_STOP_ARGV);
    const warmModes: string[] = [];
    const warmStore = await createHookRuntimeStoreExtras((mode) => warmModes.push(mode));
    expect(warmStore.capabilities.backendKind).toBe("mirror");
    expect(warmModes).toEqual(["mirror"]);

    delete process.env.SERAI_STORE_MODE;
    const cold = boundRepo();
    persistBoundSnapshot(cold, createDemoDataset(), { workspaceId: "ws_other", projectId: "proj_other" });
    enterHook(cold, HOOK_STOP_ARGV);
    const coldModes: string[] = [];
    const coldStore = await createHookRuntimeStoreExtras((mode) => coldModes.push(mode));
    expect(coldStore.capabilities.backendKind).not.toBe("mirror");
    expect(coldModes).toEqual(["network"]);
  });

  it("reports no store mode for a recorded local store, which is neither mirror nor network", async () => {
    const root = boundRepo();
    process.env.SERAI_STORE_PATH = join(root, "hub.jsonl");
    enterHook(root, HOOK_STOP_ARGV);
    const modes: string[] = [];

    const store = await createHookRuntimeStoreExtras((mode) => modes.push(mode));

    expect(store.capabilities.backendKind).toBe("jsonl");
    expect(modes).toEqual([]);
  });

  it("reads it zero times when the mirror is absent", async () => {
    const root = boundRepo();
    enterHook(root, HOOK_PRETOOL_ARGV);

    const { result: store, reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    expect(reads).toEqual([]);
    expect(store.capabilities.backendKind).toBe("mirror");
    expect(store.snapshot().workspaces).toEqual([]);
  });

  it("reads it zero times when the repo is unbound", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-hook-single-read-unbound-"));
    roots.push(root);
    mkdirSync(join(root, ".git"), { recursive: true });
    enterHook(root, HOOK_PRETOOL_ARGV);

    const { reads } = await countSnapshotReads(() => createHookRuntimeStoreExtras());

    expect(reads).toEqual([]);
    expect(process.env.SERAI_STORE_MODE).toBeUndefined();
  });
});
