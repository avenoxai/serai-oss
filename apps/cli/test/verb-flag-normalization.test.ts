import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { commandVariantFor } from "../src/dispatch/helpers.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to normalise verbs and flags; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Regression for B14 (CLI arg-parsing): `hub <verb> --flag` with NO subcommand
// must not mis-join the leading flag as a subcommand. `commandVariantFor` (in
// src/index.ts) builds a `<verb>:<argv[1]>` variant for topic verbs; without a
// `!argv[1].startsWith("--")` guard, `hub schedules --json` resolved to the
// variant `schedules:--json`, which is not a real command and fell through to
// the `default` branch as `Unknown command "schedules:--json"`.
//
// We drive the REAL CLI (same spawn path the rest of the CLI suite uses) so the
// actual oclif argv → commandVariantFor → command-dispatch path is exercised
// end-to-end, not a unit shim around a private function.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[]): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: ""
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
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hub ${args.join(" ")} timed out after ${RUN_HUB_TIMEOUT_MS}ms`));
    }, RUN_HUB_TIMEOUT_MS);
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

const SCOPE = ["--workspace", "ws_demo", "--project", "proj_serai", "--limit", "50"];
const TOPIC_VARIANT_VERBS = [
  "task",
  "extensions",
  "recipes",
  "templates",
  "schedules",
  "acp",
  "seat-template",
  "mode",
  "coach",
  "skill-improvements",
  "vault",
  "tuning",
  "bench-l2",
  "docs",
  "mcp"
];

const DURATION_FLAG_ALIASES = [
  ["archiveAfterDays", "archive-after-days"],
  ["briefTimeoutMs", "brief-timeout-ms"],
  ["checkinTimeoutMinutes", "checkin-timeout-minutes"],
  ["expiresInSeconds", "expires-in-seconds"],
  ["intervalMinutes", "interval-minutes"],
  ["leaseSeconds", "lease-seconds"],
  ["olderThanHours", "older-than-hours"],
  ["pollSeconds", "poll-seconds"],
  ["silenceTimeoutMinutes", "silence-timeout-minutes"],
  ["sinceHours", "since-hours"],
  ["snoozeMinutes", "snooze-minutes"],
  ["staggerMs", "stagger-ms"],
  ["staleAfterDays", "stale-after-days"],
  ["ttlHours", "ttl-hours"],
  ["ttlMinutes", "ttl-minutes"],
  ["windowDays", "window-days"],
  ["zombieMinutes", "zombie-minutes"]
] as const;

describe("verb + flag normalization (no subcommand) — B14", () => {
  it.each(TOPIC_VARIANT_VERBS)("keeps leading flags out of `%s` command variants", (verb) => {
    expect(commandVariantFor(verb, [verb, "--json"])).toBe(verb);
    expect(commandVariantFor(verb, [verb, "--surface", "codex"])).toBe(verb);
  });

  it.each(TOPIC_VARIANT_VERBS)("still routes `%s <subcommand>` as a topic variant", (verb) => {
    expect(commandVariantFor(verb, [verb, "list"])).toBe(`${verb}:list`);
  });

  it("`hub schedules --json` does not misparse the leading flag as a subcommand", async () => {
    const result = await runHub(["schedules", "--json", ...SCOPE]);

    // Fails-before: stdout was `{"error":"Unknown command \"schedules:--json\"",...}`.
    // The flag must never be folded into the command variant.
    expect(result.stdout).not.toMatch(/Unknown command "schedules:/);
    expect(result.stdout).not.toContain("schedules:--");

    // Passes-after: bare `schedules` lists schedules and tasks as valid JSON.
    const parsed = JSON.parse(result.stdout) as { schedules?: unknown; tasks?: unknown; error?: string };
    expect(parsed.error).toBeUndefined();
    expect(Array.isArray(parsed.schedules)).toBe(true);
    expect(Array.isArray(parsed.tasks)).toBe(true);
    expect(result.code).toBe(0);
  });

  it("the subcommand form `hub schedules list --json` still routes to schedules:list", async () => {
    // Guard against the fix over-correcting: a real subcommand must still be
    // joined into the `<verb>:<sub>` variant.
    const result = await runHub(["schedules", "list", "--json", ...SCOPE]);

    expect(result.stdout).not.toMatch(/Unknown command/);
    const parsed = JSON.parse(result.stdout) as { schedules?: unknown; error?: string };
    expect(parsed.error).toBeUndefined();
    expect(Array.isArray(parsed.schedules)).toBe(true);
    expect(result.code).toBe(0);
  });
});

describe("duration flag kebab-case aliases", () => {
  it("advertises duration aliases in the machine-readable command catalog", async () => {
    const result = await runHub(["commands", "--json"]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      flags?: Array<{ name: string; aliases?: string[] }>;
    };
    const flagsByName = new Map((parsed.flags ?? []).map((flag) => [flag.name, flag]));
    for (const [flagName, alias] of DURATION_FLAG_ALIASES) {
      expect(flagsByName.get(flagName)?.aliases, flagName).toContain(alias);
    }
  });

  it("parses kebab-case and camelCase duration flags to the same value", async () => {
    async function contextStatsSinceHours(flag: "--since-hours" | "--sinceHours") {
      const result = await runHub([
        "context-stats",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "codex",
        flag, "12"
      ]);

      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as { window?: { sinceHours?: number }; error?: unknown };
      expect(parsed.error).toBeUndefined();
      return parsed.window?.sinceHours;
    }

    await expect(contextStatsSinceHours("--since-hours")).resolves.toBe(12);
    await expect(contextStatsSinceHours("--sinceHours")).resolves.toBe(12);
  });
});
