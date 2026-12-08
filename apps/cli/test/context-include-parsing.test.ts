import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCsv, parseContextFrameIncludes, parseContextFrameResourceIncludes } from "../src/cli-validators.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to parse real --include arguments; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Backlog SP-9 (SG13): `--include` used to be a single-value oclif flag, so a second occurrence
// died with "Flag --include can only be specified once" while the comma-joined form that DID
// work was undocumented. Both forms are now legal, equivalent, and mixable — and the flag is
// non-greedy, so it cannot swallow a following bare token as an extra section.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
const CASE_TIMEOUT_MS = 75_000;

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
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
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

const SCOPE = ["--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex", "--json"];

async function includedSections(includeArgs: string[]): Promise<string[]> {
  const result = await runHub(["context-frame", ...SCOPE, ...includeArgs]);
  expect(result.stderr).not.toMatch(/can only be specified once/);
  expect(result.code).toBe(0);
  const frame = JSON.parse(result.stdout) as { included?: Record<string, unknown> };
  return Object.keys(frame.included ?? {}).sort();
}

describe("parseCsv", () => {
  it.each([
    ["a single value", "goals", ["goals"]],
    ["a comma-joined value", "goals,skills", ["goals", "skills"]],
    ["a comma-joined value with padding", " goals , skills ", ["goals", "skills"]],
    ["repeated occurrences", ["goals", "skills"], ["goals", "skills"]],
    ["mixed repeated and comma-joined occurrences", ["goals,skills", "memories"], ["goals", "skills", "memories"]],
    ["occurrences with empty segments", ["goals,,", " ", "skills"], ["goals", "skills"]]
  ])("parses %s", (_label, input, expected) => {
    expect(parseCsv(input)).toEqual(expected);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["false", false],
    ["an empty string", ""],
    ["an empty array", []],
    ["an array of blanks", ["", "   ", ","]]
  ])("returns undefined for %s", (_label, input) => {
    expect(parseCsv(input)).toBeUndefined();
  });

  it("preserves duplicate entries rather than silently de-duplicating the caller's ask", () => {
    expect(parseCsv(["goals", "goals,skills"])).toEqual(["goals", "goals", "skills"]);
  });
});

describe("parseContextFrameIncludes", () => {
  it.each([
    ["a single section", "goals", ["goals"]],
    ["a comma-joined list", "goals,skills", ["goals", "skills"]],
    ["repeated occurrences", ["goals", "skills"], ["goals", "skills"]],
    ["mixed forms", ["goals,skills", "memories"], ["goals", "skills", "memories"]]
  ])("accepts %s", (_label, input, expected) => {
    expect(parseContextFrameIncludes(input)).toEqual(expected);
  });

  it("returns undefined when the flag was never supplied", () => {
    expect(parseContextFrameIncludes(undefined)).toBeUndefined();
  });

  it.each([
    ["a single bad section", "bogus"],
    ["a bad section inside a comma-joined list", "goals,bogus"],
    ["a bad section in a second occurrence", ["goals", "bogus"]]
  ])("rejects %s by name", (_label, input) => {
    expect(() => parseContextFrameIncludes(input)).toThrow(/Unknown context include "bogus"\. Expected one of: /);
  });

  it("rejects a section name that only differs by case", () => {
    expect(() => parseContextFrameIncludes("Goals")).toThrow(/Unknown context include "Goals"/);
  });
});

describe("parseContextFrameResourceIncludes", () => {
  it("accepts the same repeated and comma-joined forms for cached-snapshot hydration", () => {
    expect(parseContextFrameResourceIncludes(["goals,skills", "memories"])).toEqual(["goals", "skills", "memories"]);
    expect(parseContextFrameResourceIncludes("goals,skills")).toEqual(["goals", "skills"]);
  });
});

describe("hub context-frame --include (end-to-end argv)", () => {
  it("accepts a repeated --include without the single-occurrence rejection", async () => {
    expect(await includedSections(["--include", "goals", "--include", "skills"])).toEqual(["goals", "skills"]);
  }, CASE_TIMEOUT_MS);

  it("accepts the comma-joined form", async () => {
    expect(await includedSections(["--include", "goals,skills"])).toEqual(["goals", "skills"]);
  }, CASE_TIMEOUT_MS);

  it("treats the repeated and comma-joined forms as equivalent", async () => {
    const repeated = await includedSections(["--include", "goals", "--include", "skills"]);
    const joined = await includedSections(["--include", "goals,skills"]);
    expect(repeated).toEqual(joined);
  }, CASE_TIMEOUT_MS);

  it("mixes both forms in one invocation", async () => {
    expect(await includedSections(["--include", "goals,skills", "--include", "memories"]))
      .toEqual(["goals", "memories", "skills"]);
  }, CASE_TIMEOUT_MS);

  it("does not swallow a following bare token as another section", async () => {
    // multipleNonGreedy: one value per occurrence. A greedy multiple flag would have read
    // `notaninclude` as a second section and failed validation on it.
    expect(await includedSections(["--include", "goals", "notaninclude"])).toEqual(["goals"]);
  }, CASE_TIMEOUT_MS);

  it("names an unknown section instead of failing on the flag shape", async () => {
    const result = await runHub(["context-frame", ...SCOPE, "--include", "goals", "--include", "bogus"]);

    expect(result.code).not.toBe(0);
    const payload = JSON.parse(result.stdout) as {
      error?: { code?: string; message?: string; retryable?: boolean };
      failure?: { code?: string; category?: string; retryable?: boolean };
    };
    // An unknown section is a caller enum refusal: it keeps the typed UNSUPPORTED_ENUM_VALUE
    // code through the final envelope and is never offered as a retry.
    expect(payload.error).toMatchObject({ code: "UNSUPPORTED_ENUM_VALUE", retryable: false });
    expect(payload.failure).toMatchObject({ code: "UNSUPPORTED_ENUM_VALUE", category: "validation", retryable: false });
    expect(payload.error?.message).toMatch(/^Unknown context include "bogus"\. Expected one of: /);
    expect(result.stderr).not.toMatch(/can only be specified once/);
  }, CASE_TIMEOUT_MS);
});
