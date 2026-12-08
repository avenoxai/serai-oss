import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case against a throwaway HOME to exercise secret verbs; a
// single child costs seconds under fleet load, so the package's 30s
// default is an arithmetic false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

// Credential-free spawns must never read the operator's real `~/.serai`: a durable
// enrollment there is resolved by `authenticateRequest` before these verbs run, so a
// divergent legacy `agent.json` would couple the resolved scope (and the stderr) of the
// cases below to host state. A throwaway HOME keeps every spawn identical on a bare
// shell, inside a codex lane, and in CI.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-secret-cli-home-"));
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

async function runHub(args: string[], env?: Record<string, string>, stdin = ""): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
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
        // These cases never pass --surface, so the CLI would otherwise adopt whatever
        // surface the ambient harness declares (a codex lane exports
        // SERAI_INVOKING_SURFACE), which selects a different per-surface agent token and
        // policy surface. Blank every carrier detectTrustedRuntimeSurface reads so the
        // spawns resolve no surface anywhere; an empty value normalizes to "unset".
        SERAI_INVOKING_SURFACE: "",
        SERAI_MCP_SURFACE: "",
        SERAI_RUNTIME_MEDIUM: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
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
    child.stdin.end(stdin);
  });
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("hub secret CLI", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-secret-cli-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("sets from env, refuses plaintext reveal, lists safely, and deletes", async () => {
    const storePath = join(tempDir, "store.jsonl");
    const env = { SERAI_STORE_PATH: storePath };
    const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--json"];

    const set = await runHub(["secret", "set", "--name", "OPENAI_API_KEY", ...scope], {
      ...env,
      SERAI_SECRET_VALUE: fakeSecret
    });
    expect(set.code).toBe(0);
    const setPayload = parseJson(set.stdout);
    expect(setPayload).toMatchObject({ name: "OPENAI_API_KEY", contentHash: expect.any(String) });
    expect(set.stdout).not.toContain(fakeSecret);

    const hashOnly = await runHub(["secret", "get", "--name", "OPENAI_API_KEY", ...scope], env);
    expect(hashOnly.code).toBe(0);
    expect(parseJson(hashOnly.stdout)).toMatchObject({
      name: "OPENAI_API_KEY",
      contentHash: setPayload.contentHash,
      receipt: { toolName: "hub_secret_get", status: "executed" }
    });

    const reveal = await runHub(["secret", "get", "--name", "OPENAI_API_KEY", "--reveal", ...scope], env);
    expect(reveal.code).not.toBe(0);
    expect(parseJson(reveal.stdout).error).toMatchObject({
      message: expect.stringMatching(/governed decrypt workflow/)
    });
    expect(reveal.stdout).not.toContain(fakeSecret);

    const list = await runHub(["secret", "list", ...scope], env);
    expect(list.code).toBe(0);
    expect(parseJson(list.stdout).secrets).toEqual([
      { name: "OPENAI_API_KEY", contentHash: setPayload.contentHash, createdAt: expect.any(String) }
    ]);
    expect(readFileSync(storePath, "utf8")).not.toContain(fakeSecret);

    const deleted = await runHub(["secret", "delete", "--name", "OPENAI_API_KEY", ...scope], env);
    expect(deleted.code).toBe(0);
    expect(parseJson(deleted.stdout)).toMatchObject({ name: "OPENAI_API_KEY", deleted: true });
  });

  it("refuses raw --value argv input", async () => {
    const result = await runHub([
      "secret",
      "set",
      "--name",
      "OPENAI_API_KEY",
      "--value",
      fakeSecret,
      "--json"
    ], { SERAI_STORE_PATH: join(tempDir, "store.jsonl") });

    expect(result.code).not.toBe(0);
    expect(parseJson(result.stdout).error).toMatchObject({
      message: expect.stringMatching(/refuses --value/)
    });
  });
});
