import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { L2ContextDeliveryModel, L2TaskSpec } from "@serai/bench";
import { createDemoDataset, DEFAULT_TUNING, InMemoryHubStore } from "@serai/core";
import { afterAll, describe, expect, it } from "vitest";

import { l2CellBootstrapEnv } from "../src/bench/l2-bootstrap-env.js";
import { buildL2FrameSeedManifest, buildL2FrameTaskQuery, compileL2FrameForTask, type L2CompiledFrame } from "../src/bench/l2-frame-report.js";
import { CANONICAL_HOOKS } from "../src/harness-canonical.js";
import { harnessSessionStartUpdate, hermesPendingOutboxSummary, renderSessionStartHousekeepingPointer } from "../src/harness-session-start.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";
import { fileURLToPath } from "node:url";

// HUBREV-P1 byte-parity pin. Each case spawns the real CLI twice (the installed SessionStart
// hook and the bench's own bootstrap), so it opts into the spawn-suite ceiling.
useSpawnSuiteTimeouts();

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(workspaceRoot, "apps", "cli", "src", "index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Credential-free demo runtime: every spawn gets a fresh in-memory demo dataset. */
function demoEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return {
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
    CLAUDE_CODE_ENTRYPOINT: "",
    ...extra
  };
}

function parityTask(): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: "l2-shipping-parity",
    title: "l2-shipping-parity",
    family: "needle-retrieval",
    stratum: "quality",
    parity: "workdir",
    prompt: "Resolve the quartz lighthouse recovery procedure from the seeded Hub context.",
    timeoutMinutes: 1,
    markers: [],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "test", createdAt: "2026-09-24T00:00:00.000Z" },
    expected: { summary: "test", checkerModule: "./check.js" },
    hubSeed: { documents: [], facts: [] }
  } as L2TaskSpec;
}

/**
 * The installed SessionStart hook: the hook command (`session-start --surface <s> --harness`)
 * with the host's SessionStart payload on stdin, and the same scope/task argv the bench passes
 * (a host passes none of it; both sides get the same argv so only the preview differs).
 * Returns the `hookSpecificOutput.additionalContext` the host would inject into the agent.
 */
function runInstalledSessionStartHook(input: {
  command: string;
  workdir: string;
  home: string;
  env: NodeJS.ProcessEnv;
  sessionId: string;
  task: L2TaskSpec;
}): Promise<string> {
  const args = [
    ...input.command.split(/\s+/).filter(Boolean),
    "--workspace", WORKSPACE,
    "--project", PROJECT,
    "--actor", ACTOR,
    "--homeDir", input.home,
    "--session", input.sessionId,
    "--task", buildL2FrameTaskQuery(input.task),
    "--intent", "l2 benchmark"
  ];
  return new Promise((resolveContext, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: input.workdir,
      env: l2CellBootstrapEnv({ repoRoot: workspaceRoot, runEnv: input.env }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`installed SessionStart hook timed out: ${stderr.slice(0, 2000)}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`installed SessionStart hook exited ${code}: ${stderr.slice(0, 2000)}`));
        return;
      }
      try {
        const envelope = JSON.parse(stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: unknown } };
        expect(envelope.hookSpecificOutput?.hookEventName).toBe("SessionStart");
        const context = envelope.hookSpecificOutput?.additionalContext;
        if (typeof context !== "string") throw new Error(`hook envelope carried no additionalContext: ${stdout.slice(0, 500)}`);
        resolveContext(context);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: input.sessionId,
      cwd: input.workdir,
      source: "startup"
    }));
  });
}

/** The bench's real bootstrap: `compileL2FrameForTask` with its own spawned session-start. */
async function benchCompile(input: {
  surface: string;
  workdir: string;
  home: string;
  env: NodeJS.ProcessEnv;
  sessionId: string;
  task: L2TaskSpec;
  contextDeliveryModel?: L2ContextDeliveryModel;
}): Promise<L2CompiledFrame> {
  return await compileL2FrameForTask({
    repoRoot: workspaceRoot,
    cliEntry,
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    resolvedArmTuning: { tuning: DEFAULT_TUNING },
    assignment: { cellId: input.sessionId, arm: "hub-incumbent" },
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: input.surface,
    homeDir: input.home,
    task: input.task,
    runSpec: {
      prompt: input.task.prompt,
      workdir: input.workdir,
      timeoutMs: 60_000,
      env: input.env as Record<string, string>,
      model: "gpt-6-astra",
      reasoningEffort: "high"
    },
    manifest: buildL2FrameSeedManifest([input.task]),
    seedDelivery: "shipping",
    capsuleRenderer: "shipping",
    contextDeliveryModel: input.contextDeliveryModel
  });
}

/**
 * The codex adapter's housekeeping pointer for this home (HUBREV-P4): the one line its
 * detect-only self-update verdict earns, computed like the preview computes it.
 */
function detectOnlyPointer(home: string, workdir: string): string | undefined {
  const previous = process.env.SERAI_HARNESS_AUTOUPDATE;
  process.env.SERAI_HARNESS_AUTOUPDATE = "0";
  try {
    return renderSessionStartHousekeepingPointer(harnessSessionStartUpdate(home, workdir, "codex", undefined).attention, {
      hermesOutboxAlarm: hermesPendingOutboxSummary(home) !== undefined
    });
  } finally {
    if (previous === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
    else process.env.SERAI_HARNESS_AUTOUPDATE = previous;
  }
}

function boundWorkdir(): string {
  const workdir = tempDir("serai-l2-parity-work-");
  mkdirSync(join(workdir, ".serai"), { recursive: true });
  writeFileSync(join(workdir, ".serai", "config.json"), `${JSON.stringify({ workspace: WORKSPACE, project: PROJECT, schemaVersion: 1 }, null, 2)}\n`);
  return workdir;
}

describe("bench-l2 shipping renderer is byte-identical to the installed SessionStart hook (HUBREV-P1)", () => {
  it("runs the diagnostic delivery model through the installed SessionStart and UserPromptSubmit hooks", async () => {
    const home = tempDir("serai-l2-parity-home-");
    const workdir = boundWorkdir();
    const compiled = await benchCompile({
      surface: "codex", workdir, home, env: demoEnv(home),
      sessionId: "l2-parity-userprompt", task: parityTask(),
      contextDeliveryModel: "session-start+user-prompt"
    });
    expect(compiled.diagnostics.delivery.model).toBe("session-start+user-prompt");
    expect(compiled.deliveredCapsule.promptPrefix.startsWith(compiled.sessionStartInjection!.handlerContext)).toBe(true);
    expect(compiled.deliveredCapsule.estimatedTokens).toBeGreaterThan(0);
  });

  it("delivers exactly the hook's additionalContext on a surface whose adapter appends no host maintenance", async () => {
    // openclaw rides the same `session-start --harness` handler; its adapter adds no
    // self-update nudge, so the envelope is the handler's render and nothing else.
    const home = tempDir("serai-l2-parity-home-");
    const workdir = boundWorkdir();
    const env = demoEnv(home);
    const task = parityTask();
    const sessionId = "l2-parity-openclaw:l2-shipping-parity:hub-incumbent:r0";

    const compiled = await benchCompile({ surface: "openclaw", workdir, home, env, sessionId, task });
    const delivered = compiled.deliveredCapsule.promptPrefix;
    const injected = await runInstalledSessionStartHook({
      command: "session-start --surface openclaw --harness",
      workdir, home, env, sessionId, task
    });

    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered).toBe(injected);
    expect(compiled.sessionStartInjection).toEqual({ handlerContext: injected, adapterAppend: "" });
    // Nothing the runner authors reaches the agent.
    expect(delivered).not.toContain("Runner-owned Serai bootstrap capsule");
    expect(delivered).not.toContain("Benchmark cell rule:");
  });

  it("delivers exactly the codex hook's additionalContext: the handler render, then the adapter's housekeeping pointer", async () => {
    // codex is the surface the bench runs. Its adapter appends the one-line housekeeping pointer
    // its harness self-update verdict earns (HUBREV-P4) after the handler render. The installed hook runs with auto-update off (the preview is
    // always detect-only), so neither run writes the shared home and both see the same state.
    const home = tempDir("serai-l2-parity-home-");
    const workdir = boundWorkdir();
    const env = demoEnv(home, { SERAI_HARNESS_AUTOUPDATE: "0" });
    const task = parityTask();
    const sessionId = "l2-parity-codex:l2-shipping-parity:hub-incumbent:r0";
    const command = CANONICAL_HOOKS.codex?.find((hook) => hook.event === "SessionStart")?.command;
    expect(command).toBeDefined();

    const compiled = await benchCompile({ surface: "codex", workdir, home, env, sessionId, task });
    const delivered = compiled.deliveredCapsule.promptPrefix;
    const injected = await runInstalledSessionStartHook({ command: command!, workdir, home, env, sessionId, task });

    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered).toBe(injected);
    // The appended part is computed, not accepted by prefix: any other model-facing block the
    // codex adapter starts appending fails here until the expectation names it.
    // This bare home is stale, so the pointer is the "stale" line; a current install gets none
    // (bench-l2-scratch-home.test.ts).
    const pointer = detectOnlyPointer(home, workdir);
    expect(pointer).toBe("Serai harness is stale (auto-update is off) — run `hub doctor`.");
    const handlerContext = compiled.sessionStartInjection?.handlerContext;
    expect(handlerContext?.length).toBeGreaterThan(0);
    expect(injected).toBe([handlerContext, pointer].join("\n\n"));
    expect(compiled.sessionStartInjection?.adapterAppend).toBe(pointer);
    expect(delivered).not.toContain("Runner-owned Serai bootstrap capsule");
  });
});
