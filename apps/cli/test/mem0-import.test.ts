import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to run a real mem0 import; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Minimal, self-contained spawn harness (mirrors cli.test.ts) so this suite does not have to
// edit the large shared file. Runs the CLI demo-backed and color-free for deterministic output.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runHub(args: string[]): Promise<RunResult> {
  const { FORCE_COLOR: _fc, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: resolve(cliRoot, "../.."),
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, RUN_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

const SCOPE = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--json"];

describe("hub mem0-import", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-cli-mem0-import-"));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writeDump(name: string, value: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value), "utf8");
    return path;
  }

  it("dry-runs (plan) by default — counts importable records, writes nothing", async () => {
    const file = writeDump("plan.json", [
      { id: "p-1", memory: "operator prefers replies in English", metadata: { namespace: "user.pref", subject: "language" } },
      { id: "p-2", memory: "a second durable fact" }
    ]);
    const result = await runHub(["mem0-import", "--recordsFile", file, ...SCOPE]);
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout) as { mode: string; planned: number; imported: number; memoryIds: string[] };
    expect(payload.mode).toBe("plan");
    expect(payload.planned).toBe(2);
    expect(payload.imported).toBe(0);
    expect(payload.memoryIds).toEqual([]);
  });

  it("--apply stages candidates and reconciliation proposals without accepting hub memory", async () => {
    const file = writeDump("apply.json", [
      { id: "a-1", memory: "shipped the mem0 import cleanly" },
      { id: "a-2", memory: "another fact worth keeping" }
    ]);
    const result = await runHub(["mem0-import", "--recordsFile", file, "--apply", ...SCOPE]);
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      mode: string;
      imported: number;
      memoryIds: string[];
      candidateIds: string[];
      reconciliationProposals: Array<{ operation: string; candidate?: { content: string } }>;
    };
    expect(payload.mode).toBe("apply");
    expect(payload.imported).toBe(2);
    expect(payload.memoryIds).toEqual([]);
    expect(payload.candidateIds).toHaveLength(2);
    expect(payload.reconciliationProposals).toHaveLength(2);
    expect(payload.reconciliationProposals.every((proposal) => proposal.operation === "ADD")).toBe(true);
  });

  it("rejects --apply from a viewer identity", async () => {
    const file = writeDump("viewer-apply.json", [
      { id: "viewer-1", memory: "viewer must not persist this" }
    ]);
    const result = await runHub([
      "mem0-import",
      "--recordsFile",
      file,
      "--apply",
      "--workspace",
      "ws_demo",
      "--project",
      "proj_serai",
      "--actor",
      "agent_readonly",
      "--json"
    ]);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/workspace owner or admin/i);
  });

  it("accepts a mem0 list/export envelope ({results:[...]}) and skips unsafe records", async () => {
    const file = writeDump("envelope.json", {
      count: 2,
      next: null,
      results: [
        { id: "e-1", memory: "safe durable fact from an export envelope" },
        { id: "e-2", memory: "x".repeat(8_001) } // oversized -> unsafe -> skipped
      ]
    });
    const result = await runHub(["mem0-import", "--recordsFile", file, ...SCOPE]);
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout) as { planned: number; skipped: { id: string; reason: string }[] };
    expect(payload.planned).toBe(1);
    expect(payload.skipped).toEqual([{ id: "e-2", reason: "unsafe" }]);
  });

  it("fails clearly when --recordsFile is omitted", async () => {
    const result = await runHub(["mem0-import", ...SCOPE]);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/recordsFile/);
  });
});
