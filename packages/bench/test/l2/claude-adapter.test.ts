import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeAdapter, extractClaudeAssistantOutput } from "../../src/l2/claude-adapter.js";
import { L2_AGENT_DEFAULTS } from "../../src/l2/types.js";

describe("l2 claude adapter", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  // A fake `claude` written as a Node script and launched as interpreter + entry. spawn() runs
  // without a shell, so that pair is the one fixture shape every platform can execute; a
  // shebang script is only executable where the kernel reads shebangs.
  function fakeAgent(script: string): { claudeBin: string; claudeBinArgs: string[] } {
    dir = mkdtempSync(join(tmpdir(), "serai-l2-claude-"));
    const entry = join(dir, "fake-claude.mjs");
    writeFileSync(entry, script, "utf8");
    return { claudeBin: process.execPath, claudeBinArgs: [entry] };
  }

  // Echoes the agent argv (one per line) and the inherited CMUX env so the test can assert the
  // isolation contract.
  const ECHO_ARGV_AND_ENV = [
    'for (const arg of process.argv.slice(2)) console.log("ARG:" + arg);',
    'console.log("CMUX_SURFACE_ID=[" + (process.env.CMUX_SURFACE_ID ?? "") + "]");',
    'console.log("CMUX_CUSTOM_CLAUDE_PATH=[" + (process.env.CMUX_CUSTOM_CLAUDE_PATH ?? "") + "]");',
    ""
  ].join("\n");

  // Starts a child that outlives it on the inherited stdio pipes, records the child's pid in the
  // working directory, then runs `tail`.
  const withGrandchild = (tail: string): string => [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });',
    'writeFileSync("grandchild.pid", String(grandchild.pid));',
    tail,
    ""
  ].join("\n");

  async function waitUntilGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it("extracts assistant output without retaining an echoed user prompt", () => {
    const stdout = [
      JSON.stringify({ type: "user", message: { content: "prompt with [[SERAI_STYLE:contract-terse-v1]]" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "actual answer" }] } }),
      JSON.stringify({ type: "result", result: "actual answer [[SERAI_STYLE:micro-terse-v1]]" })
    ].join("\n");

    expect(extractClaudeAssistantOutput(stdout)).toBe(
      "actual answer [[SERAI_STYLE:micro-terse-v1]]"
    );
  });

  it("invokes claude headless with the verified isolation flags", async () => {
    const adapter = createClaudeAdapter(fakeAgent(ECHO_ARGV_AND_ENV));

    const result = await adapter.run({
      prompt: "do the task",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    // The launcher's own arguments are consumed by the launcher: the agent sees its flags first.
    expect(result.transcript.split("\n").slice(0, 2)).toEqual(["ARG:-p", "ARG:do the task"]);
    // Print mode + the three leak-neutralizing levers (audit wf_5e2d84c1):
    expect(result.transcript).toContain("ARG:-p");
    expect(result.transcript).toContain("ARG:do the task");
    expect(result.transcript).toContain("ARG:--strict-mcp-config");
    expect(result.transcript).toContain('ARG:{"mcpServers":{}}');
    expect(result.transcript).toContain("ARG:--setting-sources");
    expect(result.transcript).toContain("ARG:--dangerously-skip-permissions");
    expect(result.transcript).toContain("ARG:--model");
    expect(result.transcript).toContain("ARG:claude-opus-4-8");
  });

  it("maps the Codex L2 default model to the Opus default", async () => {
    // orchestrator threads L2_AGENT_DEFAULTS.model (a gpt id) through spec.model; the
    // claude adapter must not forward that to --model or claude errors. Read the id from
    // the constant so a codex default swap (gpt-5.6-sol -> gpt-6-astra) cannot rot this.
    const adapter = createClaudeAdapter(fakeAgent(ECHO_ARGV_AND_ENV));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: L2_AGENT_DEFAULTS.model,
      reasoningEffort: "medium"
    });

    expect(L2_AGENT_DEFAULTS.model).toMatch(/^gpt-/);
    expect(result.transcript).toContain("ARG:claude-opus-4-8");
    expect(result.transcript).not.toContain(`ARG:${L2_AGENT_DEFAULTS.model}`);
  });

  it("honors an explicit claude model id and a custom default", async () => {
    const adapter = createClaudeAdapter({ ...fakeAgent(ECHO_ARGV_AND_ENV), defaultModel: "claude-sonnet-4-6" });

    const passthrough = await adapter.run({
      prompt: "noop", workdir: dir!, timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" }, model: "claude-haiku-4-5", reasoningEffort: "x"
    });
    expect(passthrough.transcript).toContain("ARG:claude-haiku-4-5");

    const fallback = await adapter.run({
      prompt: "noop", workdir: dir!, timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" }, model: "gpt-5.5", reasoningEffort: "x"
    });
    expect(fallback.transcript).toContain("ARG:claude-sonnet-4-6");
  });

  it("strips CMUX_* from the child env so the cmux wrapper passes through to the real binary", async () => {
    const adapter = createClaudeAdapter(fakeAgent(ECHO_ARGV_AND_ENV));

    // armEnvironment copies CMUX_SURFACE_ID into the hub-off arm as a
    // non-credential key; the adapter must delete it before spawn.
    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "", CMUX_SURFACE_ID: "surface-123", CMUX_CUSTOM_CLAUDE_PATH: "/some/path" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.transcript).toContain("CMUX_SURFACE_ID=[]");
    expect(result.transcript).toContain("CMUX_CUSTOM_CLAUDE_PATH=[]");
  });

  it("resolves on process exit even when a backgrounded grandchild holds the stdio pipes", async () => {
    const adapter = createClaudeAdapter(fakeAgent(withGrandchild('grandchild.unref();\nconsole.log("work done");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.transcript).toContain("work done");
    expect(result.durationMs).toBeLessThan(10_000);
  });

  it("kills the process tree and reports timedOut when the cell exceeds its budget", async () => {
    const adapter = createClaudeAdapter(fakeAgent(withGrandchild('console.log("started");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 1_500,
      env: { PATH: process.env.PATH ?? "" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(10_000);
  });

  // The timeout path kills the agent while it is still running: by process group on POSIX
  // (`detached` makes the agent a group leader), by `taskkill /T` from its pid on Windows. Not
  // skipped anywhere; the Windows branch has not been run by the maintainers.
  it("leaves no grandchild running after a timed-out cell", async () => {
    const adapter = createClaudeAdapter(fakeAgent(withGrandchild('console.log("started");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 3_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(true);
    expect(result.transcript).toContain("started");
    const grandchildPid = Number(readFileSync(join(dir!, "grandchild.pid"), "utf8"));
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(await waitUntilGone(grandchildPid)).toBe(true);
  }, 30_000);

  // The production default is a bare `claude` resolved on PATH with no launcher arguments. Keep
  // one real spawn of that shape, as a directly executable script, where the OS can run one.
  it.skipIf(process.platform === "win32")("passes the agent flags straight to a directly executable binary", async () => {
    dir = mkdtempSync(join(tmpdir(), "serai-l2-claude-"));
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n', "utf8");
    chmodSync(bin, 0o755);
    const adapter = createClaudeAdapter({ claudeBin: bin });

    const result = await adapter.run({
      prompt: "do the task",
      workdir: dir,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "claude-opus-4-8",
      reasoningEffort: "medium"
    });

    expect(result.exitCode).toBe(0);
    expect(result.transcript.split("\n").slice(0, 2)).toEqual(["ARG:-p", "ARG:do the task"]);
    expect(result.transcript).toContain("ARG:--strict-mcp-config");
  });
});
