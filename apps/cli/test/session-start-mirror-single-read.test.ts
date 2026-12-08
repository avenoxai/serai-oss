import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDemoDataset, persistMirrorSnapshot } from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";

import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// HUBREV-P4 SessionStart fast path: the warm-mirror readiness check and the store construction
// each parsed snapshot.json (56 MB on the operator's machine, ~0.6 s per parse before GC). The
// runtime now hands the readiness parse to the store. Proven by counting real reads of the file
// while `initializeRuntimeStoreForRoot` runs in a fresh process — the module holds process-wide
// state, so it cannot be exercised twice in-process.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const runtimeStoreModule = pathToFileURL(resolve(cliRoot, "src/runtime-store.ts")).href;

const PROBE = `
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const realRead = fs.default.readFileSync;
let snapshotReads = 0;
fs.default.readFileSync = function (path, ...rest) {
  if (String(path).endsWith("snapshot.json")) snapshotReads += 1;
  return realRead.call(this, path, ...rest);
};
syncBuiltinESMExports();
process.argv.push(...JSON.parse(process.env.PROBE_ARGV));
const runtime = await import(process.env.RUNTIME_STORE_MODULE);
runtime.initializeRuntimeStoreForRoot(process.env.FIXTURE_ROOT);
const store = runtime.runtimeStore;
console.log(JSON.stringify({
  snapshotReads,
  storeMode: process.env.SERAI_STORE_MODE ?? null,
  backendKind: store.capabilities.backendKind,
  workspaces: store.snapshot().workspaces.map((workspace) => workspace.id)
}));
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(withSnapshot: boolean): string {
  // realpath: a command that is not a harness bootstrap initializes the runtime at import time from
  // process.cwd(), which macOS reports under /private; the explicit call must name the same root.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-ss-single-read-")));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai", "cache"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
  if (withSnapshot) persistMirrorSnapshot(join(root, ".serai", "cache"), createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
  writeFileSync(join(root, "probe.mjs"), PROBE);
  return root;
}

function probe(root: string, argv: string[]): { snapshotReads: number; storeMode: string | null; backendKind: string; workspaces: string[] } {
  const { FORCE_COLOR: _forceColor, SERAI_STORE_MODE: _mode, SERAI_RUNTIME_MODE: _runtime, SERAI_CACHE_DIR: _cache, ...parentEnv } = process.env;
  const result = spawnSync(process.execPath, [tsxCli, join(root, "probe.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...parentEnv,
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      NO_COLOR: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "",
      PROBE_ARGV: JSON.stringify(argv),
      RUNTIME_STORE_MODULE: runtimeStoreModule,
      FIXTURE_ROOT: root
    }
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
}

describe("SessionStart warm mirror is parsed once", () => {
  it("adopts the readiness parse: one read of snapshot.json, a mirror store, the snapshot's data", () => {
    const root = fixture(true);
    const result = probe(root, ["session-start", "--surface", "codex", "--harness"]);
    expect(result).toMatchObject({ snapshotReads: 1, storeMode: "mirror", backendKind: "mirror" });
    expect(result.workspaces).toContain("ws_demo");
  });

  it("reads nothing and stays off the mirror when no snapshot exists", () => {
    const root = fixture(false);
    const result = probe(root, ["session-start", "--surface", "codex", "--harness"]);
    expect(result).toMatchObject({ snapshotReads: 0, storeMode: null });
    expect(result.backendKind).not.toBe("mirror");
  });

  it("leaves non-SessionStart commands on their own selection path", () => {
    const root = fixture(true);
    const result = probe(root, ["whoami", "--json"]);
    expect(result.storeMode).toBeNull();
    expect(result.snapshotReads).toBe(0);
  });
});
