import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { writeInstalled, type InstalledHarness } from "../src/harness-state.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");

// Credential-free spawns must never read the operator's real `~/.serai` enrollments:
// a divergent legacy `agent.json` on the host would otherwise print a stderr warning
// and couple the empty-stderr assertion below to machine state. This throwaway HOME is
// deliberately NOT the same directory as the per-test `--homeDir` fixture, so the flag
// still has to be honored for the install record to be found.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-update-snooze-ambient-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runHub(args: string[]): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", "tsx", cliEntry]), {
      cwd: cliRoot,
      env: {
        ...parentEnv,
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        // This case never sets a surface, so the child must not inherit one: a codex lane
        // exports SERAI_INVOKING_SURFACE and a Claude Code shell exports CLAUDECODE, and
        // either would scope the bare `update` invocation to the ambient harness.
        SERAI_INVOKING_SURFACE: "",
        SERAI_MCP_SURFACE: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ stdout, stderr, code }));
    child.stdin.end("");
  });
}

describe("hub update --snooze", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function tempHomeWithInstallRecord(): string {
    const home = mkdtempSync(join(tmpdir(), "serai-update-snooze-home-"));
    roots.push(home);
    const installed: InstalledHarness = {
      schemaVersion: 1,
      release: "test",
      bundleVersion: "bundle-test",
      installedAt: "2026-06-20T00:00:00.000Z",
      perSurface: {}
    };
    writeInstalled(home, installed);
    return home;
  }

  it("rejects malformed snooze durations instead of silently defaulting to 24h", async () => {
    const home = tempHomeWithInstallRecord();

    const result = await runHub(["update", "--snooze", "tomorrow-ish", "--homeDir", home, "--json"]);

    expect(result.code).not.toBe(0);
    const payload = JSON.parse(result.stdout) as { error?: { message?: string } };
    expect(payload.error?.message).toMatch(/--snooze must be a duration like 24h, 90m, or 3600s/);
    expect(result.stderr).toBe("");
  });
});
