import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

/**
 * H4-6: the slim hook bin ended in a bare `void main()`. `runHookFire` answers a failure before
 * the decision by the internal-error contract, but a failure that escapes it (the decision itself
 * could not be written) rejected `main` with nothing to catch it: exit 1 and a raw stack trace,
 * which a host reads as a non-blocking hook error and then runs the tool.
 *
 * hub-hook.ts is an executable entrypoint, so the contract is verified by spawning it. The throw
 * is injected by the operating system, not by a seam in the bin: the test closes its end of the
 * hook's stdout before the hook answers, so the write of the decision fails with EPIPE. The store
 * path does not exist, so the failure is reached before any store opens.
 */

useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const STACK_FRAME = /^\s+at .+[:(]\d+/m;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function makeBoundRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-hub-hook-escaped-")));
  roots.push(root);
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(
    join(root, ".serai", "config.json"),
    JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 }),
    "utf8"
  );
  return root;
}

interface HookRun { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Fire one hook against a store that cannot open, optionally with nobody reading its stdout. */
function fireWithMissingStore(
  command: string,
  surface: string,
  payload: Record<string, unknown>,
  options: { closeStdout: boolean }
): Promise<HookRun> {
  const root = makeBoundRepo();
  const missing = join(root, "moved", "store.sqlite");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
    SERAI_CONTEXT_CACHE_PATH: "off",
    SERAI_RUNTIME_MODE: "",
    SERAI_STORE_MODE: "sqlite",
    SERAI_STORE_PATH: missing,
    SERAI_SQLITE_CREATE_IF_MISSING: "",
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: ""
  };
  delete env.FORCE_COLOR;
  delete env.SERAI_BYPASS;
  delete env.SERAI_HOOK_PROFILE;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [tsxCli, hookEntry, command, "--surface", surface, "--harness"], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    if (options.closeStdout) {
      // The reader goes away before the hook has started: its first write to stdout fails.
      child.stdout.destroy();
    } else {
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    }
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
    child.on("error", (error) => { clearTimeout(timer); rejectRun(error); });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      expect(existsSync(missing), "the hook created the missing store").toBe(false);
      resolveRun({ status, signal, stdout, stderr });
    });
    child.stdin.on("error", () => { /* the hook may exit before reading everything */ });
    child.stdin.end(JSON.stringify({ session_id: "sess_hub_hook_escaped", cwd: root, ...payload }));
  });
}

const PRETOOL = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };

// A pipe whose reader is gone answers EPIPE on POSIX. Windows reports a closed pipe differently
// and is not exercised here.
describe.skipIf(process.platform === "win32")("hub-hook when its decision cannot be written", () => {
  function expectOneRedactedReasonLine(stderr: string): void {
    expect(stderr).not.toMatch(STACK_FRAME);
    expect(stderr).not.toMatch(/UnhandledPromiseRejection|node:internal|Node\.js v\d/);
    const lines = stderr.split("\n").filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Serai harness internal error; retry or route this action through the hub\. /);
    expect(lines[0]).toMatch(/EPIPE/);
  }

  // Codex has no binding ask, so its internal-error answer blocks with exit 2. That exit code is
  // the part of the decision that still reaches the host when stdout is gone.
  it("Codex PreToolUse keeps the blocking exit code and reports one reason line", async () => {
    const run = await fireWithMissingStore("hook-pretool", "codex", PRETOOL, { closeStdout: true });
    expect(run.signal).toBeNull();
    expect(run.status, run.stderr.slice(0, 600)).toBe(2);
    expectOneRedactedReasonLine(run.stderr);
  }, 120_000);

  // The other events keep the exit code the internal-error contract gives them with stdout intact:
  // the handler does not invent a stricter or a looser one.
  it.each([
    ["Codex PermissionRequest", "hook-permission-request", "codex",
      { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }],
    ["Claude Code PreToolUse", "hook-pretool", "claude-code", PRETOOL]
  ])("%s exits with the code its internal-error answer carries and no stack trace", async (_label, command, surface, payload) => {
    const delivered = await fireWithMissingStore(command, surface, payload, { closeStdout: false });
    expect(delivered.stdout).toMatch(/Serai harness internal error/);
    expect(delivered.stderr).not.toMatch(STACK_FRAME);

    const run = await fireWithMissingStore(command, surface, payload, { closeStdout: true });
    expect(run.signal).toBeNull();
    expect(run.status, run.stderr.slice(0, 600)).toBe(delivered.status);
    expectOneRedactedReasonLine(run.stderr);
  }, 120_000);

  // The control: with a reader, the same fire is answered once on stdout by the existing guard and
  // the escaped-failure handler adds nothing.
  it("answers once on stdout and adds no second answer when the decision is delivered", async () => {
    const run = await fireWithMissingStore("hook-pretool", "codex", PRETOOL, { closeStdout: false });
    expect(run.status, run.stderr.slice(0, 600)).toBe(2);
    const output = JSON.parse(run.stdout) as { decision: string; reason: string };
    expect(output.decision).toBe("block");
    expect(output.reason).toMatch(/Serai harness internal error.*SQLite store file does not exist/);
    expect(run.stderr).not.toMatch(STACK_FRAME);
    expect(run.stderr).not.toMatch(/EPIPE/);
  }, 120_000);
});
