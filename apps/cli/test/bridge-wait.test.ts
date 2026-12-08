import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns a long-lived `hub` bridge child and polls it from a second process; a single
// child costs seconds under fleet load, so the package's 30s
// default is an arithmetic false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// The Bridge blocking surface (ADR delegation-bridge.v1), exercised the way it ships:
// two real `hub` processes sharing a JSONL store file. Process A blocks (`task ask
// --wait` / `task watch`); process B acts (answers, asks, completes); A must wake. This
// is the end-to-end proof of JsonlHubStore.syncFromDisk — without the per-tick fold-in,
// A polls its own stale snapshot forever and every test here times out.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Below this file's spawn-suite ceiling so a hung child surfaces with its output attached.
// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
// Grace for a spawned `hub` to reach the point where it owns SIGINT; see the SIGINT case.
const BOOT_GRACE_MS = 20_000;

const ORCHESTRATOR = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code"];
const DELEGATE = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

function spawnHub(args: string[], env: Record<string, string>): { child: ChildProcess; result: Promise<RunResult> } {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: workspaceRoot,
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_ENFORCEMENT: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      ...env
    }
  });
  let stdout = "";
  let stderr = "";
  const result = new Promise<RunResult>((resolveResult, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`spawnHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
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
  return { child, result };
}

async function runHub(args: string[], env: Record<string, string>): Promise<RunResult> {
  return spawnHub(args, env).result;
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function delegateTask(env: Record<string, string>): Promise<{ taskId: string; runId: string }> {
  const delegated = await runHub(["delegate", "--json", ...ORCHESTRATOR, "--content", "bridge wait probe", "--assignedActor", "agent_codex", "--assignedSurface", "codex"], env);
  expect(delegated.code).toBe(0);
  const { task } = parseJson(delegated.stdout) as { task: { id: string; runId: string } };
  return { taskId: task.id, runId: task.runId };
}

// Poll a peer process's view until the pending question lands (or attempts run out).
async function waitForPendingQuestion(env: Record<string, string>, taskId: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const listed = await runHub(["task", "messages", "--json", ...ORCHESTRATOR, "--taskId", taskId], env);
    expect(listed.code).toBe(0);
    const messages = (parseJson(listed.stdout) as { messages: Array<{ id: string }> }).messages;
    if (messages.length > 0) return messages[0]!.id;
    await sleep(300);
  }
  throw new Error(`No pending question appeared on task ${taskId}.`);
}

describe("delegation bridge blocking loops (cross-process JSONL)", () => {
  it("task ask --wait returns the peer process's answer (resolution: answered)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-wait-answer-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      const { taskId } = await delegateTask(env);

      // Process A (the delegate) blocks on its question with a generous TTL.
      const waiting = spawnHub(
        ["task", "ask", "--json", ...DELEGATE, "--taskId", taskId, "--question", "merge strategy?", "--options", "rebase,squash", "--defaultAnswer", "rebase", "--ttlMinutes", "5", "--wait", "--pollSeconds", "0.3"],
        env
      );

      // Process B (the orchestrator) discovers the flushed question and answers it.
      const messageId = await waitForPendingQuestion(env, taskId);
      const answered = await runHub(["task", "answer", "--json", ...ORCHESTRATOR, "--messageId", messageId, "--answer", "rebase — keep linear history", "--ownerOverride"], env);
      expect(answered.code).toBe(0);

      const woke = await waiting.result;
      expect(woke.code).toBe(0);
      const payload = parseJson(woke.stdout) as { resolution: string; message: { status: string; answer?: string }; waitedMs: number };
      expect(payload.resolution).toBe("answered");
      expect(payload.message.status).toBe("answered");
      expect(payload.message.answer).toBe("rebase — keep linear history");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task ask --wait self-resolves to the default on TTL lapse (resolution: expired-with-default, exit 0)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-wait-ttl-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      const { taskId } = await delegateTask(env);
      // ~1.8s TTL: lapses quickly but spans several 0.3s polls.
      const result = await runHub(
        ["task", "ask", "--json", ...DELEGATE, "--taskId", taskId, "--question", "lockfile to honor?", "--defaultAnswer", "pnpm-lock.yaml", "--ttlMinutes", "0.03", "--wait", "--pollSeconds", "0.3"],
        env
      );
      expect(result.code).toBe(0);
      const payload = parseJson(result.stdout) as {
        resolution: string;
        resolutionLegacy?: string;
        message: { status: string; answer?: string; resolution?: string };
      };
      // G231: the wrapper now echoes the DURABLE enum. The old CLI-only spelling
      // survives one release as an explicitly-deprecated alias field.
      expect(payload.resolution).toBe("expired-with-default");
      expect(payload.resolution).toBe(payload.message.resolution);
      expect(payload.resolutionLegacy).toBe("timed_out_default");
      expect(payload.message.status).toBe("expired");
      expect(payload.message.resolution).toBe("expired-with-default");
      expect(payload.message.answer).toBe("pnpm-lock.yaml");

      // The expiry is durable: a late peer answer is rejected loudly.
      const listed = await runHub(["task", "messages", "--json", ...ORCHESTRATOR, "--taskId", taskId, "--status", "expired"], env);
      expect(listed.code).toBe(0);
      const messages = (parseJson(listed.stdout) as { messages: Array<{ id: string }> }).messages;
      expect(messages).toHaveLength(1);
      const late = await runHub(["task", "answer", "--json", ...ORCHESTRATOR, "--messageId", messages[0]!.id, "--answer", "npm", "--ownerOverride"], env);
      expect(late.code).toBe(1);
      expect((parseJson(late.stdout) as { error: { message: string } }).error.message).toMatch(/already expired/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task watch wakes when a peer process asks a question (reason: question)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-watch-question-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      const { taskId } = await delegateTask(env);

      // Process A: the orchestrator watches all its delegated tasks (time-cursor mode).
      const watching = spawnHub(["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.3", "--ttlMinutes", "0.3"], env);

      // Give the watcher a beat to anchor its entry cursor, then B asks.
      await sleep(1_500);
      const asked = await runHub(["task", "ask", "--json", ...DELEGATE, "--taskId", taskId, "--question", "ship behind a flag?", "--defaultAnswer", "yes", "--ttlMinutes", "5"], env);
      expect(asked.code).toBe(0);
      const askedId = (parseJson(asked.stdout) as { message: { id: string } }).message.id;

      const woke = await watching.result;
      expect(woke.code).toBe(0);
      const payload = parseJson(woke.stdout) as { reason: string; pendingQuestions: Array<{ id: string }>; sinceTime?: string };
      expect(payload.reason).toBe("question");
      expect(payload.pendingQuestions.map((message) => message.id)).toContain(askedId);
      expect(payload.sinceTime).toBeTruthy();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task watch wakes when a watched task settles (reason: completion) and the cursor does not re-trigger", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-watch-complete-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      const { taskId } = await delegateTask(env);

      const watching = spawnHub(["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.3", "--ttlMinutes", "0.3"], env);
      await sleep(1_500);
      const completed = await runHub(["task-complete", "--json", ...DELEGATE, "--taskId", taskId, "--runStatus", "succeeded"], env);
      expect(completed.code).toBe(0);

      const woke = await watching.result;
      expect(woke.code).toBe(0);
      const payload = parseJson(woke.stdout) as { reason: string; completions: Array<{ id: string; status: string }>; sinceTime?: string };
      expect(payload.reason).toBe("completion");
      expect(payload.completions.map((task) => task.id)).toContain(taskId);
      expect(payload.completions[0]?.status).toBe("succeeded");

      // Relaunched with the returned cursor, the same completion stays consumed.
      const relaunched = await runHub(["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.3", "--ttlMinutes", "0.02", "--sinceTime", payload.sinceTime!], env);
      expect(relaunched.code).toBe(0);
      const second = parseJson(relaunched.stdout) as { reason: string; completions: unknown[] };
      expect(second.reason).toBe("timeout");
      expect(second.completions).toHaveLength(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task watch flags a dead delegate (reason: stalled) and the returned cursor suppresses the re-wake", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-watch-stalled-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      // Anchor the cursor BEFORE delegation so the stall episode (createdAt + window)
      // is always fresh relative to it, however slowly the watcher process boots.
      const beforeDelegation = new Date(Date.now() - 1_000).toISOString();
      const { taskId } = await delegateTask(env);
      // The delegate process "died at spawn": it never makes hub contact. ~0.6s
      // check-in window over 0.2s polls.
      const woke = await runHub(
        ["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.2", "--ttlMinutes", "0.3", "--sinceTime", beforeDelegation, "--checkinTimeoutMinutes", "0.01"],
        env
      );
      expect(woke.code).toBe(0);
      const payload = parseJson(woke.stdout) as {
        reason: string;
        stalledTasks: Array<{ taskId: string; kind: string; stalledSince: string }>;
        sinceTime?: string;
      };
      expect(payload.reason).toBe("stalled");
      expect(payload.stalledTasks.map((stall) => stall.taskId)).toContain(taskId);
      expect(payload.stalledTasks[0]?.kind).toBe("never-checked-in");
      expect(payload.sinceTime).toBeTruthy();

      // Relaunched with the returned cursor, the same episode does not re-wake — it
      // times out instead — but the stall still rides the payload for remediation.
      const relaunched = await runHub(
        ["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.2", "--ttlMinutes", "0.02", "--sinceTime", payload.sinceTime!, "--checkinTimeoutMinutes", "0.01"],
        env
      );
      expect(relaunched.code).toBe(0);
      const second = parseJson(relaunched.stdout) as { reason: string; stalledTasks: Array<{ taskId: string }> };
      expect(second.reason).toBe("timeout");
      expect(second.stalledTasks.map((stall) => stall.taskId)).toContain(taskId);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task watch exits 0 with reason timeout when nothing happens before --ttlMinutes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-watch-timeout-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      await delegateTask(env);
      const result = await runHub(["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.2", "--ttlMinutes", "0.02"], env);
      expect(result.code).toBe(0);
      const payload = parseJson(result.stdout) as { reason: string; pendingQuestions: unknown[]; completions: unknown[]; sinceTime?: string };
      expect(payload.reason).toBe("timeout");
      expect(payload.pendingQuestions).toHaveLength(0);
      expect(payload.completions).toHaveLength(0);
      expect(payload.sinceTime).toBeTruthy();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("task watch exits 0 with reason interrupt on SIGINT, returning a clean cursor", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-bridge-watch-sigint-"));
    const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
    try {
      await delegateTask(env);
      const watching = spawnHub(["task", "watch", "--json", ...ORCHESTRATOR, "--pollSeconds", "0.3"], env);
      // Let the process boot and enter the poll loop before signalling. `createPollWaiter`
      // installs the SIGINT handler only once the watch handler starts — after tsx transpiles
      // the CLI, the scope resolves and the store hydrates — so a signal that lands before that
      // kills the child with the default disposition (exit 130) and the assertion below reads as
      // a source bug. 4s was measured too short on a loaded box (2026-09-22, CLI-TIMEOUT); this
      // grace stays well under the per-child watchdog so a genuinely wedged child still surfaces.
      await sleep(BOOT_GRACE_MS);
      watching.child.kill("SIGINT");
      const result = await watching.result;
      expect(result.code).toBe(0);
      const payload = parseJson(result.stdout) as { reason: string; sinceTime?: string };
      expect(payload.reason).toBe("interrupt");
      expect(payload.sinceTime).toBeTruthy();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
