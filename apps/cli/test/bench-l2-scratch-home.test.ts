import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { L2TaskSpec } from "@serai/bench";
import { createDemoDataset, DEFAULT_TUNING, InMemoryHubStore } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildL2FrameSeedManifest, compileL2FrameForTask } from "../src/bench/l2-frame-report.js";
import { installL2ScratchHarness, plantL2ConnectedRepoMemory } from "../src/bench/l2-scratch-home.js";
import { harnessSessionStartNudge } from "../src/harness-session-start.js";
import { buildCanonicalSet } from "../src/harness-manifest.js";
import { resolveHubInvocationParts } from "../src/hub-invocation.js";
import { loadInstalled } from "../src/harness-state.js";
import { SERAI_BLOCK_START } from "../src/memory-blocks.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// HUBREV-P1 delta D1. One case spawns the real SessionStart preview through the bench.
useSpawnSuiteTimeouts();

// The installer bakes resolveHubInvocation() into hook commands: `hub` when it is on PATH, else the
// current process entry. Inside a Vitest fork that entry is tinypool's worker
// (.../tinypool/dist/entry/process.js), so on a machine without the `hub` shim the SessionStart hook
// pointed at it, the hook grammar did not recognize it, and the verdict reported hook:SessionStart
// drift. Pin the invocation through the resolver's override so these cases do not depend on PATH.
const previousHubInvocation = process.env.SERAI_HUB_INVOCATION;
beforeAll(() => {
  process.env.SERAI_HUB_INVOCATION = "hub";
});
afterAll(() => {
  if (previousHubInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
  else process.env.SERAI_HUB_INVOCATION = previousHubInvocation;
});

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(workspaceRoot, "apps", "cli", "src", "index.ts");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function detectOnlyVerdict(home: string, repo: string, surface: "codex" | "claude-code"): string | undefined {
  const previous = process.env.SERAI_HARNESS_AUTOUPDATE;
  process.env.SERAI_HARNESS_AUTOUPDATE = "0";
  try {
    return harnessSessionStartNudge(home, repo, surface, undefined);
  } finally {
    if (previous === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
    else process.env.SERAI_HARNESS_AUTOUPDATE = previous;
  }
}

describe("installL2ScratchHarness (HUBREV-P1 delta D1)", () => {
  it("registers an executable CLI from a library host without hub on PATH", () => {
    const home = tempDir("serai-library-launcher-");
    const previousPath = process.env.PATH;
    const previousOverride = process.env.SERAI_HUB_INVOCATION;
    try {
      process.env.PATH = "";
      delete process.env.SERAI_HUB_INVOCATION;
      const launcher = resolveHubInvocationParts();
      const result = spawnSync(launcher.command, [
        ...launcher.args, "harness-version", "--json", "--repoRoot", workspaceRoot, "--homeDir", home
      ], {
        cwd: workspaceRoot,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: "utf8",
        timeout: SPAWN_CHILD_WATCHDOG_MS,
        killSignal: "SIGKILL"
      });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        bundleVersion: buildCanonicalSet(workspaceRoot).bundleVersion
      });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousOverride === undefined) delete process.env.SERAI_HUB_INVOCATION;
      else process.env.SERAI_HUB_INVOCATION = previousOverride;
    }
  });

  it.each(["codex", "claude-code"] as const)("installs the current %s harness so the adapter's detect-only verdict is silent in a connected repo", (surface) => {
    const home = tempDir("serai-bench-home-d1-");
    const bare = detectOnlyVerdict(home, tempDir("serai-l2-d1-repo-"), surface);
    expect(bare).toMatch(/^Serai harness is stale vs this CLI's /);

    const harness = installL2ScratchHarness({ homeDir: home, surface, repoRoot: workspaceRoot });
    expect(harness).toEqual({ surface, release: expect.any(String), bundleVersion: expect.stringMatching(/\S/) });
    const installed = loadInstalled(home);
    expect(installed?.bundleVersion).toBe(harness?.bundleVersion);
    // The steady state after the client restart `hub update` asks for.
    expect(installed?.pendingRestart).not.toBe(true);

    // A connected repo carries the committed memory block; the home install alone is not enough.
    const repo = tempDir("serai-l2-d1-repo-");
    expect(detectOnlyVerdict(home, repo, surface)).toMatch(/memory:/);
    plantL2ConnectedRepoMemory({ homeDir: home, workdir: repo, surface, repoRoot: workspaceRoot });
    expect(detectOnlyVerdict(home, repo, surface)).toBeUndefined();
    const memoryFile = join(repo, surface === "codex" ? "AGENTS.md" : "CLAUDE.md");
    expect(readFileSync(memoryFile, "utf8")).toContain(SERAI_BLOCK_START);
  });

  it("pins the same install identity in two fresh homes, as the two stage-0 invocations of one run get", () => {
    const first = installL2ScratchHarness({ homeDir: tempDir("serai-bench-home-d1-"), surface: "codex", repoRoot: workspaceRoot });
    const second = installL2ScratchHarness({ homeDir: tempDir("serai-bench-home-d1-"), surface: "codex", repoRoot: workspaceRoot });
    expect(first?.bundleVersion).toMatch(/\S/);
    expect(second).toEqual(first);
  });

  it("installs nothing for a surface whose SessionStart adapter reports no harness state", () => {
    const home = tempDir("serai-bench-home-d1-");
    expect(installL2ScratchHarness({ homeDir: home, surface: "openclaw", repoRoot: workspaceRoot })).toBeUndefined();
    expect(readdirSync(home)).toEqual([]);
  });

  it("plants only the project memory target, never home memory", () => {
    const home = tempDir("serai-bench-home-d1-");
    const repo = tempDir("serai-l2-d1-repo-");
    plantL2ConnectedRepoMemory({ homeDir: home, workdir: repo, surface: "codex", repoRoot: workspaceRoot });
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("the bench's hub cell on a current install (HUBREV-P1 delta D1)", () => {
  it("receives the handler render with nothing appended: no stale-harness line", async () => {
    const home = tempDir("serai-bench-home-d1-");
    installL2ScratchHarness({ homeDir: home, surface: "codex", repoRoot: workspaceRoot });
    const workdir = tempDir("serai-l2-d1-work-");
    const task = {
      schemaVersion: 1,
      taskId: "l2-d1-current-install",
      title: "l2-d1-current-install",
      family: "needle-retrieval",
      stratum: "quality",
      parity: "workdir",
      prompt: "Resolve the quartz lighthouse recovery procedure from the seeded Hub context.",
      timeoutMinutes: 1,
      markers: [],
      provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "test", createdAt: "2026-09-25T00:00:00.000Z" },
      expected: { summary: "test", checkerModule: "./check.js" },
      hubSeed: { documents: [], facts: [] }
    } as L2TaskSpec;
    const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
    const env = {
      ...parentEnv,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: "1",
      SERAI_AUTH_MODE: "local",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    } as Record<string, string>;
    const compiled = await compileL2FrameForTask({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      resolvedArmTuning: { tuning: DEFAULT_TUNING },
      assignment: { cellId: "l2-d1:l2-d1-current-install:hub-incumbent:r0", arm: "hub-incumbent" },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      homeDir: home,
      task,
      runSpec: { prompt: task.prompt, workdir, timeoutMs: 60_000, env, model: "gpt-6-astra", reasoningEffort: "high" },
      manifest: buildL2FrameSeedManifest([task]),
      seedDelivery: "shipping",
      capsuleRenderer: "shipping"
    });
    expect(readFileSync(join(workdir, "AGENTS.md"), "utf8")).toContain(SERAI_BLOCK_START);
    expect(compiled.sessionStartInjection?.adapterAppend).toBe("");
    expect(compiled.sessionStart).toMatchObject({ outcome: "rendered", adapterAppendTokens: 0 });
    expect(compiled.deliveredCapsule.promptPrefix).not.toMatch(/Serai harness is stale/);
    expect(compiled.deliveredCapsule.promptPrefix).toBe(compiled.sessionStartInjection?.handlerContext);
  });
});
