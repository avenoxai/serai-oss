import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle, createDemoDataset } from "@serai/core";
import { cachedContextReadRecipe, cachedContextFrameContractHash, cachedHydratedContextFrame, rememberContextReadRecipe } from "../src/dispatch/context-frame-cache.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// This suite spawns four concurrent tsx workers per case to race the context-frame cache; four
// children cost seconds each under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, lifecycle: "session-start" as const, sessionId: "concurrent-session" };
const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const cacheModule = new URL("../src/dispatch/context-frame-cache.ts", import.meta.url).href;
const worker = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [cacheModule, cachePath, root, kind, scopeJson] = process.argv.slice(1);
const api = await import(cacheModule);
const scope = JSON.parse(scopeJson);
const originalRead = fs.readFileSync;
let first = true;
fs.readFileSync = function(path, ...args) {
  const data = originalRead.call(this, path, ...args);
  if (String(path) === cachePath && first) {
    first = false;
    fs.writeFileSync(root + '/ready-' + kind, 'ready');
    const deadline = Date.now() + 150;
    // Fault injection widens the stale-read window. With locking, later writers
    // wait outside the critical section; without it, all four read the empty file.
    while (fs.readdirSync(root).filter(name => name.startsWith('ready-')).length < 4 && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  return data;
};
syncBuiltinESMExports();
process.send('ready');
process.once('message', () => {
  if (kind === 'contract') api.rememberContextFrameContractHash(scope, 'contract-kept', 'agent-first-kept');
  else if (kind === 'frame') {
    const frame = JSON.parse(originalRead(root + '/frame.json', 'utf8'));
    api.rememberHydratedContextFrame(frame.contextSnapshotId, frame, scope);
  } else api.rememberContextReadRecipe('same-snapshot', scope, { taskHint: kind }, {}, []);
  process.disconnect();
});
`;

describe("cross-process recipe cache mutation", () => {
  let root: string;
  let cachePath: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-recipe-process-"));
    cachePath = join(root, "cache.json");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", cachePath);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("serializes simultaneous recipe, contract and full-frame writers without lost updates", async () => {
    const frame = buildContextFrameFromBundle(buildContextBundle(createDemoDataset(), scope), { include: ["memories"] });
    writeFileSync(join(root, "frame.json"), JSON.stringify(frame));
    writeFileSync(cachePath, JSON.stringify({ version: 1, entries: {} }));
    const children = ["recipe-a", "recipe-b", "contract", "frame"].map(kind => {
      const child = spawn(process.execPath, ["--import", pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href, "--input-type=module", "-e", worker, cacheModule, cachePath, root, kind, JSON.stringify(scope)], {
        cwd: cliRoot, env: { ...process.env, HOME: root, SERAI_CONTEXT_CACHE_PATH: cachePath }, stdio: ["ignore", "ignore", "pipe", "ipc"]
      });
      let stderr = "";
      child.stderr?.on("data", chunk => { stderr += String(chunk); });
      const ready = new Promise<void>(resolveReady => child.once("message", () => resolveReady()));
      const done = new Promise<void>((resolveDone, reject) => {
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolveDone() : reject(new Error(`worker ${kind} exit ${code}: ${stderr}`)));
      });
      return { child, ready, done };
    });
    const timeout = setTimeout(() => children.forEach(({ child }) => child.kill("SIGKILL")), SPAWN_CHILD_WATCHDOG_MS);
    try {
      await Promise.all(children.map(({ ready, done }) => Promise.race([ready, done])));
      children.forEach(({ child }) => child.send("go"));
      await Promise.all(children.map(({ done }) => done));
    } finally { clearTimeout(timeout); children.forEach(({ child }) => { if (child.exitCode === null) child.kill("SIGKILL"); }); }
    expect(() => cachedContextReadRecipe("same-snapshot", scope)).toThrow(/ambiguous/);
    expect(cachedContextFrameContractHash(scope)).toBe("contract-kept");
    expect(cachedHydratedContextFrame(frame.contextSnapshotId, scope)?.frame.contextSnapshotId).toBe(frame.contextSnapshotId);
  });

  it("recovers a stale dead owner but times out without overwriting a live owner's cache", () => {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    expect(dead.status).toBe(0);
    writeFileSync(`${cachePath}.lock`, JSON.stringify({ pid: Number(dead.stdout) }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${cachePath}.lock`, old, old);
    expect(rememberContextReadRecipe("snapshot", scope, { task: "recovered" }, {}, [])).toEqual({ status: "stored" });
    const before = readFileSync(cachePath, "utf8");
    writeFileSync(`${cachePath}.lock`, JSON.stringify({ pid: process.pid }));
    utimesSync(`${cachePath}.lock`, old, old);
    expect(rememberContextReadRecipe("snapshot", scope, { task: "must not overwrite" }, {}, [])).toMatchObject({ status: "unavailable" });
    expect(readFileSync(cachePath, "utf8")).toBe(before);
  });
});
