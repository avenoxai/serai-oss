import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isLocalSurfaceTokenCommand } from "../src/harness-hook.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;
// The harness bundle the reconciler reads lives in the checkout, not in the throwaway project.
const harnessRepoRoot = resolve(cliRoot, "../..");

// Assembled at runtime so no token-shaped literal ever sits in the tree.
const SURFACE_TOKEN = ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_");
/** The two credential dead ends the mirror-backend exemption exists to prevent. */
const CREDENTIAL_DEAD_END = /Hub token is required|durable agent token is present, but this process has no hub backend credentials/i;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runHub(args: string[], cwd: string, env: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        // Neutralize every ambient credential/backend selector: the seam under test is
        // "mirror backend + surface agent token and NOTHING else".
        SERAI_RUNTIME_MODE: "",
        SERAI_STORE_PATH: "",
        SERAI_HUB_TOKEN: "",
        SERAI_HUB_TOKEN_SECRET: "",
        SUPABASE_JWT_SECRET: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_AUTH_MODE: "",
        SERAI_CACHE_DIR: "",
        SERAI_CONTEXT_CACHE_PATH: "",
        SERAI_INVOKING_SURFACE: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code, stdout, stderr }));
  });
}

describe("isLocalSurfaceTokenCommand — local harness reconciliation", () => {
  it("treats `update` as a local surface-token verb", () => {
    // SessionStart tells the agent to run `hub update --surface ...`; before this it hit a
    // credential wall on the very next call after a clean bootstrap.
    expect(isLocalSurfaceTokenCommand("update")).toBe(true);
  });

  it.each([
    // Hub-durable writes and external reach must keep demanding a hub JWT.
    "approval",
    "delegate",
    "invoke-tool",
    "sync-skills",
    "mode:set",
    "memory",
    "checkpoint",
    // `doctor` has its own local-first path; the deep/probe variants talk to the hub.
    "doctor",
    "connect"
  ])("does NOT exempt the hub-reaching verb %s", (command) => {
    expect(isLocalSurfaceTokenCommand(command)).toBe(false);
  });
});

describe("hub update on the local-first mirror backend", () => {
  let root: string;
  let homeDir: string;
  let projectRoot: string;
  let env: Record<string, string>;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "serai-update-token-"));
    homeDir = join(root, "home");
    projectRoot = join(root, "repo");
    // Bindings are git-root-bounded, and the mirror store only engages for a bound project.
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(join(projectRoot, ".serai"), { recursive: true });
    writeFileSync(
      join(projectRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
      "utf8"
    );
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(
      join(homeDir, ".serai", "agent.codex.json"),
      `${JSON.stringify({
        token: SURFACE_TOKEN,
        agentId: "agent_codex",
        enrollmentId: "enroll_update_token",
        surface: "codex",
        hubUrl: "https://app.serai.run",
        createdAt: "2026-07-11T00:00:00.000Z"
      })}\n`,
      "utf8"
    );
    env = {
      HOME: homeDir,
      SERAI_STORE_MODE: "mirror",
      SERAI_REQUIRE_HUB_TOKEN: "1"
    };
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reconciles harness files with only the surface agent token (no second credential)", async () => {
    const result = await runHub(
      [
        "update", "--json", "--dryRun",
        "--surface", "codex",
        "--homeDir", homeDir,
        "--repoRoot", harnessRepoRoot,
        "--projectRoot", projectRoot
      ],
      projectRoot,
      env
    );

    expect(result.stdout).not.toMatch(CREDENTIAL_DEAD_END);
    const parsed = JSON.parse(result.stdout) as { mode?: string; error?: { message?: string } };
    expect(parsed.error).toBeUndefined();
    // A dry run reports a plan; the point is that it got past authentication at all.
    expect(parsed.mode).toBe("plan");
  }, 60_000);

  it("still demands a hub credential for a hub-mutating verb on the same backend", async () => {
    const result = await runHub(
      [
        "approval", "--json",
        "--tool", "github.push_branch",
        "--risk", "write",
        "--reason", "lane L2 negative control",
        "--homeDir", homeDir,
        "--workspace", "ws_demo",
        "--project", "proj_serai"
      ],
      projectRoot,
      env
    );

    expect(result.code).not.toBe(0);
    const parsed = JSON.parse(result.stdout) as { error?: { message?: string } };
    expect(parsed.error?.message ?? "").toMatch(CREDENTIAL_DEAD_END);
  }, 60_000);
});
