import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { countTokens } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyConnectConfigs } from "../src/connect-config.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import { applyOnboardPlan, defaultRepoRoot, planOnboard, skillsRootForSurface, writeSkillLayout, type OnboardSurface } from "../src/onboard.js";
import { stampBaseline } from "../src/harness-reconcile.js";
import { HERMETIC_DOCTOR_SPAWN_ENV } from "./helpers/doctor-hermetic-env.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// HUBREV-P4 end to end, through the installed `session-start --harness` path, on a home carrying
// the live machine's housekeeping state (the 2026-09-22 SessionStart: 9,396 chars, ~60% of it a
// harness report listing a dozen hermes/codex skill forks, plus a stale Hermes outbox line).
// Pins the ceiling (<= 1,200 model-facing tokens), the bootstrap contract, the single pointer
// line, and that `hub doctor` carries every piece of what the session no longer does.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const repoRoot = defaultRepoRoot();
const SURFACES = ["claude-code", "codex", "hermes"] as const satisfies readonly OnboardSurface[];

/** The ceiling the brief sets for the SessionStart injection with zero housekeeping. */
const SESSION_START_TOKEN_CEILING = 1_200;
/** Claude Code spills an additionalContext over 10,000 characters to a file behind a 2,000-char preview. */
const CLAUDE_ADDITIONAL_CONTEXT_CHAR_CAP = 10_000;

let root: string;
let homeDir: string;
let projectRoot: string;

function runCli(args: string[], stdin: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, indexEntry]), {
      cwd: projectRoot,
      env: {
        ...parentEnv,
        // `hub doctor` below must describe this fixture home, not the host: an empty process
        // table and blank harness/session markers, whatever launched the runner.
        ...HERMETIC_DOCTOR_SPAWN_ENV,
        HOME: homeDir,
        USERPROFILE: homeDir,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SERAI_AUTH_MODE: "local",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_SYNC_DAEMON: "0",
        SERAI_HUB_INVOCATION: "hub",
        SERAI_HUB_HOOK_INVOCATION: "hub-hook",
        SERAI_HOOK_BUDGET_MS: "",
        SERAI_TASK_ID: "",
        SERAI_FLEET_MANIFEST: "",
        SERAI_LANE_ROLE: "",
        SERAI_INVOKING_SURFACE: "",
        SERAI_MCP_SURFACE: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`cli timed out: ${args.join(" ")}\n${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
    child.stdin.end(stdin);
  });
}

function skillFiles(surface: OnboardSurface): string[] {
  const rootDir = skillsRootForSurface(homeDir, surface)!;
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md")) files.push(path);
    }
  };
  walk(rootDir);
  return files.sort();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "serai-ss-diet-"));
  homeDir = join(root, "home");
  projectRoot = join(root, "project");
  mkdirSync(homeDir);
  mkdirSync(join(projectRoot, ".git"), { recursive: true });
  mkdirSync(join(projectRoot, ".serai"), { recursive: true });
  writeFileSync(join(projectRoot, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
  const priorInvocation = process.env.SERAI_HUB_INVOCATION;
  process.env.SERAI_HUB_INVOCATION = "hub";
  try {
    writeSkillLayout(homeDir, "flat");
    for (const surface of SURFACES) expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface })).errors).toEqual([]);
    applyConnectConfigs(homeDir, [...SURFACES], {}, { repoRoot });
    applyConnectMemoryBlocks(homeDir, projectRoot, [...SURFACES], repoRoot);
    stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: [...SURFACES], nowMs: Date.now() });
  } finally {
    if (priorInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = priorInvocation;
  }
  // The live shape: ten hermes-only edits (ten cross-surface forks), one claude-code local edit
  // (an adoption decision on the reporting surface), and a 79-record Hermes outbox, 63 days old.
  for (const path of skillFiles("hermes").slice(0, 10)) writeFileSync(path, `${readFileSync(path, "utf8")}\n<!-- hermes local edit -->\n`);
  const claudeFleet = join(skillsRootForSurface(homeDir, "claude-code")!, "serai-codex-fleet", "SKILL.md");
  writeFileSync(claudeFleet, `${readFileSync(claudeFleet, "utf8")}\n<!-- claude local edit -->\n`);
  const pending = join(homeDir, ".hermes", "pending", "skills");
  mkdirSync(pending, { recursive: true });
  const old = (Date.now() - 63 * 86_400_000) / 1000;
  for (let index = 0; index < 79; index += 1) {
    const path = join(pending, `${(0x10000000 + index).toString(16)}.json`);
    writeFileSync(path, "{}\n");
    utimesSync(path, old, old);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SessionStart hook diet (installed session-start --harness path)", () => {
  let context = "";

  it("keeps the bootstrap contract and injects one pointer instead of the housekeeping report", async () => {
    const result = await runCli(
      ["session-start", "--surface", "claude-code", "--harness"],
      JSON.stringify({ cwd: projectRoot, session_id: "session_p4_diet", source: "startup", hook_event_name: "SessionStart" })
    );
    expect(result.code, result.stderr).toBe(0);
    context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
    expect(context).toMatch(/^Serai scope: .+ bootstrap=complete/);
    // One pointer line for everything someone must act on: the adoption decision AND the Hermes
    // outbox alarm (review F5 — "nothing drains it" is act-now, so it keeps its pointer).
    expect(context).toContain("Serai harness: 1 item needs attention — run `hub doctor`. The Hermes pending outbox is backing up too.");
    expect(context).not.toContain("cross-surface skill fork");
    expect(context).not.toContain("Needs decision");
    expect(context).not.toContain("79 staged");
    expect(context.match(/Serai harness/g)).toHaveLength(1);
    // Exactly one housekeeping pointer line (the handler's own budgeted skills-state sentence may
    // also name doctor; it is not housekeeping and is pinned by its own suite).
    expect(context.split("\n").filter((line) => /^(?:Serai harness|Serai:).*`hub doctor`/.test(line))).toHaveLength(1);
  });

  it(`stays under the ${SESSION_START_TOKEN_CEILING}-token ceiling and Claude's additionalContext spill cap`, () => {
    expect(context).not.toBe("");
    expect(countTokens(context)).toBeLessThanOrEqual(SESSION_START_TOKEN_CEILING);
    expect(context.length).toBeLessThan(CLAUDE_ADDITIONAL_CONTEXT_CHAR_CAP);
  });

  it("hands doctor everything the session no longer carries", async () => {
    const result = await runCli(["doctor", "--surface", "claude-code", "--projectRoot", projectRoot, "--json"], "");
    const payload = JSON.parse(result.stdout) as {
      sessionStartHousekeeping?: { surfaces?: Record<string, { report: string; attention?: unknown }>; hermesPendingOutbox?: string };
      hookLatency?: { source: string; status: string; rows: unknown[] };
    };
    const claude = payload.sessionStartHousekeeping?.surfaces?.["claude-code"];
    expect(claude?.report).toContain("Needs decision: claude-code:skill:serai-codex-fleet/SKILL.md");
    expect(claude?.report).toContain("cross-surface skill fork (informational)");
    expect(claude?.attention).toEqual({ kind: "needs-you", count: 1 });
    expect(payload.sessionStartHousekeeping?.hermesPendingOutbox).toBe("hermes pending outbox: 79 staged, oldest 63d — nothing drains it; review the bridge");
    expect(payload.hookLatency).toMatchObject({ source: "claude-code-transcripts", status: "no-data", rows: [] });

    const human = await runCli(["doctor", "--surface", "claude-code", "--projectRoot", projectRoot], "");
    expect(human.stdout).toContain("Session-start housekeeping (kept out of the session context):");
    expect(human.stdout).toContain("hermes pending outbox: 79 staged");
    expect(human.stdout).toMatch(/Hook latency \(no-data; host wall time from Claude Code transcripts, last 7d/);
  });
});
