import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCodexAdapter, extractCodexAssistantOutput } from "../../src/l2/codex-adapter.js";

describe("l2 codex adapter", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  // A fake `codex` written as a Node script and launched as interpreter + entry. spawn() runs
  // without a shell, so that pair is the one fixture shape every platform can execute; a
  // shebang script is only executable where the kernel reads shebangs.
  function fakeAgent(script: string): { codexBin: string; codexBinArgs: string[] } {
    dir = mkdtempSync(join(tmpdir(), "serai-l2-adapter-"));
    const entry = join(dir, "fake-codex.mjs");
    writeFileSync(entry, script, "utf8");
    return { codexBin: process.execPath, codexBinArgs: [entry] };
  }

  const ECHO_ARGV = 'for (const arg of process.argv.slice(2)) console.log("ARG:" + arg);\n';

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

  it("extracts the final assistant message from codex JSONL", () => {
    const stdout = [
      '{"type":"thread.started","thread_id":"thread-test"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"final answer"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":2}}'
    ].join("\n");

    expect(extractCodexAssistantOutput(stdout)).toBe("final answer");
  });

  it("captures structured usage from the adapter JSONL stream", async () => {
    const adapter = createCodexAdapter(fakeAgent([
      { type: "thread.started", thread_id: "thread-test" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "OK" } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, reasoning_output_tokens: 0 } }
    ].map((event) => `console.log(${JSON.stringify(JSON.stringify(event))});`).join("\n")));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.6-sol",
      reasoningEffort: "low"
    });

    expect(result.output).toBe("OK");
    expect(result.agentUsage).toEqual({
      inputTokens: 60,
      outputTokens: 5,
      cachedInputTokens: 40,
      totalTokens: 105,
      source: "codex-jsonl"
    });
  });

  it("resolves on process exit even when a backgrounded grandchild holds the stdio pipes", async () => {
    // The grandchild inherits the stdout/stderr pipes: the old close-only adapter waited
    // for the streams (parking live-run workers until the cell timeout and recording
    // false timeouts); the exit+grace path must resolve within seconds instead.
    const adapter = createCodexAdapter(fakeAgent(withGrandchild('grandchild.unref();\nconsole.log("work done");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.5",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.transcript).toContain("work done");
    expect(result.durationMs).toBeLessThan(10_000);
  });

  it("passes --ignore-user-config so the off arm never inherits ~/.codex/config.toml MCP servers", async () => {
    // Audit wf_5e2d84c1 P0: without this flag `codex exec` loads the operator's
    // ~/.codex/config.toml — which defines a credentialed [mcp_servers.serai] —
    // into EVERY cell including hub-off. The fake bin echoes its argv; the flag
    // must be present (and precede --dangerously-bypass so auth still resolves
    // from CODEX_HOME).
    const adapter = createCodexAdapter(fakeAgent(ECHO_ARGV));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.5",
      reasoningEffort: "medium"
    });

    // The launcher's own arguments are consumed by the launcher: the agent sees its flags first.
    expect(result.transcript.split("\n").slice(0, 2)).toEqual(["ARG:exec", "ARG:--json"]);
    expect(result.transcript).toContain("ARG:--ignore-user-config");
    expect(result.transcript).toContain("ARG:exec");
    expect(result.transcript).toContain("ARG:--json");
    const argv = result.transcript.split("\n");
    expect(argv.indexOf("ARG:--ignore-user-config")).toBeGreaterThan(-1);
    expect(argv.indexOf("ARG:--ignore-user-config"))
      .toBeLessThan(argv.indexOf("ARG:--dangerously-bypass-approvals-and-sandbox"));
  });

  it("kills the process tree and reports timedOut when the cell exceeds its budget", async () => {
    const adapter = createCodexAdapter(fakeAgent(withGrandchild('console.log("started");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 1_500,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.5",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(10_000);
  });

  // The timeout path kills the agent while it is still running: by process group on POSIX
  // (`detached` makes the agent a group leader), by `taskkill /T` from its pid on Windows. Not
  // skipped anywhere; the Windows branch has not been run by the maintainers.
  it("leaves no grandchild running after a timed-out cell", async () => {
    const adapter = createCodexAdapter(fakeAgent(withGrandchild('console.log("started");')));

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir!,
      timeoutMs: 3_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.5",
      reasoningEffort: "medium"
    });

    expect(result.timedOut).toBe(true);
    expect(result.transcript).toContain("started");
    const grandchildPid = Number(readFileSync(join(dir!, "grandchild.pid"), "utf8"));
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(await waitUntilGone(grandchildPid)).toBe(true);
  }, 30_000);

  // The production default is a bare `codex` resolved on PATH with no launcher arguments. Keep
  // one real spawn of that shape, as a directly executable script, where the OS can run one.
  it.skipIf(process.platform === "win32")("passes the agent flags straight to a directly executable binary", async () => {
    dir = mkdtempSync(join(tmpdir(), "serai-l2-adapter-"));
    const bin = join(dir, "fake-codex");
    writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nexit 0\n', "utf8");
    chmodSync(bin, 0o755);
    const adapter = createCodexAdapter({ codexBin: bin });

    const result = await adapter.run({
      prompt: "noop",
      workdir: dir,
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "" },
      model: "gpt-5.5",
      reasoningEffort: "medium"
    });

    expect(result.exitCode).toBe(0);
    expect(result.transcript.split("\n").slice(0, 2)).toEqual(["ARG:exec", "ARG:--json"]);
    expect(result.transcript).toContain("ARG:--ignore-user-config");
  });
});
