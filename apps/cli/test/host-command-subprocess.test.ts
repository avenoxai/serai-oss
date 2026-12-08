import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { serializeLocalMcpStdioAllowlist } from "@serai/core";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, approveGeneratedApproval, parseJson, runHub } from "./cli-subprocess-helpers.js";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

// Two end-to-end exit contracts the in-process matrices could not prove (backlog 2926 / 3330):
// - `hub invoke-tool` exits 0 for a `host_execution_ticket` (an already-authorised call handed to
//   the host to run; apps/cli/src/dispatch/helpers.ts). `invoke-host-command` deliberately exits 1
//   for a bare ticket, because that verb must claim and run its own ticket (host-command.test.ts),
//   so the exit-0 promise belongs to the generic invocation verbs only.
// - an approved host command resumes in a fresh CLI process through `invocation-resume`, and the
//   human (non --json) output carries the executed envelope without the internal ticket.

const roots: string[] = [];
const scopeArgs = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function privateRoot(prefix: string): string {
  const root = mkdtempSync(join(secureFixtureBase(), prefix));
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("host_execution_ticket exit status through a spawned CLI", () => {
  it("exits 0 when an approved invoke-tool call is handed to the host as a ticket", async () => {
    const root = privateRoot("ticket-exit-");
    const fixtureServer = fileURLToPath(new URL("../../../packages/core/test/fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
    const env = {
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SERAI_STORE_PATH: join(root, "store.jsonl"),
      SERAI_LOCAL_MCP_STDIO_ALLOWLIST: serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: [fixtureServer] }])
    };
    const registered = await runHub([
      "register-mcp", "--json", ...scopeArgs, "--name", "ticket-fixture", "--transport", "stdio",
      "--endpoint", JSON.stringify({ command: process.execPath, args: [fixtureServer] })
    ], env);
    expect(registered.code, registered.stderr).toBe(0);
    const connectionId = (parseJson(registered.stdout) as { connection: { id: string } }).connection.id;
    // With workspace host execution off, a policy-allowed local-MCP call offered --hostTransport is
    // handed to the host as a one-time ticket instead of running in the hub.
    const disabled = await runHub(["workspace-settings", "--json", ...scopeArgs, "--allowHostExecution", "false"], env);
    expect(disabled.code, disabled.stderr).toBe(0);
    const invoke = [
      "invoke-tool", "--json", ...scopeArgs, "--connection", connectionId, "--providerTool", "fixture.echo",
      "--input", JSON.stringify({ message: "ticket" }), "--hostTransport"
    ];

    const gated = await runHub(invoke, env);
    expect(gated.code, gated.stderr).toBe(1);
    const pending = parseJson(gated.stdout) as { decision: string; approval?: { id: string } };
    expect(pending.decision).toBe("needs_approval");
    expect(pending.approval?.id).toEqual(expect.any(String));
    await approveGeneratedApproval(pending.approval!.id, env);

    const ticketed = await runHub([...invoke, "--approvalId", pending.approval!.id], env);
    const envelope = parseJson(ticketed.stdout) as { decision: string; hostExecutionTicket?: unknown };
    expect(envelope.decision, ticketed.stdout.slice(0, 600)).toBe("host_execution_ticket");
    expect(envelope.hostExecutionTicket).toBeDefined();
    expect(ticketed.code, ticketed.stderr).toBe(0);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});

describe("host-command invocation resume through a spawned CLI", () => {
  it("resumes an approved host command in a fresh process and renders the executed envelope", async () => {
    const root = privateRoot("host-resume-");
    const script = join(root, "fixture.mjs");
    writeFileSync(script, 'process.stdout.write("host resume subprocess ok");\n', { mode: 0o600 });
    const configPath = join(root, "host-command.json");
    writeFileSync(configPath, JSON.stringify({
      version: 0,
      hostId: "host-command-subprocess-test",
      profiles: [{
        resolverId: "db-q-v1",
        executablePath: process.execPath,
        executableSha256: sha256File(process.execPath),
        boundFiles: [{ path: script, sha256: sha256File(script) }]
      }]
    }), { mode: 0o600 });
    chmodSync(configPath, 0o600);
    const env = {
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SERAI_STORE_PATH: join(root, "store.jsonl"),
      SERAI_HOST_COMMAND_ENABLED: "1",
      SERAI_HOST_COMMAND_CONFIG_PATH: configPath
    };

    const request = await runHub([
      "invoke-host-command", "--json", ...scopeArgs,
      "--input", JSON.stringify({ version: 0, command: "db-q", argv: ["SELECT 1"] })
    ], env);
    expect(request.code, request.stderr).toBe(1);
    const pending = parseJson(request.stdout) as { decision: string; resumeHandle: string; approval: { id: string } };
    expect(pending).toMatchObject({ decision: "needs_approval", resumeHandle: expect.any(String) });
    await approveGeneratedApproval(pending.approval.id, env);

    // No --json: the human rendering of the resumed envelope.
    const resumed = await runHub(["invocation-resume", ...scopeArgs, "--handle", pending.resumeHandle], env);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stderr).toBe("");
    expect(resumed.stdout).toContain("host resume subprocess ok");
    const envelope = parseJson(resumed.stdout) as Record<string, unknown>;
    expect(envelope).toMatchObject({
      status: "resumed",
      decision: "executed",
      output: { exitCode: 0, stdout: "host resume subprocess ok" }
    });
    expect(envelope).not.toHaveProperty("hostCommandTicket");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
