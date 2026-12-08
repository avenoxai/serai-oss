import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyDataset, createReceipt, MirrorSnapshotStore } from "@serai/core";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { syncScopeRegistryPath } from "../src/agent-config.js";
import { UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE, UNSUPERVISED_OUTBOX_REMEDY } from "../src/sync-daemon-ensure.js";

// Review F4 (SYNCDAEMON-0924-IDLE). The opted-out hook writes its note to stderr after the decision
// is on stdout. The harness parses stdout as the hook's JSON contract, so the note must never touch
// it. This spawns the real slim `hub-hook` bin, which is the only way to see both streams as a
// harness does.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

let root: string;
let home: string;
let repo: string;
let cacheDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-unsupervised-hook-"));
  home = join(root, "home");
  repo = join(root, "repo");
  cacheDir = join(root, "cache");
  mkdirSync(home, { recursive: true });
  // A throwaway repository bound to the demo scope, so the demo runtime can resolve the decision.
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".serai"), { recursive: true });
  writeFileSync(join(repo, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" })}\n`);
  // One write queued by an earlier hook, which no daemon is draining.
  new MirrorSnapshotStore(createEmptyDataset(), cacheDir).appendReceipt(createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "opted-out",
    toolName: "hub.queued",
    riskLevel: "read",
    status: "planned",
    input: {}
  }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runHook(syncDaemon: string | undefined): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, SERAI_SYNC_DAEMON: _inherited, ...parentEnv } = process.env;
  const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" }, cwd: repo });
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, [tsxCli, hookEntry, "hook-pretool", "--surface", "claude-code", "--harness"], {
      cwd: repo,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        // The finalize branch every mirror-served hook takes in production.
        SERAI_STORE_MODE: "mirror",
        SERAI_CACHE_DIR: cacheDir,
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...(syncDaemon !== undefined ? { SERAI_SYNC_DAEMON: syncDaemon } : {})
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("hub-hook timed out"));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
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
    child.stdin.end(payload);
  });
}

describe("hub-hook under SERAI_SYNC_DAEMON=0 with queued writes", () => {
  it("keeps the stdout decision JSON intact and puts the note on stderr only", async () => {
    const result = await runHook("0");

    expect(result.code).toBe(0);
    const decision = JSON.parse(result.stdout) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
    expect(decision.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(result.stdout).not.toMatch(/Serai sync:/);
    expect(result.stderr).toMatch(/^\[serai\] Serai sync: 1 queued write\(s\) in .* no sync daemon is running/m);
    expect(result.stderr).toContain(UNSUPERVISED_OUTBOX_REMEDY);
    // The opt-out still never registers the scope.
    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
  });

  it("emits the same decision and no note when the note was given moments ago", async () => {
    const first = await runHook("0");
    const second = await runHook("0");

    expect(JSON.parse(second.stdout)).toEqual(JSON.parse(first.stdout));
    expect(second.stderr).not.toMatch(/Serai sync:/);
    expect(existsSync(join(home, ".serai", UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE))).toBe(true);
  });
});
