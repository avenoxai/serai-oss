import { spawn } from "node:child_process";

import { sha256 } from "@serai/core/hook";
import type {
  AgentSurface,
  HarnessHookOutput,
  HarnessPreToolDecision
} from "@serai/core/hook";

import { capWaitToHookDeadline, markGovernedSideEffectStarted } from "./hook-budgets.js";

const AUTO_INVOKE_OUTPUT_BUDGET = 4_096;
const AUTO_INVOKE_ERROR_BUDGET = 4_096;
export const DEFAULT_AUTO_INVOKE_TIMEOUT_MS = 30_000;

export type AutoInvokeEnvelope =
  | {
      kind: "executed";
      decision: "executed";
      receiptId?: string;
      output?: string;
      truncated?: boolean;
      autoInvoked: true;
    }
  | {
      kind: "needs_approval";
      approvalId?: string;
      resumeHandle: string;
      resumeCommand: string;
      statusCommand: string;
    }
  | {
      kind: "governed_error";
      reason: string;
      receiptId?: string;
    }
  | {
      kind: "timeout";
      idempotencyKey: string;
      retryCommand: string;
    };

export interface AutoInvokeContext {
  eventName: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  sessionId?: string;
  runId?: string;
  toolUseId?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AutoInvokeRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  idempotencyKey: string;
  retryCommand: string;
}

export interface AutoInvokeExecution {
  result: Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
  /** Detach without terminating: the governed call must finish and write its receipts. */
  unref: () => void;
}

export type AutoInvokeExecutor = (request: AutoInvokeRequest) => AutoInvokeExecution;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function shellCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellQuote).join(" ");
}

function scopeArgs(ctx: AutoInvokeContext): string[] {
  const args: string[] = [];
  const push = (flag: string, value: string | undefined) => {
    if (value) args.push(flag, value);
  };
  push("--workspace", ctx.workspaceId);
  push("--project", ctx.projectId);
  push("--actor", ctx.actorId);
  push("--surface", ctx.surface);
  push("--session", ctx.sessionId);
  push("--runId", ctx.runId);
  return args;
}

function autoInvokeTimeoutMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number(env.SERAI_AUTO_INVOKE_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.max(1, Math.floor(parsed))
    : DEFAULT_AUTO_INVOKE_TIMEOUT_MS;
}

/**
 * The auto-invoke wait actually used. Inside a hook fire it is capped below the armed hook
 * deadline (HUBREV-P4 review F1), so this wait gives up first and its own envelope — "still
 * running … the exact idempotent retry is …" — is the answer, never the deadline's generic
 * internal-error "retry" while the governed call can still complete.
 */
export function effectiveAutoInvokeTimeoutMs(env: NodeJS.ProcessEnv, nowMs: number = Date.now()): number {
  return capWaitToHookDeadline(autoInvokeTimeoutMs(env), nowMs);
}

function executorErrorMessage(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
    return typeof message === "string" && message.trim() ? message : "Unknown executor error.";
  } catch {
    return "Unknown executor error.";
  }
}

function boundedTail(value: string, budget = AUTO_INVOKE_ERROR_BUDGET): string {
  const trimmed = value.trim();
  return trimmed.length <= budget ? trimmed : trimmed.slice(-budget);
}

function receiptIdFrom(value: unknown): string | undefined {
  return isRecord(value) ? stringField(value.id) : undefined;
}

function parsedResult(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function renderedOutput(value: unknown): Pick<Extract<AutoInvokeEnvelope, { kind: "executed" }>, "output" | "truncated"> {
  if (value === undefined) return {};
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= AUTO_INVOKE_OUTPUT_BUDGET) return { output: text, truncated: false };
  return { output: text.slice(0, AUTO_INVOKE_OUTPUT_BUDGET), truncated: true };
}

export function deriveAutoInvokeIdempotencyKey(
  sessionId: string | undefined,
  canonicalToolName: string,
  toolInput: unknown,
  toolUseId?: string
): string {
  const callIdentity = toolUseId ? `:call:${sha256(toolUseId)}` : "";
  // Missing input previously failed before execution; the wire defaults it to {}.
  // Keep explicit null and all other historical hashes so durable retries still match.
  return `autoinvoke:${sessionId || "sessionless"}${callIdentity}:${canonicalToolName}:${sha256(toolInput === undefined ? {} : toolInput)}`;
}

export function buildAutoInvokeRequest(
  ctx: AutoInvokeContext,
  rewrite: Exclude<NonNullable<HarnessPreToolDecision["governedRewrite"]>, { tool: "hub_search_external_memory" }>
): AutoInvokeRequest {
  if (rewrite.tool !== "hub_invoke_tool" && rewrite.tool !== "hub_invoke_host_command") {
    throw new Error("Memory rewrites use their own governed route, not invoke-tool.");
  }
  // The hook process forces SERAI_STORE_MODE=mirror for its own credential-less store;
  // the governed subprocess must NOT inherit it or invoke-tool runs against the mirror
  // and fails with no backend credentials (live-drive finding, routing-w1). A sqlite mode is
  // not the hook's choice but how its store file is read: given SERAI_STORE_PATH alone the child
  // plans a JSONL journal over the sqlite file and fails before the hub decides anything.
  const { SERAI_STORE_MODE: hookStoreMode, ...inherited } = ctx.env ?? process.env;
  const env = hookStoreMode === "sqlite" ? { ...inherited, SERAI_STORE_MODE: hookStoreMode } : inherited;
  const command = env.SERAI_HUB_BIN?.trim() || "hub";
  const serializedInput = JSON.stringify(rewrite.tool === "hub_invoke_host_command" ? rewrite.input : rewrite.input.toolInput ?? {});
  const primitive = rewrite.tool === "hub_invoke_host_command"
    ? "hub_invoke_host_command"
    : "toolName" in rewrite.input
      ? rewrite.input.toolName
      : rewrite.tool;
  const idempotencyKey = deriveAutoInvokeIdempotencyKey(
    ctx.sessionId,
    primitive,
    rewrite.tool === "hub_invoke_host_command" ? rewrite.input : rewrite.input.toolInput,
    ctx.toolUseId
  );
  const args = rewrite.tool === "hub_invoke_host_command"
    ? [
        "invoke-host-command",
        "--input",
        serializedInput,
        ...scopeArgs(ctx),
        "--idempotencyKey",
        idempotencyKey,
        "--json"
      ]
    : [
        "invoke-tool",
        "--tool",
        primitive,
        "--input",
        serializedInput,
        ...scopeArgs(ctx),
        "--idempotencyKey",
        idempotencyKey,
        "--json"
      ];
  return {
    command,
    args,
    cwd: ctx.cwd,
    env,
    idempotencyKey,
    retryCommand: shellCommand(command, args)
  };
}

export const spawnAutoInvoke: AutoInvokeExecutor = (request) => {
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ stdout, stderr, exitCode }));
  });
  return {
    result,
    unref: () => {
      child.unref();
      (child.stdout as (typeof child.stdout & { unref?: () => void }) | null)?.unref?.();
      (child.stderr as (typeof child.stderr & { unref?: () => void }) | null)?.unref?.();
    }
  };
};

/**
 * The structured decision the governed child printed, or `undefined` when stdout is not an
 * invocation envelope. A CLI command error is `{"error":{…}}` and carries no decision; a payload
 * that has both is treated as the error it says it is.
 */
function envelopeDecision(parsed: Record<string, unknown> | undefined): string | undefined {
  if (!parsed || parsed.error !== undefined) return undefined;
  return stringField(parsed.decision);
}

function resultEnvelope(
  result: { stdout: string; stderr: string; exitCode: number | null },
  request: AutoInvokeRequest,
  ctx: AutoInvokeContext
): AutoInvokeEnvelope {
  const invocationName = request.args[0] === "invoke-host-command" ? "hub invoke-host-command" : "hub invoke-tool";
  const parsed = parsedResult(result.stdout);
  const receiptId = receiptIdFrom(parsed?.receipt);
  // The decision is read BEFORE the exit status. The governed verbs exit 1 whenever the tool did
  // not run (needs_approval, blocked, failed) and still print the full envelope, so the exit
  // status alone cannot tell "waiting on approval" from "the CLI crashed". An older CLI printed
  // the same envelopes with exit 0; both are classified here by what the envelope says.
  const decision = envelopeDecision(parsed);
  if (parsed && decision === "needs_approval") {
    const resumeHandle = stringField(parsed.resumeHandle);
    if (!resumeHandle) {
      return {
        kind: "governed_error",
        reason: `${invocationName} returned needs_approval without a resumeHandle`,
        ...(receiptId ? { receiptId } : {})
      };
    }
    const approvalId = isRecord(parsed.approval) ? stringField(parsed.approval.id) : undefined;
    const resumeArgs = ["invocation-resume", "--handle", resumeHandle, ...scopeArgs(ctx), "--json"];
    const statusArgs = ["invocation-status", "--handle", resumeHandle, ...scopeArgs(ctx), "--json"];
    return {
      kind: "needs_approval",
      ...(approvalId ? { approvalId } : {}),
      resumeHandle,
      resumeCommand: shellCommand(request.command, resumeArgs),
      statusCommand: shellCommand(request.command, statusArgs)
    };
  }
  if (parsed && decision === "executed") {
    // Execution needs both proofs. A child that printed `executed` and then failed (a flush or
    // receipt write that threw, a signal) is never reported to the agent as a clean run.
    if (result.exitCode !== 0) {
      return {
        kind: "governed_error",
        reason:
          `${invocationName} reported executed but exited with code ${String(result.exitCode)}; check the receipt before retrying` +
          (result.stderr.trim() ? `: ${boundedTail(result.stderr)}` : ""),
        ...(receiptId ? { receiptId } : {})
      };
    }
    return {
      kind: "executed",
      decision: "executed",
      ...(receiptId ? { receiptId } : {}),
      ...renderedOutput(parsed.output),
      autoInvoked: true
    };
  }
  if (parsed && decision) {
    // blocked, failed, host_execution_ticket and anything this hook does not recognise: the tool
    // did not run here. The envelope's own reason is the answer, whatever the exit status.
    return {
      kind: "governed_error",
      reason: boundedTail(stringField(parsed.reason) ?? `governed invocation ended with decision ${decision}`),
      ...(receiptId ? { receiptId } : {})
    };
  }
  // The CLI reports command errors as {"error":{message}} on STDOUT; stderr often has
  // only progress noise. Prefer the structured message so the envelope reason is real.
  const stdoutError = isRecord(parsed?.error) ? stringField(parsed.error.message) : undefined;
  if (result.exitCode !== 0) {
    return {
      kind: "governed_error",
      reason:
        (stdoutError ? boundedTail(stdoutError) : "") ||
        boundedTail(result.stderr) ||
        `${invocationName} exited with code ${String(result.exitCode)}`,
      ...(receiptId ? { receiptId } : {})
    };
  }
  if (!parsed) {
    return {
      kind: "governed_error",
      reason: boundedTail(result.stderr) || `${invocationName} returned unparseable JSON`
    };
  }
  // Exit 0 without a usable decision: an error payload, or a decision that is missing or not a
  // string. Nothing here proves the tool ran.
  return {
    kind: "governed_error",
    reason: boundedTail(stdoutError ?? stringField(parsed.reason) ?? "governed invocation ended with decision unknown"),
    ...(receiptId ? { receiptId } : {})
  };
}

export async function maybeAutoInvoke(
  decision: HarnessPreToolDecision,
  ctx: AutoInvokeContext,
  executor: AutoInvokeExecutor = spawnAutoInvoke
): Promise<AutoInvokeEnvelope | undefined> {
  const env = ctx.env ?? process.env;
  if (env.SERAI_AUTO_INVOKE?.trim().toLowerCase() === "off") return undefined;
  if (ctx.eventName !== "PreToolUse") return undefined;
  if (ctx.surface !== "claude-code" && ctx.surface !== "codex") return undefined;
  if (decision.permission !== "deny" && decision.permission !== "ask") return undefined;
  const rewrite = decision.governedRewrite;
  if (!rewrite || rewrite.confidence !== "exact") return undefined;
  // Memory verbs have their own authenticated route and must never become invoke-tool calls:
  // live mem0 recall is a scoped MCP read, not a CLI invoke-tool dispatch.
  if (rewrite.tool !== "hub_invoke_tool" && rewrite.tool !== "hub_invoke_host_command") return undefined;
  if (rewrite.tool === "hub_invoke_host_command") {
    if (env.SERAI_AUTO_INVOKE_HOST_COMMAND !== "1") return undefined;
  } else {
    if (!("toolName" in rewrite.input)) return undefined;
    if (typeof rewrite.input.toolName !== "string" || !rewrite.input.toolName) return undefined;
  }

  const request = buildAutoInvokeRequest(ctx, rewrite);
  // From the spawn on, this hook fire's answer must carry the governed outcome: the hook
  // deadline defers to it (hook-budgets.ts) instead of answering "internal error; retry".
  markGovernedSideEffectStarted();
  let execution: AutoInvokeExecution;
  try {
    execution = executor(request);
  } catch (error) {
    return { kind: "governed_error", reason: boundedTail(executorErrorMessage(error)) };
  }

  const timeoutMs = effectiveAutoInvokeTimeoutMs(env);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      execution.result.then((result) => ({ timedOut: false as const, result })),
      timeout
    ]);
    if (outcome.timedOut) {
      execution.unref();
      return { kind: "timeout", idempotencyKey: request.idempotencyKey, retryCommand: request.retryCommand };
    }
    return resultEnvelope(outcome.result, request, ctx);
  } catch (error) {
    return { kind: "governed_error", reason: boundedTail(executorErrorMessage(error)) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function envelopeReason(envelope: AutoInvokeEnvelope): string {
  if (envelope.kind === "executed") {
    return `Serai auto-invoked the governed route: executed${envelope.receiptId ? `, receipt ${envelope.receiptId}` : ""}. Do NOT retry the original call or re-issue the governed call.`;
  }
  if (envelope.kind === "needs_approval") {
    return `Serai auto-invoked the governed route: approval required${envelope.approvalId ? `, approval ${envelope.approvalId}` : ""}. Obtain approval, then resume with \`${envelope.resumeCommand}\`; check with \`${envelope.statusCommand}\`. Do NOT retry the original call.`;
  }
  if (envelope.kind === "timeout") {
    return `Serai auto-invoked the governed route: still running after the hook timeout. Check receipts before retrying; the exact idempotent retry is \`${envelope.retryCommand}\`.`;
  }
  return `Serai auto-invoked the governed route: governed error${envelope.receiptId ? `, receipt ${envelope.receiptId}` : ""}: ${envelope.reason}. The governed fallback command follows; do NOT retry the original call directly.`;
}

export function renderAutoInvokeEnvelope(
  output: HarnessHookOutput,
  surface: AgentSurface,
  envelope: AutoInvokeEnvelope | undefined
): HarnessHookOutput {
  if (!envelope || (surface !== "claude-code" && surface !== "codex") || !output.stdout) return output;
  try {
    const body = JSON.parse(output.stdout) as Record<string, unknown>;
    const line = envelopeReason(envelope);
    if (surface === "claude-code") {
      if (!isRecord(body.hookSpecificOutput)) return output;
      const specific = body.hookSpecificOutput;
      const previous = stringField(specific.permissionDecisionReason) ?? "";
      specific.autoInvoke = envelope;
      specific.permissionDecisionReason = previous ? `${line}\n${previous}` : line;
    } else {
      const previous = stringField(body.reason) ?? "";
      body.autoInvoke = envelope;
      body.reason = previous ? `${line}\n${previous}` : line;
    }
    const stdout = `${JSON.stringify(body)}\n`;
    return surface === "codex"
      ? { ...output, stdout, stderr: stringField(body.reason) ?? output.stderr }
      : { ...output, stdout };
  } catch {
    return output;
  }
}
