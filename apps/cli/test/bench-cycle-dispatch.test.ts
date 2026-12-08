import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCommandHelpPayload, commands } from "../src/cli-help.js";
import { validateCliCommand } from "../src/cli-problem.js";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { createBenchCycleDependencies } from "../src/handlers/bench-cycle.js";
import { defaultRepoRoot } from "../src/onboard.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to drive `hub bench cycle` dispatch;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

const workspaceRoot = defaultRepoRoot();
const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const roots: string[] = [];

async function runHub(args: string[]): Promise<RunResult> {
  const home = mkdtempSync(join(tmpdir(), "serai-bench-cycle-dispatch-"));
  roots.push(home);
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SERAI_ACTOR_ID: "",
        SERAI_FANOUT_ID: "",
        SERAI_FLEET_MANIFEST: "",
        SERAI_INVOKING_SURFACE: "",
        SERAI_LANE_CLAIMS: "",
        SERAI_LANE_ROLE: "",
        SERAI_PROJECT_ID: "",
        SERAI_RUN_ID: "",
        SERAI_SESSION_ID: "",
        SERAI_STORE_PATH: "",
        SERAI_SURFACE: "",
        SERAI_TASK_ID: "",
        SERAI_TESTING_STAGE: "",
        SERAI_WORKSPACE_ID: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    // This is only a hung-child watchdog; the assertion awaits the process close
    // signal and never waits for this duration on the successful path.
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hub ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    timeout.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolveResult({ stdout, stderr, code });
    });
  });
}

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("bench-cycle production dispatch", () => {
  it("constructs the complete production dependency adapter from runtime pieces", () => {
    const dependencies = createBenchCycleDependencies({
      flags: { surface: "codex" },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["bench-cycle", "run"],
      flushRuntimeStore: async () => {},
      requireActorForCommand: (actorId, command) => {
        if (!actorId) throw new Error(`${command} requires an actor.`);
        return actorId;
      },
      l2Defaults: {
        reps: 4,
        concurrency: 6,
        agent: { model: "gpt-6-astra", reasoningEffort: "high" }
      },
      repoRoot: workspaceRoot
    });

    expect(Object.keys(dependencies).sort()).toEqual([
      "buildL2Report",
      "getApprovalState",
      "invokeCli",
      "resumeApproval",
      "runFramePreflight",
      "runL0",
      "runL1",
      "runL2Arm"
    ]);
  });

  it("rejects a viewer before constructing production benchmark dependencies", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const flushRuntimeStore = vi.fn(async () => {});
    const before = {
      workspaces: store.snapshot().workspaces.length,
      actors: store.snapshot().actors.length,
      approvals: store.snapshot().approvals.length,
      receipts: store.snapshot().receipts.length,
      resourceVersions: store.snapshot().resourceVersions.length,
      overrides: store.snapshot().workspaceTuningOverrides.length
    };

    expect(() => createBenchCycleDependencies({
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      argv: ["bench-cycle", "run"],
      flushRuntimeStore,
      requireActorForCommand: (actorId, command) => {
        if (!actorId) throw new Error(`${command} requires an actor.`);
        return actorId;
      },
      l2Defaults: {
        reps: 4,
        concurrency: 6,
        agent: { model: "gpt-6-astra", reasoningEffort: "high" }
      },
      repoRoot: workspaceRoot
    })).toThrow(/Actor agent_readonly requires write permission to execute bench-cycle:run\./);

    expect(flushRuntimeStore).not.toHaveBeenCalled();
    expect({
      workspaces: store.snapshot().workspaces.length,
      actors: store.snapshot().actors.length,
      approvals: store.snapshot().approvals.length,
      receipts: store.snapshot().receipts.length,
      resourceVersions: store.snapshot().resourceVersions.length,
      overrides: store.snapshot().workspaceTuningOverrides.length
    }).toEqual(before);
  });

  it("publishes scoped help for the live run rather than the global flag catalog", () => {
    const help = buildCommandHelpPayload("bench-cycle", [
      { name: "cycleId", description: "Cycle id." },
      { name: "maxCellStarts", description: "Cell cap." },
      { name: "json", description: "Machine output." }
    ]);

    expect(help.known).toBe(true);
    expect(help.detail?.subcommands).toEqual([
      expect.objectContaining({ name: "run" })
    ]);
    expect(help.detail?.synopsis).toContain("deterministic W0 self-improvement cycle");
    expect(help.detail?.flagNames).toEqual(expect.arrayContaining([
      "cycleId",
      "cyclesRoot",
      "candidates",
      "maxCellStarts",
      "maxTotalTokens",
      "wallClockSeconds"
    ]));
  });

  it("recognizes the two-word run verb and rejects malformed subcommands before dispatch", () => {
    const registry = [...commands, "bench-cycle-run", "bench-cycle:run"];
    const runArgv = ["bench-cycle", "run", "--json"];
    const runVariant = commandVariantFor("bench-cycle", runArgv);

    expect(runVariant).toBe("bench-cycle:run");
    expect(validateCliCommand("bench-cycle", runVariant, runArgv, registry)).toBeUndefined();

    const malformedArgv = ["bench-cycle", "rum", "--json"];
    expect(validateCliCommand(
      "bench-cycle",
      commandVariantFor("bench-cycle", malformedArgv),
      malformedArgv,
      registry
    )).toMatchObject({
      code: "unknown_command",
      message: "Unknown subcommand \"rum\" for \"bench-cycle\".",
      hint: expect.stringContaining("hub bench-cycle run")
    });
  });

  it("reaches the wired handler without starting a bench run when the cycle id is absent", async () => {
    const result = await runHub([
      "bench-cycle",
      "run",
      "--workspace",
      "ws_demo",
      "--project",
      "proj_serai",
      "--actor",
      "agent_codex",
      "--surface",
      "codex",
      "--json"
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: {
        message: expect.stringMatching(/^bench-cycle run requires --cycleId\.$/)
      }
    });
  });

  it("rejects a viewer before cycle validation or live benchmark setup", async () => {
    const result = await runHub([
      "bench-cycle",
      "run",
      "--workspace",
      "ws_demo",
      "--project",
      "proj_serai",
      "--actor",
      "agent_readonly",
      "--surface",
      "codex",
      "--json"
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: {
        message: "Actor agent_readonly requires write permission to execute bench-cycle:run."
      }
    });
  });
});
