import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect } from "vitest";
import { serializeLocalMcpStdioAllowlist } from "@serai/core";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";
import { cliNodeArgs } from "./cli-launch.js";

// Single opt-in point for every suite that imports these helpers: they all drive the CLI
// through real child processes, so they all need the spawn-suite ceiling rather than the
// package default. `vi.setConfig` is file-scoped and vitest isolates each test file's module
// graph, so this re-runs per importing suite and never touches the in-process unit suites.
useSpawnSuiteTimeouts();

export const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const workspaceRoot = resolve(cliRoot, "../..");
export const cliEntry = resolve(cliRoot, "src/index.ts");
export const tsxLoader = resolveTsxLoaderUrl();
export const runHubHome = mkdtempSync(join(tmpdir(), "serai-cli-run-hub-home-"));

afterAll(() => {
  rmSync(runHubHome, { recursive: true, force: true });
});

/** A bound repository with no local-store declaration for empty/credentialless store probes. */
export function createStoreProbeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
    schemaVersion: 1, workspace: "ws_demo", project: "proj_serai"
  }));
  return root;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Below the spawn-suite file ceiling so a hung child surfaces as a useful,
// output-bearing error here AND is SIGKILLed, rather than a bare Vitest timeout
// that leaves the orphan alive to poison later tests. The number itself lives in
// spawn-suite-timeouts.ts, next to the ceiling it has to stay under.
export const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
// Some CLI integration cases intentionally exercise several cross-process hub
// invocations. Keep each child below RUN_HUB_TIMEOUT_MS, but give the whole
// scenario enough room under root-suite load.
export const MULTI_COMMAND_TEST_TIMEOUT_MS = 120_000;
export const nodeServerStdioAllowlistEnv = {
  SERAI_LOCAL_MCP_STDIO_ALLOWLIST: serializeLocalMcpStdioAllowlist([
    { command: "node", args: ["server.js"] }
  ])
};

// A fleet lane exports its scope, surface, and lane markers into every child it spawns
// (`buildLaneEnv`). Vitest inherits them from the lane, and `runHub` inherits vitest's env —
// so without this neutralization the spawned CLI resolves the LANE's surface, and with it
// that surface's durable `~/.serai/agent.<surface>.json` identity, instead of the bare
// defaults these cases assert. That made the suite pass on a clean shell and fail inside a
// `codex exec` lane. Per-test `env` is spread after this and still overrides every key.
// Kept in sync with `buildLaneEnv` by the "neutralizes every fleet-lane env marker" case.
export const NEUTRALIZED_AMBIENT_LANE_ENV = {
  SERAI_WORKSPACE_ID: "",
  SERAI_PROJECT_ID: "",
  SERAI_ACTOR_ID: "",
  SERAI_SESSION_ID: "",
  SERAI_TASK_ID: "",
  SERAI_RUN_ID: "",
  SERAI_FANOUT_ID: "",
  SERAI_LANE_ROLE: "",
  SERAI_LANE_CLAIMS: "",
  SERAI_FLEET_MANIFEST: "",
  SERAI_SURFACE: "",
  // Trusted-runtime markers read by detectTrustedRuntimeSurface, alongside the legacy
  // CLAUDECODE / CLAUDE_CODE_ENTRYPOINT pair neutralized in runHub below.
  SERAI_INVOKING_SURFACE: "",
  SERAI_RUNTIME_MEDIUM: "",
  SERAI_SURFACE_SOURCE: ""
};

/**
 * Ambient sync-daemon toggles (`SERAI_SYNC_DAEMON`, `SERAI_SYNC_KEEPALIVE`, the
 * `SERAI_SYNC_*` budgets and cooldowns) change what a spawned CLI does: `SERAI_SYNC_DAEMON=0`
 * in the developer's shell made session-start skip its sync-scope registration, so a case
 * asserting that registration failed only on that machine. Every `SERAI_SYNC_*` key is dropped
 * from the inherited env; a test that needs one passes it through `env`, which still wins.
 */
export function withoutAmbientSyncToggles(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(parentEnv).filter(([key]) => !key.startsWith("SERAI_SYNC_")));
}

export async function runHub(args: string[], env?: Record<string, string>, stdin = "", cwd = workspaceRoot): Promise<RunResult> {
  // Strip FORCE_COLOR from the inherited env. We set NO_COLOR=1 below for deterministic,
  // color-free output; if the parent shell also has FORCE_COLOR set (agent harnesses and
  // some CI runners do), Node emits a "'NO_COLOR' is ignored due to 'FORCE_COLOR'" warning
  // to stderr, which spuriously fails the several `expect(result.stderr).toBe("")` assertions.
  const { FORCE_COLOR: _forceColor, ...inheritedEnv } = process.env;
  const parentEnv = withoutAmbientSyncToggles(inheritedEnv);
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd,
      // The CLI suite is demo-backed by design, so it opts into demo seeding
      // explicitly (dogfood-recon R3 made demo seeding opt-in). Per-test env
      // still overrides — e.g. to exercise the fail-closed empty-store path.
      env: {
        ...parentEnv,
        // Spawned CLIs must never read the developer's real ~/.serai/agent.json.
        // Tests that exercise a specific home remain authoritative via the final env spread.
        HOME: runHubHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        // Context-frame contract caching is a filesystem convenience for real
        // agent sessions. Tests opt out by default so repo-local runs do not
        // leave .serai/cache/context-frame-cache.json behind.
        SERAI_CONTEXT_CACHE_PATH: "off",
        // The local-vector kill switch is an operator relief valve (syncbloat-0923 set it to "0" on
        // a live machine); inheriting it silently flips every vector-health assertion to
        // "disabled". Tests that exercise the switch pass it explicitly via `env`.
        SERAI_RETRIEVAL_LOCAL_VECTOR: "",
        // Neutralize the user-controlled enforcement default so posture tests are
        // deterministic regardless of the developer's shell/settings env. A test that
        // exercises advisory posture passes SERAI_ENFORCEMENT explicitly via `env`.
        SERAI_ENFORCEMENT: "",
        // Authentication posture is opt-in per test. Never inherit a developer or
        // harness-level requirement into unrelated empty-store/local-command cases.
        SERAI_REQUIRE_HUB_TOKEN: "",
        SERAI_AUTH_MODE: "",
        SERAI_HUB_TOKEN_SECRET: "",
        SUPABASE_JWT_SECRET: "",
        // Neutralize harness surface markers: a suite run from inside a Claude Code
        // session would otherwise flip the bare-invocation surface default to
        // claude-code via detectInvokingSurface. Detection tests set these explicitly.
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        // The host-native session carrier is intentionally ambient in real Claude Code
        // shells. CLI integration cases opt into it explicitly; unrelated cases stay
        // sessionless so operator, fleet, and closeout assertions remain deterministic.
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        CODEX_SESSION_ID: "",
        // CLI integration tests must never depend on the host's ambient process table.
        // Individual census cases opt into explicit synthetic rows through this test hook.
        SERAI_DOCTOR_PROCESS_TABLE: "[]",
        // Drop the invoking fleet lane's own scope/surface markers (see above).
        ...NEUTRALIZED_AMBIENT_LANE_ENV,
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let exitCode: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      finish();
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() =>
        reject(
          new Error(
            `runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`
          )
        )
      );
    }, RUN_HUB_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      settle(() => reject(error));
    });
    child.on("exit", (code) => {
      exitCode = code;
      setImmediate(() => settle(() => resolveResult({ stdout, stderr, code: exitCode })));
    });
    child.on("close", (code) => {
      exitCode = code;
      settle(() => resolveResult({ stdout, stderr, code: exitCode }));
    });
    child.stdin.end(stdin);
  });
}

export function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

export function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
}

export async function approveGeneratedApproval(approvalId: string, env: Record<string, string>): Promise<void> {
  const decision = await runHub([
    "approval",
    "decide",
    "--json",
    "--approval",
    approvalId,
    "--decision",
    "approve",
    "--reason",
    "test approval",
    // The CLI agent both requested and decides → self-approval, allowed via owner override.
    "--ownerOverride"
  ], env);
  expect(decision.code).toBe(0);
}
