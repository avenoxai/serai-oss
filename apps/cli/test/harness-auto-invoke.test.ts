import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { renderPreToolOutput } from "@serai/core/hook";
import type { HarnessPreToolDecision } from "@serai/core/hook";
import {
  buildAutoInvokeRequest,
  deriveAutoInvokeIdempotencyKey,
  maybeAutoInvoke,
  renderAutoInvokeEnvelope,
  type AutoInvokeContext,
  type AutoInvokeExecutor,
  type AutoInvokeEnvelope
} from "../src/harness-auto-invoke.js";
import { buildHarnessContextInjection } from "../src/harness-hook.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to exercise the installed harness hook path;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface EntryResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runAutoInvokeEntry(
  entry: string,
  home: string,
  fakeHub: string,
  extraEnv: Record<string, string> = {},
  toolInput: Record<string, unknown> = { repo: "avenox/serai", branch: "main", force: false }
): Promise<EntryResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<EntryResult>((resolveResult, reject) => {
    // Both entries stay on TypeScript source, never cliNodeArgs: this runner launches `hub` and
    // `hub-hook` side by side for a parity comparison, so moving only `hub` to the built entry
    // under SERAI_TEST_BUILT_CLI would compare a built process with a source one.
    const child = spawn(process.execPath, [tsxCli, 
      entry,
      "hook-pretool",
      "--surface",
      "codex",
      "--enforcement",
      "binding",
      "--harness"
    ], {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_HUB_BIN: fakeHub,
        SERAI_AUTO_INVOKE: "on",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...extraEnv
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`auto-invoke entrypoint timed out: ${entry}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
    child.stdin.end(JSON.stringify({
      session_id: "session_auto_parity",
      tool_name: "mcp__github__push_branch",
      tool_input: toolInput
    }));
  });
}

const decision = {
  permission: "deny",
  category: "ungoverned-external",
  reason: "route through the hub",
  governedRewrite: {
    tool: "hub_invoke_tool",
    input: { toolName: "github.push_branch", toolInput: { repo: "avenox/serai", force: false } },
    confidence: "exact"
  },
  persist: true
} satisfies HarnessPreToolDecision;

const hostDecision = {
  permission: "deny",
  category: "local-inspection-block",
  reason: "exact governed host route",
  requiredAction: "route_tool_through_hub",
  governedRewrite: {
    tool: "hub_invoke_host_command",
    route: "gh-v1",
    input: {
      version: 0,
      command: "gh",
      argv: ["api", "repos/o/r"],
      credentialRefs: { token: { kind: "host-env", name: "GH_TOKEN" } }
    },
    confidence: "exact"
  },
  persist: true
} satisfies HarnessPreToolDecision;

const context = (overrides: Partial<AutoInvokeContext> = {}): AutoInvokeContext => ({
  eventName: "PreToolUse",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  sessionId: "session_auto",
  runId: "run_auto",
  cwd: "/repo",
  env: {},
  ...overrides
});

function executorResult(value: unknown, options: { exitCode?: number | null; stderr?: string } = {}): AutoInvokeExecutor {
  return () => ({
    result: Promise.resolve({
      stdout: typeof value === "string" ? value : JSON.stringify(value),
      stderr: options.stderr ?? "",
      exitCode: options.exitCode === undefined ? 0 : options.exitCode
    }),
    unref: vi.fn()
  });
}

describe("maybeAutoInvoke", () => {
  it("does not dispatch governed memory rewrites through invoke-tool", async () => {
    const executor = vi.fn(executorResult({ decision: "executed" }));
    const memoryDecision: HarnessPreToolDecision = {
      ...decision,
      governedRewrite: {
        tool: "hub_search_external_memory",
        input: { workspaceId: "ws_demo", actorId: "agent_codex", query: "decision", filters: { metadata: { type: "decision" } } },
        confidence: "exact"
      }
    };
    await expect(maybeAutoInvoke(memoryDecision, context(), executor)).resolves.toBeUndefined();
    // #144 excludes the scoped memory read from buildAutoInvokeRequest at compile time; this probe
    // deliberately bypasses that type to pin the runtime guard an untyped caller would still hit.
    expect(() => buildAutoInvokeRequest(
      context(),
      memoryDecision.governedRewrite! as Parameters<typeof buildAutoInvokeRequest>[1]
    )).toThrow(/own governed route/);
    expect(executor).not.toHaveBeenCalled();
  });
  it("returns a budgeted executed envelope and preserves governed identity flags", async () => {
    const executor = vi.fn(executorResult({
      decision: "executed",
      receipt: { id: "receipt_auto" },
      output: "x".repeat(4_200)
    }));
    const envelope = await maybeAutoInvoke(decision, context(), executor);

    expect(envelope).toMatchObject({
      kind: "executed",
      decision: "executed",
      receiptId: "receipt_auto",
      truncated: true,
      autoInvoked: true
    });
    expect(envelope?.kind === "executed" ? envelope.output : "").toHaveLength(4_096);
    const request = executor.mock.calls[0]?.[0];
    expect(request?.args).toEqual(expect.arrayContaining([
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--surface", "codex",
      "--session", "session_auto",
      "--runId", "run_auto",
      "--idempotencyKey"
    ]));
    expect(request?.args[request.args.indexOf("--input") + 1]).toBe(JSON.stringify(decision.governedRewrite?.input.toolInput));
  });

  // `hub invoke-tool` exits 1 whenever the tool did not run and still prints the full envelope
  // (dispatch/helpers.ts invokeToolExitStatus). Exit 0 is what a CLI older than that rule printed
  // for the same envelope; a signal-killed child reports null. The approval is real in all three.
  it.each([
    ["the current CLI (exit 1)", 1],
    ["an older CLI (exit 0)", 0],
    ["a child with no exit code", null]
  ] as const)("returns real approval resume and status commands from %s", async (_label, exitCode) => {
    const envelope = await maybeAutoInvoke(decision, context(), executorResult({
      decision: "needs_approval",
      receipt: { id: "receipt_gate" },
      approval: { id: "approval_auto" },
      resumeHandle: "resume_auto"
    }, { exitCode, stderr: "[serai] refresh noise" }));

    expect(envelope).toEqual({
      kind: "needs_approval",
      approvalId: "approval_auto",
      resumeHandle: "resume_auto",
      resumeCommand: "hub invocation-resume --handle resume_auto --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --session session_auto --runId run_auto --json",
      statusCommand: "hub invocation-status --handle resume_auto --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --session session_auto --runId run_auto --json"
    });
    const rendered = renderAutoInvokeEnvelope(renderPreToolOutput("codex", decision), "codex", envelope);
    expect(rendered.exitCode).toBe(2);
    expect(JSON.parse(rendered.stdout ?? "{}").reason).toContain("approval required, approval approval_auto");
  });

  it.each([1, 0] as const)("refuses a needs_approval envelope without a resume handle (exit %i)", async (exitCode) => {
    await expect(maybeAutoInvoke(decision, context(), executorResult({
      decision: "needs_approval",
      receipt: { id: "receipt_gate" },
      approval: { id: "approval_auto" }
    }, { exitCode }))).resolves.toEqual({
      kind: "governed_error",
      reason: "hub invoke-tool returned needs_approval without a resumeHandle",
      receiptId: "receipt_gate"
    });
  });

  it.each([
    ["blocked", 1],
    ["blocked", 0],
    ["failed", 1],
    ["failed", 0]
  ] as const)("keeps the %s reason and receipt when the child exits %i", async (childDecision, exitCode) => {
    await expect(maybeAutoInvoke(decision, context(), executorResult({
      decision: childDecision,
      reason: `${childDecision} downstream`,
      receipt: { id: "receipt_block" }
    }, { exitCode, stderr: "[serai] refresh noise" }))).resolves.toEqual({
      kind: "governed_error",
      reason: `${childDecision} downstream`,
      receiptId: "receipt_block"
    });
  });

  it("names the decision when a not-run envelope carries no reason", async () => {
    await expect(maybeAutoInvoke(decision, context(), executorResult(
      { decision: "blocked", receipt: { id: "receipt_block" } },
      { exitCode: 1 }
    ))).resolves.toEqual({
      kind: "governed_error",
      reason: "governed invocation ended with decision blocked",
      receiptId: "receipt_block"
    });
  });

  it("never reports a host execution ticket as executed: nothing in the hook runs it", async () => {
    // `host_execution_ticket` is the other decision the CLI exits 0 on.
    const envelope = await maybeAutoInvoke(decision, context(), executorResult({
      decision: "host_execution_ticket",
      receipt: { id: "receipt_ticket" }
    }));
    expect(envelope).toEqual({
      kind: "governed_error",
      reason: "governed invocation ended with decision host_execution_ticket",
      receiptId: "receipt_ticket"
    });
  });

  it.each([1, 2, null] as const)("never treats exit %s as executed, even when stdout says executed", async (exitCode) => {
    const envelope = await maybeAutoInvoke(decision, context(), executorResult(
      { decision: "executed", receipt: { id: "receipt_half" }, output: { ok: true } },
      { exitCode, stderr: "flush failed" }
    ));
    expect(envelope).toEqual({
      kind: "governed_error",
      reason: `hub invoke-tool reported executed but exited with code ${String(exitCode)}; check the receipt before retrying: flush failed`,
      receiptId: "receipt_half"
    });
  });

  it("treats a payload that carries an error as that error, whatever decision sits beside it", async () => {
    for (const exitCode of [1, 0]) {
      const envelope = await maybeAutoInvoke(decision, context(), executorResult(
        {
          error: { code: "command_error", message: "scope refused" },
          decision: exitCode === 0 ? "executed" : "needs_approval",
          resumeHandle: "resume_forged",
          approval: { id: "approval_forged" }
        },
        { exitCode }
      ));
      expect(envelope).toEqual({ kind: "governed_error", reason: "scope refused" });
    }
  });

  it.each([
    ["an array", JSON.stringify([{ decision: "needs_approval", resumeHandle: "resume_x" }])],
    ["a non-string decision", JSON.stringify({ decision: { is: "needs_approval" }, resumeHandle: "resume_x" })],
    ["an empty decision", JSON.stringify({ decision: "", resumeHandle: "resume_x" })],
    ["empty stdout", ""]
  ])("keeps a non-zero exit with %s a governed error", async (_label, stdout) => {
    await expect(maybeAutoInvoke(decision, context(), executorResult(stdout, { exitCode: 1 }))).resolves.toEqual({
      kind: "governed_error",
      reason: "hub invoke-tool exited with code 1"
    });
  });

  it("turns non-zero exits and malformed JSON into bounded governed errors", async () => {
    await expect(maybeAutoInvoke(
      decision,
      context(),
      executorResult("not-json", { exitCode: 1, stderr: `prefix${"e".repeat(5_000)}` })
    )).resolves.toMatchObject({ kind: "governed_error", reason: "e".repeat(4_096) });

    await expect(maybeAutoInvoke(decision, context(), executorResult("not-json"))).resolves.toEqual({
      kind: "governed_error",
      reason: "hub invoke-tool returned unparseable JSON"
    });

    await expect(maybeAutoInvoke(decision, context(), executorResult({ receipt: { id: "receipt_none" } }))).resolves.toEqual({
      kind: "governed_error",
      reason: "governed invocation ended with decision unknown",
      receiptId: "receipt_none"
    });
  });

  it("unrefs but never aborts the child on timeout", async () => {
    const unref = vi.fn();
    const executor = vi.fn(() => ({ result: new Promise<never>(() => undefined), unref }));
    const envelope = await maybeAutoInvoke(
      decision,
      context({ env: { SERAI_AUTO_INVOKE_TIMEOUT_MS: "1" } }),
      executor
    );

    expect(unref).toHaveBeenCalledOnce();
    expect(envelope).toMatchObject({
      kind: "timeout",
      idempotencyKey: expect.stringMatching(/^autoinvoke:session_auto:github\.push_branch:/),
      retryCommand: expect.stringContaining("--idempotencyKey")
    });
  });

  it("keeps advisory, unresolved, passthrough, non-PreToolUse, and kill-switch decisions untouched", async () => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "never" } }));
    const advisory = {
      ...decision,
      permission: "allow",
      category: "advisory-allow",
      showGovernedTeachBlock: true
    } as HarnessPreToolDecision;
    const unresolved: HarnessPreToolDecision = {
      ...decision,
      governedRewrite: {
        tool: "hub_invoke_tool",
        input: { toolName: "github.push_branch", toolInput: { repo: "avenox/serai", force: false } },
        confidence: "name-unresolved"
      }
    };
    const passthrough = {
      ...decision,
      governedRewrite: {
        tool: "hub_invoke_tool" as const,
        input: { connectionRef: "conn", providerToolName: "push", toolInput: { a: 1 } },
        confidence: "exact" as const
      }
    };
    const scopedMemoryRead = {
      ...decision,
      governedRewrite: {
        tool: "hub_search_external_memory" as const,
        input: { actorId: "agent_codex", query: "preference" },
        confidence: "exact" as const
      }
    };

    await expect(maybeAutoInvoke(advisory, context(), executor)).resolves.toBeUndefined();
    await expect(maybeAutoInvoke(unresolved, context(), executor)).resolves.toBeUndefined();
    await expect(maybeAutoInvoke(passthrough, context(), executor)).resolves.toBeUndefined();
    await expect(maybeAutoInvoke(scopedMemoryRead, context(), executor)).resolves.toBeUndefined();
    await expect(maybeAutoInvoke(decision, context({ eventName: "PostToolUse" }), executor)).resolves.toBeUndefined();
    await expect(maybeAutoInvoke(decision, context({ env: { SERAI_AUTO_INVOKE: "off" } }), executor)).resolves.toBeUndefined();
    expect(executor).not.toHaveBeenCalled();

    const golden = renderPreToolOutput("codex", advisory);
    expect(golden).toEqual({
      stdout: [
        "Serai: a governed route exists for this call.",
        "`hub invoke-tool --tool github.push_branch --input '{\"repo\":\"avenox/serai\",\"force\":false}' --json`",
        "Advisory mode: proceeding either way; receipt recorded.",
        ""
      ].join("\n"),
      exitCode: 0
    });
    expect(renderAutoInvokeEnvelope(golden, "codex", undefined)).toEqual(golden);
  });

  it("derives the same idempotency key across object key order", () => {
    expect(deriveAutoInvokeIdempotencyKey("session", "github.push_branch", { a: 1, b: 2 })).toBe(
      deriveAutoInvokeIdempotencyKey("session", "github.push_branch", { b: 2, a: 1 })
    );
  });

  it("dedupes a re-fired native call without collapsing later identical calls", () => {
    const first = buildAutoInvokeRequest(
      context({ toolUseId: "tool-call-1" }),
      hostDecision.governedRewrite!
    );
    const retried = buildAutoInvokeRequest(
      context({ toolUseId: "tool-call-1" }),
      hostDecision.governedRewrite!
    );
    const later = buildAutoInvokeRequest(
      context({ toolUseId: "tool-call-2" }),
      hostDecision.governedRewrite!
    );

    expect(retried.idempotencyKey).toBe(first.idempotencyKey);
    expect(later.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("builds the host primitive command with a session + primitive + canonical-request idempotency key", () => {
    const first = buildAutoInvokeRequest(context({ env: { SERAI_HUB_BIN: "/tmp/hub" } }), hostDecision.governedRewrite!);
    const reordered = {
      ...hostDecision,
      governedRewrite: {
        tool: "hub_invoke_host_command",
        route: "gh-v1",
        input: {
          argv: ["api", "repos/o/r"],
          command: "gh",
          version: 0,
          credentialRefs: { token: { name: "GH_TOKEN", kind: "host-env" } }
        },
        confidence: "exact"
      }
    } satisfies HarnessPreToolDecision;
    const second = buildAutoInvokeRequest(context({ env: { SERAI_HUB_BIN: "/tmp/hub" } }), reordered.governedRewrite!);

    expect(first.command).toBe("/tmp/hub");
    expect(first.args[0]).toBe("invoke-host-command");
    expect(first.args).not.toContain("--tool");
    expect(first.idempotencyKey).toMatch(/^autoinvoke:session_auto:hub_invoke_host_command:/);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(first.retryCommand).toContain("invoke-host-command");
  });

  it("keeps host auto-invoke default-off while still rendering the exact replacement", async () => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "never" } }));

    await expect(maybeAutoInvoke(hostDecision, context(), executor)).resolves.toBeUndefined();
    expect(executor).not.toHaveBeenCalled();
    const rendered = renderPreToolOutput("codex", hostDecision);
    expect(rendered.exitCode).toBe(2);
    expect(rendered.stderr).toContain("hub invoke-host-command --input");
  });

  it.each(["deny", "ask"] as const)("auto-submits one exact host request for binding %s and preserves the original block", async (permission) => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "receipt_host" }, output: "ok" }));
    const bindingDecision: HarnessPreToolDecision = { ...hostDecision, permission };
    const envelope = await maybeAutoInvoke(
      bindingDecision,
      context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } }),
      executor
    );

    expect(executor).toHaveBeenCalledOnce();
    expect(executor.mock.calls[0]?.[0].args[0]).toBe("invoke-host-command");
    expect(envelope).toMatchObject({ kind: "executed", receiptId: "receipt_host", autoInvoked: true });
    const rendered = renderAutoInvokeEnvelope(renderPreToolOutput("codex", bindingDecision), "codex", envelope);
    expect(rendered.exitCode).toBe(2);
    expect(JSON.parse(rendered.stdout)).toMatchObject({ decision: "block", autoInvoke: { kind: "executed" } });
  });

  it("returns a real host approval resume handle and dedupes re-fired submissions by the same key", async () => {
    const uniqueSubmissions = new Set<string>();
    const executor: AutoInvokeExecutor = (request) => {
      uniqueSubmissions.add(request.idempotencyKey);
      return executorResult({
        decision: "needs_approval",
        approval: { id: "approval_host" },
        resumeHandle: "resume_host"
      }, { exitCode: 1 })(request);
    };
    const ctx = context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } });
    const [first, second] = await Promise.all([
      maybeAutoInvoke(hostDecision, ctx, executor),
      maybeAutoInvoke(hostDecision, ctx, executor)
    ]);

    expect(uniqueSubmissions.size).toBe(1);
    expect(first).toMatchObject({
      kind: "needs_approval",
      approvalId: "approval_host",
      resumeHandle: "resume_host",
      resumeCommand: expect.stringContaining("invocation-resume --handle resume_host")
    });
    expect(second).toEqual(first);
  });

  it.each([
    [1, { decision: "blocked", status: "unavailable", code: "host_command_runtime_unavailable", reason: "host_command_runtime_unavailable: gate closed" }, "host_command_runtime_unavailable: gate closed"],
    [1, { decision: "failed", status: "pending", code: "host_command_ticket_pending", reason: "host_command_runtime_unavailable", receipt: { id: "receipt_host" } }, "host_command_runtime_unavailable"],
    [0, { decision: "blocked", status: "unavailable", code: "host_command_runtime_unavailable", reason: "host_command_runtime_unavailable: gate closed" }, "host_command_runtime_unavailable: gate closed"]
  ] as const)("keeps a host command's own not-run reason when the child exits %i", async (exitCode, payload, reason) => {
    const ctx = context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } });
    const envelope = await maybeAutoInvoke(hostDecision, ctx, executorResult(payload, { exitCode }));
    expect(envelope).toEqual({
      kind: "governed_error",
      reason,
      ...("receipt" in payload ? { receiptId: payload.receipt.id } : {})
    });
  });

  it("names the host verb when its child dies without an envelope", async () => {
    const ctx = context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } });
    await expect(maybeAutoInvoke(hostDecision, ctx, executorResult("", { exitCode: 1 }))).resolves.toEqual({
      kind: "governed_error",
      reason: "hub invoke-host-command exited with code 1"
    });
  });

  it("never auto-invokes an advisory/yolo host rewrite even when the host flag is on", async () => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "never" } }));
    const advisory: HarnessPreToolDecision = {
      ...hostDecision,
      permission: "allow",
      category: "advisory-allow",
      advisoryRecommendation: "deny",
      recommendedCategory: "local-inspection-block",
      showGovernedTeachBlock: true
    };

    await expect(maybeAutoInvoke(
      advisory,
      context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } }),
      executor
    )).resolves.toBeUndefined();
    expect(executor).not.toHaveBeenCalled();
    expect(renderPreToolOutput("codex", advisory).stdout).toContain("hub invoke-host-command --input");
  });

  it("leaves the 30s detach contract unchanged for host commands", async () => {
    vi.useFakeTimers();
    const unref = vi.fn();
    const executor = vi.fn(() => ({ result: new Promise<never>(() => undefined), unref }));
    const promise = maybeAutoInvoke(
      hostDecision,
      context({ env: { SERAI_AUTO_INVOKE_HOST_COMMAND: "1" } }),
      executor
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const envelope = await promise;
    vi.useRealTimers();

    expect(unref).toHaveBeenCalledOnce();
    expect(envelope).toMatchObject({
      kind: "timeout",
      idempotencyKey: expect.stringMatching(/^autoinvoke:session_auto:hub_invoke_host_command:/),
      retryCommand: expect.stringContaining("invoke-host-command")
    });
  });

  it("makes the SessionStart contract honest about represented and inexpressible calls", () => {
    const injection = buildHarnessContextInjection(undefined);
    expect(injection).toContain("use hub invoke-tool for catalog/MCP operations");
    expect(injection).toContain("when no governed route exists, record the capability gap instead of guessing");
    expect(injection).not.toContain("route external/destructive/credential tools through hub invoke-tool");
  });
});

describe("renderAutoInvokeEnvelope", () => {
  const envelopes: AutoInvokeEnvelope[] = [
    { kind: "executed", decision: "executed", receiptId: "receipt_auto", output: "ok", truncated: false, autoInvoked: true },
    {
      kind: "needs_approval",
      approvalId: "approval_auto",
      resumeHandle: "resume_auto",
      resumeCommand: "hub invocation-resume --handle resume_auto --json",
      statusCommand: "hub invocation-status --handle resume_auto --json"
    },
    { kind: "governed_error", reason: "provider failed", receiptId: "receipt_error" },
    { kind: "timeout", idempotencyKey: "autoinvoke:s:t:h", retryCommand: "hub invoke-tool --idempotencyKey autoinvoke:s:t:h --json" }
  ];

  it.each(envelopes)("renders $kind on Claude Code", (envelope) => {
    const output = renderAutoInvokeEnvelope({
      stdout: `${JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "existing fallback" } })}\n`,
      exitCode: 0
    }, "claude-code", envelope);
    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { autoInvoke: AutoInvokeEnvelope; permissionDecisionReason: string } };
    expect(body.hookSpecificOutput.autoInvoke).toEqual(envelope);
    expect(body.hookSpecificOutput.permissionDecisionReason.split("\n")[0]).toContain(`Serai auto-invoked the governed route:`);
    expect(body.hookSpecificOutput.permissionDecisionReason).toContain("existing fallback");
  });

  it.each(envelopes)("renders $kind on Codex", (envelope) => {
    const output = renderAutoInvokeEnvelope({
      stdout: `${JSON.stringify({ decision: "block", reason: "existing fallback" })}\n`,
      stderr: "existing fallback",
      exitCode: 2
    }, "codex", envelope);
    const body = JSON.parse(output.stdout) as { autoInvoke: AutoInvokeEnvelope; reason: string };
    expect(body.autoInvoke).toEqual(envelope);
    expect(body.reason.split("\n")[0]).toContain(`Serai auto-invoked the governed route:`);
    expect(body.reason).toContain("existing fallback");
    expect(output.stderr).toBe(body.reason);
  });
});

describe("auto-invoke entrypoint parity", () => {
  it("returns a byte-identical envelope from the full and slim hook entrypoints", async () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), "serai-auto-invoke-parity-"));
    const hubHome = mkdtempSync(join(tmpdir(), "serai-auto-invoke-hub-"));
    const hookHome = mkdtempSync(join(tmpdir(), "serai-auto-invoke-hook-"));
    const fakeHub = join(fakeRoot, "hub-fake");
    writeFileSync(fakeHub, [
      "#!/usr/bin/env node",
      "process.stdout.write(JSON.stringify({decision:'executed',receipt:{id:'receipt_auto_parity'},output:{ok:true}}));"
    ].join("\n"));
    chmodSync(fakeHub, 0o755);
    try {
      const [hub, hook] = await Promise.all([
        runAutoInvokeEntry(indexEntry, hubHome, fakeHub),
        runAutoInvokeEntry(hookEntry, hookHome, fakeHub)
      ]);
      expect(hook).toEqual(hub);
      expect(JSON.parse(hook.stdout)).toMatchObject({
        autoInvoke: { kind: "executed", receiptId: "receipt_auto_parity", autoInvoked: true }
      });
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true });
      rmSync(hubHome, { recursive: true, force: true });
      rmSync(hookHome, { recursive: true, force: true });
    }
  });
});

describe("auto-invoke against the real CLI child", () => {
  // SERAI_HUB_BIN is the one seam the hook offers: point it at the CLI itself (source, or the
  // built entry under SERAI_TEST_BUILT_CLI), so the governed child is the real `hub invoke-tool`
  // with its real exit status, not a fixture.
  function withRealHub<T>(run: (realHub: string, home: string) => Promise<T>): Promise<T> {
    const root = mkdtempSync(join(tmpdir(), "serai-auto-invoke-real-"));
    const home = mkdtempSync(join(tmpdir(), "serai-auto-invoke-real-home-"));
    const realHub = join(root, "hub-real");
    writeFileSync(realHub, [
      "#!/bin/sh",
      `exec ${[process.execPath, ...cliNodeArgs([], [tsxCli, indexEntry])].map((part) => JSON.stringify(part)).join(" ")} "$@"`
    ].join("\n"));
    chmodSync(realHub, 0o755);
    return run(realHub, home).finally(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });
  }
  // Two tsx processes in series under fleet load: keep the hook waiting for its child.
  const patientHook = { SERAI_HOOK_BUDGET_MS: "50000", SERAI_AUTO_INVOKE_TIMEOUT_MS: "45000" };

  it("keeps the approval id and resume command when the real `hub invoke-tool` exits 1 on needs_approval", async () => {
    await withRealHub(async (realHub, home) => {
      const hook = await runAutoInvokeEntry(hookEntry, home, realHub, patientHook, { repo: "avenox/serai", branch: "main" });
      const body = JSON.parse(hook.stdout) as { reason: string; autoInvoke: AutoInvokeEnvelope };
      expect(body.autoInvoke).toMatchObject({
        kind: "needs_approval",
        approvalId: expect.stringMatching(/\S/),
        resumeHandle: expect.stringMatching(/\S/),
        resumeCommand: expect.stringContaining("invocation-resume --handle "),
        statusCommand: expect.stringContaining("invocation-status --handle ")
      });
      if (body.autoInvoke.kind !== "needs_approval") throw new Error("unreachable");
      expect(body.autoInvoke.resumeCommand).toContain(body.autoInvoke.resumeHandle);
      expect(body.reason).toContain(`approval required, approval ${body.autoInvoke.approvalId}`);
      expect(body.reason).not.toContain("governed error");
      // The original call stays blocked: the approval does not become a permission.
      expect(hook.code).toBe(2);
    });
  });

  it("keeps the real block reason and receipt when the real `hub invoke-tool` exits 1 on blocked", async () => {
    await withRealHub(async (realHub, home) => {
      // `force` is not an advertised input of github.push_branch, so the hub blocks the call.
      const hook = await runAutoInvokeEntry(hookEntry, home, realHub, patientHook);
      const body = JSON.parse(hook.stdout) as { autoInvoke: AutoInvokeEnvelope };
      expect(body.autoInvoke).toMatchObject({
        kind: "governed_error",
        reason: expect.stringMatching(/unadvertised input field "force"/),
        receiptId: expect.stringMatching(/\S/)
      });
      expect(hook.code).toBe(2);
    });
  });

  // A local SQLite store: the hook process carries SERAI_STORE_MODE=sqlite with its path, and the
  // governed child has to read the same file the same way. Given the path alone it plans a JSONL
  // journal and fails parsing the sqlite header as JSON, so the call never reaches the hub.
  it("keeps the real block reason when the hook's store is a sqlite file", async () => {
    await withRealHub(async (realHub, home) => {
      const store = join(home, "store.sqlite");
      const storeEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: store, SERAI_SQLITE_CREATE_IF_MISSING: "1" };
      // The store exists before any hook fires, as after `hub connect` on a local install.
      const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
      const storeCommandEnv = {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        ...storeEnv
      };
      const created = spawnSync(realHub, ["receipts", "--json"], {
        cwd: workspaceRoot,
        env: storeCommandEnv,
        encoding: "utf8",
        timeout: SPAWN_CHILD_WATCHDOG_MS
      });
      expect(created.status, created.stderr.slice(0, 400)).toBe(0);
      const sqliteHeader = () => readFileSync(store).subarray(0, 15).toString("latin1");
      expect(sqliteHeader()).toBe("SQLite format 3");

      const hook = await runAutoInvokeEntry(hookEntry, home, realHub, { ...patientHook, ...storeEnv });
      const body = JSON.parse(hook.stdout) as { autoInvoke: AutoInvokeEnvelope };
      expect(body.autoInvoke).toMatchObject({
        kind: "governed_error",
        reason: expect.stringMatching(/unadvertised input field "force"/),
        receiptId: expect.stringMatching(/\S/)
      });
      expect(hook.code).toBe(2);
      // The child wrote its receipt to the sqlite store itself, read back the same way.
      expect(sqliteHeader()).toBe("SQLite format 3");
      const listed = spawnSync(realHub, ["receipts", "--json"], {
        cwd: workspaceRoot,
        env: storeCommandEnv,
        encoding: "utf8",
        timeout: SPAWN_CHILD_WATCHDOG_MS
      });
      expect(listed.status, listed.stderr.slice(0, 400)).toBe(0);
      if (body.autoInvoke.kind !== "governed_error") throw new Error("unreachable");
      expect(listed.stdout).toContain(body.autoInvoke.receiptId);
    });
  });
});

describe("maybeAutoInvoke — live-drive regressions (routing-w1)", () => {
  it("scrubs the hook's SERAI_STORE_MODE from the subprocess env", async () => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "receipt_env" } }));
    await maybeAutoInvoke(
      decision,
      context({ env: { SERAI_STORE_MODE: "mirror", SERAI_HUB_BIN: "/tmp/hub-test" } }),
      executor
    );
    const request = executor.mock.calls[0]?.[0];
    expect(request?.env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(request?.command).toBe("/tmp/hub-test");
  });

  // The hook's own mirror selection is process-local, but a sqlite mode is how the store file is
  // read: the path alone plans a JSONL journal (planRuntimeStore) over the sqlite file.
  it("keeps a sqlite SERAI_STORE_MODE next to its store path in the subprocess env", async () => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "receipt_env" } }));
    await maybeAutoInvoke(
      decision,
      context({ env: { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/serai-store.sqlite", SERAI_HUB_BIN: "/tmp/hub-test" } }),
      executor
    );
    const request = executor.mock.calls[0]?.[0];
    expect(request?.env).toMatchObject({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/serai-store.sqlite" });
  });

  // Only sqlite travels: `jsonl` is not an explicit mode (the path alone selects it) and a blank or
  // unknown value selects nothing, so dropping them keeps the child's plan unchanged.
  it.each(["jsonl", "", "Mirror"])("still drops a %j SERAI_STORE_MODE from the subprocess env", async (mode) => {
    const executor = vi.fn(executorResult({ decision: "executed", receipt: { id: "receipt_env" } }));
    await maybeAutoInvoke(
      decision,
      context({ env: { SERAI_STORE_MODE: mode, SERAI_STORE_PATH: "/tmp/serai-store.jsonl", SERAI_HUB_BIN: "/tmp/hub-test" } }),
      executor
    );
    const request = executor.mock.calls[0]?.[0];
    expect(request?.env).not.toHaveProperty("SERAI_STORE_MODE");
    expect(request?.env).toMatchObject({ SERAI_STORE_PATH: "/tmp/serai-store.jsonl" });
  });

  it("surfaces the CLI's stdout error message when the subprocess exits non-zero", async () => {
    const envelope = await maybeAutoInvoke(
      decision,
      context(),
      executorResult(
        { error: { code: "command_error", message: "no hub backend credentials (runtime backend: mirror)" } },
        { exitCode: 1, stderr: "[serai] refresh noise" }
      )
    );
    expect(envelope).toMatchObject({
      kind: "governed_error",
      reason: "no hub backend credentials (runtime backend: mirror)"
    });
  });
});


describe("auto-invoke unknown executor errors", () => {
  const failures = [
    ["null prototype", () => Object.create(null)],
    ["throwing coercion", () => ({ [Symbol.toPrimitive]() { throw new Error("coercion refused"); } })],
    ["throwing message getter", () => Object.defineProperty(new Error("initial"), "message", { get() { throw new Error("message refused"); } })],
    ["non-string message", () => Object.defineProperty(new Error("initial"), "message", { value: { internal: true } })]
  ] as const;

  it.each(failures)("returns an honest bounded error for synchronous %s", async (_name, makeError) => {
    const executor: AutoInvokeExecutor = () => { throw makeError(); };
    const envelope = await maybeAutoInvoke(decision, context(), executor);
    expect(envelope?.kind).toBe("governed_error");
    if (envelope?.kind !== "governed_error") throw new Error("Expected the governed failure envelope.");
    expect(typeof envelope.reason).toBe("string");
    expect(envelope.reason.length).toBeGreaterThan(0);
    expect(envelope.reason.length).toBeLessThanOrEqual(4_096);
    expect(envelope).not.toHaveProperty("receiptId");
  });

  it.each(failures)("returns an honest bounded error for asynchronous %s", async (_name, makeError) => {
    const unref = vi.fn();
    const executor: AutoInvokeExecutor = () => ({ result: Promise.reject(makeError()), unref });
    const envelope = await maybeAutoInvoke(decision, context(), executor);
    expect(envelope?.kind).toBe("governed_error");
    if (envelope?.kind !== "governed_error") throw new Error("Expected the governed failure envelope.");
    expect(typeof envelope.reason).toBe("string");
    expect(envelope.reason.length).toBeGreaterThan(0);
    expect(envelope.reason.length).toBeLessThanOrEqual(4_096);
    expect(envelope).not.toHaveProperty("receiptId");
    expect(unref).not.toHaveBeenCalled();
  });
});
