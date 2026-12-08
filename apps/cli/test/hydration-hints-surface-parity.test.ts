import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case across every hydration surface; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// G165: `hydrationHints` is the frame's own statement about what the agent did NOT get — the one
// field that tells a boot it is looking at a windowed view. It was asserted only inside
// single-surface core frame tests plus one substring check in cli.test.ts, and apps/mcp-server
// had zero coverage of it. Nothing pinned that a CLI boot and an MCP boot hand the agent the
// SAME hints for the same scope, so a renderer change on one transport could silently drift the
// other — and a delegate reading a short hint list would under-hydrate without knowing it.
//
// Equality is order-sensitive on purpose: hint ORDER is the priority signal an agent reads
// top-down, so a reordering is drift even when the set matches.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const mcpEntry = resolve(workspaceRoot, "apps/mcp-server/src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

const RUN_TIMEOUT_MS = 60_000;
const CASE_TIMEOUT_MS = 180_000;

// One fixed frame input drives every surface. `noExternalMemory` is load-bearing: the mem0 leg
// is a live network call whose degrade reason would otherwise vary between independently
// spawned processes and make this parity check flaky rather than meaningful.
const FRAME_INPUT = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "fix src package interface migration"
} as const;

const temporaryDirs: string[] = [];

function temporaryDir(label: string): string {
  const path = mkdtempSync(join(tmpdir(), `serai-hydration-parity-${label}-`));
  temporaryDirs.push(path);
  return path;
}

/**
 * One repository root bound to the demo scope, shared by every surface. MCP resolves scope from
 * its trusted launch root rather than from flags, so without a matching binding the MCP leg
 * fails on a repo-binding mismatch and the comparison never happens.
 */
function fixtureRepoRoot(): string {
  const root = temporaryDir("repo");
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ workspace: FRAME_INPUT.workspaceId, project: FRAME_INPUT.projectId, schemaVersion: 1 })}\n`
  );
  return root;
}

const repoRoot = fixtureRepoRoot();

afterAll(() => {
  for (const path of temporaryDirs) rmSync(path, { recursive: true, force: true });
});

function surfaceEnv(home: string): Record<string, string> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env as Record<string, string>;
  return {
    ...parentEnv,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    SERAI_RUNTIME_MODE: "demo",
    SERAI_ENV_FILE: "/dev/null",
    SERAI_REPO_ROOT: repoRoot,
    SERAI_CONTEXT_CACHE_PATH: "off",
    SERAI_ENFORCEMENT: "",
    SERAI_REQUIRE_HUB_TOKEN: "",
    SERAI_AUTH_MODE: "",
    SERAI_HUB_TOKEN: "",
    SERAI_HUB_TOKEN_SECRET: "",
    SERAI_AGENT_TOKEN: "",
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: "",
    SUPABASE_JWT_SECRET: "",
    // Fleet-lane and host-surface markers leak in from whatever spawned vitest; neutralize them
    // so every surface here resolves the SAME scope and surface from its explicit input.
    SERAI_WORKSPACE_ID: "",
    SERAI_PROJECT_ID: "",
    SERAI_ACTOR_ID: "",
    SERAI_SESSION_ID: "",
    SERAI_SURFACE: "",
    SERAI_INVOKING_SURFACE: "",
    SERAI_RUNTIME_MEDIUM: "",
    SERAI_SURFACE_SOURCE: "",
    CLAUDECODE: "",
    CLAUDE_CODE_ENTRYPOINT: ""
  };
}

function runCli(args: string[], label: string, stdin = ""): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd: repoRoot,
      env: surfaceEnv(temporaryDir(label))
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI surface timed out: ${args.join(" ")}`));
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolveResult({ stdout, stderr, code }); });
    child.stdin.end(stdin);
  });
}

const SCOPE_FLAGS = [
  "--workspace", FRAME_INPUT.workspaceId,
  "--project", FRAME_INPUT.projectId,
  "--surface", FRAME_INPUT.surface,
  "--actor", FRAME_INPUT.actorId,
  "--projectRoot", repoRoot
];

function parseJsonPayload(text: string, label: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${label} did not emit JSON:\n${text.slice(0, 2_000)}`);
  }
}

async function cliSessionStartHints(): Promise<string[] | undefined> {
  const result = await runCli(
    ["session-start", ...SCOPE_FLAGS, "--task", FRAME_INPUT.task, "--noExternalMemory", "--json"],
    "cli"
  );
  expect(result.code, `session-start failed:\n${result.stdout}\n${result.stderr}`).toBe(0);
  const frame = parseJsonPayload(result.stdout, "session-start").frame as { hydrationHints?: string[] } | undefined;
  return frame?.hydrationHints;
}

async function cliContextFrameHints(): Promise<string[] | undefined> {
  // session-start defaults the frame purpose to "boot"; the standalone verb must be told, or the
  // two CLI deliveries would be compared under different presets and equality would be luck.
  const result = await runCli(
    ["context-frame", "--purpose", "boot", ...SCOPE_FLAGS, "--task", FRAME_INPUT.task, "--noExternalMemory", "--json"],
    "frame"
  );
  expect(result.code, `context-frame failed:\n${result.stdout}\n${result.stderr}`).toBe(0);
  const frame = parseJsonPayload(result.stdout, "context-frame") as { hydrationHints?: string[] };
  return frame.hydrationHints;
}

async function mcpSessionStartHints(): Promise<string[] | undefined> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", tsxLoader, mcpEntry],
    cwd: repoRoot,
    env: surfaceEnv(temporaryDir("mcp")),
    stderr: "ignore"
  });
  const client = new Client({ name: "hydration-hints-parity", version: "0.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const response = await client.callTool({
      name: "hub_session_start",
      arguments: { ...FRAME_INPUT, noExternalMemory: true }
    });
    const content = response.content as Array<{ type: string; text?: string }> | undefined;
    const text = content?.find((entry) => entry.type === "text")?.text ?? "";
    const frame = parseJsonPayload(text, "hub_session_start").frame as { hydrationHints?: string[] } | undefined;
    return frame?.hydrationHints;
  } finally {
    await client.close().catch(() => undefined);
  }
}

describe("hydrationHints cross-surface parity", () => {
  it("delivers the identical hint list, in order, from CLI session-start, CLI context-frame, and MCP hub_session_start", async () => {
    const cli = await cliSessionStartHints();
    const frame = await cliContextFrameHints();
    const mcp = await mcpSessionStartHints();

    // A frame that emitted no hints at all would make every equality below vacuously true.
    expect(Array.isArray(cli), "CLI session-start emitted no hydrationHints array").toBe(true);
    expect(cli!.length, "CLI session-start emitted an empty hint list — parity would be vacuous").toBeGreaterThan(0);

    expect(frame).toEqual(cli);
    expect(mcp).toEqual(cli);
  }, CASE_TIMEOUT_MS);

  it("keeps the harness SessionStart injection out of the hint contract entirely", async () => {
    // The --harness hook renders prose for the host's additionalContext, not a context frame, so
    // it carries NO hydrationHints. Pinning that keeps a future hint-bearing hook from quietly
    // becoming a fourth, unchecked delivery of the same contract.
    const result = await runCli(
      ["hook-start", ...SCOPE_FLAGS, "--harness"],
      "hook",
      JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess_hydration_parity" })
    );
    expect(result.code, `hook-start --harness failed:\n${result.stdout}\n${result.stderr}`).toBe(0);
    const payload = parseJsonPayload(result.stdout, "hook-start --harness") as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(typeof payload.hookSpecificOutput?.additionalContext).toBe("string");
    expect(JSON.stringify(payload)).not.toContain("hydrationHints");
  }, CASE_TIMEOUT_MS);
});
