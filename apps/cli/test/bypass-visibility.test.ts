import { realpathSync } from "node:fs";
import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleIdentityCommand } from "../src/handlers/identity.js";

import { HERMETIC_DOCTOR_SPAWN_ENV } from "./helpers/doctor-hermetic-env.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to observe bypass-marker visibility; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// F5 (security-audit-consolidated-2026-07-06 §F5): a `.serai-bypass` marker or SERAI_BYPASS=1 silences
// every Serai hook in a tree BEFORE any hub contact — no policy, no approvals, no receipts. It was
// surfaced in exactly one place (mode:show). These tests pin that doctor / status / session-start now
// ALSO surface it: the JSON `bypass` field and (spawned) the visually-unmissable human banner.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// ---- in-process: status handler emits the bypass field ---------------------------------------

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function statusInput(flags: Record<string, unknown>) {
  return {
    command: "status",
    flags: { surface: "codex", ...flags },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    invokeGovernedCliTool: async () => ({}),
    resolveInvitedBy: () => "user_avenox"
  };
}

type BypassField = { active?: boolean; source?: string; markerPath?: string };

describe("bypass visibility — status handler (in-process)", () => {
  let home: string;
  let prevHome: string | undefined;
  let prevBypass: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-bypass-status-"));
    prevHome = process.env.HOME;
    prevBypass = process.env.SERAI_BYPASS;
    // POSIX homedir() reads $HOME per call, so pinning HOME=home makes `home` the trust boundary for
    // the in-process bypass walk (mirrors the mode:show test).
    process.env.HOME = home;
    delete process.env.SERAI_BYPASS;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevBypass === undefined) delete process.env.SERAI_BYPASS;
    else process.env.SERAI_BYPASS = prevBypass;
    rmSync(home, { recursive: true, force: true });
  });

  it("surfaces a .serai-bypass marker as an active marker-sourced bypass", async () => {
    writeFileSync(join(home, ".serai-bypass"), "");
    grantCodebaseBypass(home, home);
    const result = (await handleIdentityCommand(statusInput({ projectRoot: home }))) as { bypass: BypassField };
    expect(result.bypass.active).toBe(true);
    expect(result.bypass.source).toBe("marker");
    expect(result.bypass.markerPath).toBe(join(realpathSync(home), ".serai-bypass"));
  });

  it("surfaces SERAI_BYPASS=1 as an active env-sourced bypass (no marker path)", async () => {
    process.env.SERAI_BYPASS = "1";
    const result = (await handleIdentityCommand(statusInput({ projectRoot: home }))) as { bypass: BypassField };
    expect(result.bypass.active).toBe(true);
    expect(result.bypass.source).toBe("env");
    expect(result.bypass.markerPath).toBeUndefined();
  });

  it("reports an inactive bypass for a governed tree", async () => {
    const result = (await handleIdentityCommand(statusInput({ projectRoot: home }))) as { bypass: BypassField };
    expect(result.bypass.active).toBe(false);
    expect(result.bypass.source).toBeUndefined();
  });
});

// ---- spawned: doctor + session-start end-to-end ----------------------------------------------

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
const CASE_TIMEOUT_MS = 75_000;
const homes: string[] = [];
afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** A fresh temp dir used as BOTH $HOME (the bypass trust boundary) and --projectRoot. */
function freshHome(withMarker: boolean): string {
  const home = mkdtempSync(join(tmpdir(), "serai-bypass-cli-"));
  homes.push(home);
  if (withMarker) writeFileSync(join(home, ".serai-bypass"), "");
    grantCodebaseBypass(home, home);
  return home;
}

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs([...args, "--projectRoot", home], [tsxCli, indexEntry]), {
      cwd: cliRoot,
      env: {
        ...parentEnv,
        // The spawned `hub doctor` must not read the host process table or inherit the
        // launching harness's surface and session markers.
        ...HERMETIC_DOCTOR_SPAWN_ENV,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_AUTH_MODE: "local",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        // Disables resolveSeraiCacheDir → no sync-daemon spawn side effect from session-start.
        SERAI_CONTEXT_CACHE_PATH: "off",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        SERAI_BYPASS: "",
        ...extraEnv
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`cli timed out: ${args.join(" ")}`));
    }, RUN_TIMEOUT_MS);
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
    child.stdin.end("");
  });
}

function parseBypass(stdout: string): BypassField {
  const payload = JSON.parse(stdout.trim()) as { bypass?: BypassField };
  expect(payload.bypass, `expected a bypass field in: ${stdout.slice(0, 200)}`).toBeDefined();
  return payload.bypass!;
}

describe("bypass visibility — doctor (spawned CLI)", () => {
  it("reports an active marker-sourced bypass in --json output", async () => {
    const home = freshHome(true);
    const result = await runCli(["doctor", "--workspace", "ws_demo", "--surface", "codex", "--json"], home);
    expect(result.code).toBe(0);
    const bypass = parseBypass(result.stdout);
    expect(bypass.active).toBe(true);
    expect(bypass.source).toBe("marker");
    expect(bypass.markerPath).toBe(join(realpathSync(home), ".serai-bypass"));
  }, CASE_TIMEOUT_MS);

  it("reports an active env-sourced bypass from SERAI_BYPASS=1", async () => {
    const home = freshHome(false);
    const result = await runCli(["doctor", "--workspace", "ws_demo", "--surface", "codex", "--json"], home, {
      SERAI_BYPASS: "1"
    });
    expect(result.code).toBe(0);
    const bypass = parseBypass(result.stdout);
    expect(bypass.active).toBe(true);
    expect(bypass.source).toBe("env");
  }, CASE_TIMEOUT_MS);

  it("reports an inactive bypass for a governed tree", async () => {
    const home = freshHome(false);
    const result = await runCli(["doctor", "--workspace", "ws_demo", "--surface", "codex", "--json"], home);
    expect(result.code).toBe(0);
    expect(parseBypass(result.stdout).active).toBe(false);
  }, CASE_TIMEOUT_MS);

  it("renders a visually-unmissable human banner naming the marker (no --json)", async () => {
    const home = freshHome(true);
    const result = await runCli(["doctor", "--workspace", "ws_demo", "--surface", "codex"], home);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("GOVERNANCE BYPASSED");
    expect(result.stdout).toContain(join(realpathSync(home), ".serai-bypass"));
    expect(result.stdout).toContain("no policy, no approvals");
  }, CASE_TIMEOUT_MS);
});

describe("bypass visibility — session-start (spawned CLI)", () => {
  it("reports an active marker-sourced bypass in --json output", async () => {
    const home = freshHome(true);
    const result = await runCli(["session-start", "--workspace", "ws_demo", "--surface", "codex", "--json"], home);
    expect(result.code).toBe(0);
    const bypass = parseBypass(result.stdout);
    expect(bypass.active).toBe(true);
    expect(bypass.source).toBe("marker");
    expect(bypass.markerPath).toBe(join(realpathSync(home), ".serai-bypass"));
  }, CASE_TIMEOUT_MS);

  it("reports an inactive bypass for a governed tree", async () => {
    const home = freshHome(false);
    const result = await runCli(["session-start", "--workspace", "ws_demo", "--surface", "codex", "--json"], home);
    expect(result.code).toBe(0);
    expect(parseBypass(result.stdout).active).toBe(false);
  }, CASE_TIMEOUT_MS);
});
