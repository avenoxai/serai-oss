import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to drive `hub task complete` error paths;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const scope = [
  "--workspace", "ws_demo",
  "--project", "proj_serai",
  "--actor", "agent_codex",
  "--surface", "codex"
];

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[], storePath: string): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_STORE_PATH: storePath,
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hub ${args[0]} timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
    child.stdin?.end();
  });
}

async function delegateExecutor(storePath: string): Promise<string> {
  const delegated = await runHub([
    "delegate", "--json", ...scope,
    "--content", "Exercise completion error output.",
    "--assignedActor", "agent_codex",
    "--assignedSurface", "codex",
    "--laneRole", "executor",
    "--laneClaims", "packages/core/src/fleet-lanes.ts"
  ], storePath);
  expect(delegated.code).toBe(0);
  return (JSON.parse(delegated.stdout) as { task: { id: string } }).task.id;
}

const invalidResult = JSON.stringify({
  summary: "implemented",
  touchedFiles: ["packages/core/src/fleet-lanes.ts"],
  diagnostics: [{ status: "failed", command: "pnpm test", scope: "apps/cli" }],
  evidenceRefs: ["apps/cli/test/task-complete-errors.test.ts"],
  verificationStatus: "passed"
});

describe("task terminal command errors", () => {
  it("surfaces executor completion fields in task status and the delegation brief", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-contract-docs-"));
    try {
      const storePath = join(tempDir, "store.jsonl");
      const taskId = await delegateExecutor(storePath);

      const status = await runHub(["task-status", "--json", ...scope, "--taskId", taskId], storePath);
      expect(status.code).toBe(0);
      expect((JSON.parse(status.stdout) as {
        state: string;
        value?: { task?: { metadata?: { fleet?: { completionContract?: { requiredResultFields?: string[] } } } } };
      }).value?.task?.metadata?.fleet?.completionContract?.requiredResultFields).toEqual([
        "summary",
        "commands",
        "touchedFiles",
        "diagnostics",
        "evidenceRefs",
        "verificationStatus"
      ]);

      const brief = await runHub(["task", "brief", taskId, "--json", ...scope], storePath);
      expect(brief.code).toBe(0);
      expect((JSON.parse(brief.stdout) as { brief: string }).brief).toContain(
        "Completion requires result fields: summary, commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus."
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("prints the full completion-contract envelope to stdout under --json and exits non-zero", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-complete-json-"));
    try {
      const storePath = join(tempDir, "store.jsonl");
      const taskId = await delegateExecutor(storePath);
      const result = await runHub([
        "task-complete", "--json", ...scope,
        "--taskId", taskId,
        "--runStatus", "succeeded",
        "--result", invalidResult
      ], storePath);

      expect(result.code).not.toBe(0);
      expect(result.stdout.trim()).not.toBe("");
      const payload = JSON.parse(result.stdout) as {
        error: { code: string; message: string; problems?: string[]; requiredShape?: Record<string, unknown> };
      };
      expect(payload.error.code).toBe("completion_contract_violation");
      expect(payload.error.problems).toEqual([
        "result.commands is required for executor lanes",
        "diagnostics must include at least one passed entry with command, scope, and evidenceRef",
        "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
      ]);
      expect(payload.error.requiredShape).toMatchObject({
        summary: "done",
        commands: ["pnpm test"],
        verificationStatus: "passed"
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("prints a readable human completion error and exits non-zero", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-complete-human-"));
    try {
      const storePath = join(tempDir, "store.jsonl");
      const taskId = await delegateExecutor(storePath);
      const result = await runHub([
        "task-complete", ...scope,
        "--taskId", taskId,
        "--runStatus", "succeeded",
        "--result", invalidResult
      ], storePath);

      expect(result.code).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/completion contract|completion requires|requires result fields/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("prints a typed absent task-claim result to stdout under --json and exits non-zero", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-task-claim-json-"));
    try {
      const result = await runHub([
        "task-claim", "--json", ...scope,
        "--taskId", "task_missing"
      ], join(tempDir, "store.jsonl"));

      expect(result.code).not.toBe(0);
      expect(result.stdout.trim()).not.toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        state: "absent",
        committed: false,
        retryable: false,
        failure: expect.stringMatching(/not found/i)
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
