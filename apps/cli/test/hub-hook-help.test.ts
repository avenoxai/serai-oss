import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { BOOLEAN_HOOK_FLAGS } from "../src/hook-flag-schema.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

/**
 * A106: the slim hook parser had no `--help` in BOOLEAN_HOOK_FLAGS, so `hub-hook <command> --help`
 * died on "hub-hook: missing value for --help" (exit 2) and the bin had no reachable help at all.
 *
 * hub-hook.ts is an executable entrypoint (`void main()` at module top level), so it cannot be
 * imported into a vitest worker — the contract is verified by spawning it, plus source-parsing the
 * flag set, the same shape as hook-parity/hub-hook-boolean-flags.
 */

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function runHubHook(args: string[], env: Record<string, string> = {}) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const home = mkdtempSync(join(tmpdir(), "serai-hubhook-help-"));
  homes.push(home);
  const result = spawnSync(process.execPath, [tsxCli, hookEntry, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    cwd: home,
    // No stdin payload: help must resolve before the hook ever reads an event.
    input: "",
    env: {
      ...parentEnv,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_BYPASS: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      ...env
    }
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
}

function hookCommandsFromSource(): string[] {
  const source = readFileSync(resolve(cliRoot, "src/harness-hook.ts"), "utf8");
  const start = source.indexOf("export const harnessEventByCommand");
  expect(start).toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf("};", start));
  return [...body.matchAll(/^\s*"(hook-[a-z-]+)":/gm)].map((match) => match[1] as string);
}

describe("hub-hook --help", () => {
  it("treats --help as a boolean instead of demanding a value", () => {
    const result = runHubHook(["hook-stop", "--help"]);

    expect(result.stderr).not.toContain("missing value for --help");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: hub-hook hook-stop");
  }, 35_000);

  it("prints scoped help for a known hook command, naming its canonical hub event", () => {
    const result = runHubHook(["hook-pretool", "--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: hub-hook hook-pretool [--flag value | --bool]");
    expect(result.stdout).toContain("PreToolUse");
    expect(result.stdout).not.toContain("Unknown hook command");
  }, 35_000);

  it("resolves help before stdin, repository binding, or store construction", () => {
    // cwd is an empty temp dir with no .serai binding and no event payload on stdin. Every other
    // hub-hook path exits silently there; help must still answer.
    const result = runHubHook(["hook-start", "--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("SessionStart");
  }, 35_000);

  it("lists every hook command the dispatcher accepts, with no drift", () => {
    const result = runHubHook(["--help"]);
    const expected = hookCommandsFromSource();

    expect(result.status).toBe(0);
    expect(expected.length).toBeGreaterThan(5);
    expect(result.stdout).toContain("Usage: hub-hook <hook-command>");
    for (const command of expected) expect(result.stdout).toContain(command);
  }, 35_000);

  it("advertises exactly the boolean flags the parser accepts without a value", () => {
    const booleans = [...BOOLEAN_HOOK_FLAGS];
    expect(booleans).toContain("help");

    const result = runHubHook(["--help"]);
    for (const flag of booleans) expect(result.stdout).toContain(`--${flag}`);
  }, 35_000);

  it("bare `help` is the same request as --help", () => {
    const result = runHubHook(["help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: hub-hook <hook-command>");
    expect(result.stdout).not.toContain("Unknown hook command");
  }, 35_000);

  it("answers an unknown verb with help and a non-zero exit instead of a bare parse error", () => {
    const result = runHubHook(["not-a-hook", "--help"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Unknown hook command "not-a-hook".');
    expect(result.stdout).toContain("Hook commands");
  }, 35_000);

  it("treats the equals form --help=x as a help request, not a hook decision", () => {
    // The `--flag=value` branch runs before the boolean set is consulted, so --help=x parses to the
    // string "x". Presence is what matters: an equals-form typo must not fall through into a real
    // governed hook decision.
    const result = runHubHook(["hook-stop", "--help=please"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: hub-hook hook-stop");
  }, 35_000);

  it("accepts -h in any position, not just the command slot", () => {
    const trailing = runHubHook(["hook-stop", "--surface", "codex", "-h"]);
    expect(trailing.status).toBe(0);
    expect(trailing.stdout).toContain("Usage: hub-hook hook-stop");

    const leading = runHubHook(["-h"]);
    expect(leading.status).toBe(0);
    expect(leading.stdout).toContain("Usage: hub-hook <hook-command>");
    expect(leading.stdout).not.toContain("Unknown hook command");
  }, 35_000);

  it("keeps a real missing-value error ahead of help", () => {
    // `--surface` consumes the next token, so it swallows nothing here and must still fail loudly.
    const result = runHubHook(["hook-stop", "--help", "--surface"]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("missing value for --surface");
    expect(result.stdout).not.toContain("Usage: hub-hook");
  }, 35_000);

  it("still rejects an unknown verb with no help flag as a hard parse error", () => {
    const result = runHubHook(["not-a-hook"]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("not a harness hook command");
  }, 35_000);
});
