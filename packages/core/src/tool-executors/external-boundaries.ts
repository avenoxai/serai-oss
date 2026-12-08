// The eager SDK stdio import initialized Node's process exports (including stdin).
// Preserve that initialization: deferring it leaves open pipes blocking on fd 0.
import process from "node:process";
import type { Client, StdioServerParameters } from "./mcp-client-sdk.js";
import { composioProviderToolSlug, composioToolkitSlug, composioUserId, type ComposioExecuteToolResult } from "../composio.js";
import { resolveToolIntegrationConnection, resolveToolMcpConnection } from "../context/scope.js";
import {
  currentMcpConnectionAdapter,
  resolveMcpCredentialRef
} from "../extensions/mcp-connections.js";
import { assertSafeCredentialEnvKeys, isHostAllowlistedLocalMcpStdioDescriptor, isVaultCredentialRef } from "../mcp-config.js";
import { collectSecretPlaceholderNames, resolveWorkspaceSecretValues, substituteSecretPlaceholdersDeep } from "../secrets.js";
import type { McpConnection } from "../types.js";
import type { ToolExecutionInput, ToolExecutionResult } from "../tool-executors.js";
import { buildSafeEnvelope } from "../war-room.js";
import { recordInput, type StdioEndpointConfig } from "./field-parsers.js";
import {
  scrubExecutorEgressError,
  scrubExecutorEgressValue,
  type ExecutorEgressContainmentTelemetry
} from "./egress-containment.js";

let mcpClientSdkPromise: Promise<typeof import("./mcp-client-sdk.js")> | undefined;

function loadMcpClientSdk() {
  return mcpClientSdkPromise ??= import("./mcp-client-sdk.js");
}

function credentialEnvField(
  record: Record<string, unknown>,
  envKeys: string[] | undefined
): Record<string, string> | undefined {
  const value = record.credentialEnv;
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (!envKeys || envKeys.length === 0) return undefined;
  const allowedEnvKeys = new Set(envKeys ?? []);
  const credentialEnv: Record<string, string> = {};
  for (const [envKey, vaultRef] of Object.entries(value as Record<string, unknown>)) {
    if (assertSafeCredentialEnvKeys([envKey], "stdio MCP endpoint credentialEnv").length !== 1) return undefined;
    if (!allowedEnvKeys.has(envKey)) return undefined;
    if (typeof vaultRef !== "string" || !isVaultCredentialRef(vaultRef)) return undefined;
    credentialEnv[envKey] = vaultRef;
  }
  return credentialEnv;
}

function parseStdioEndpoint(connection: McpConnection | undefined): StdioEndpointConfig | undefined {
  if (!connection?.endpoint) return undefined;
  try {
    const parsed = JSON.parse(connection.endpoint) as StdioEndpointConfig & Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.command !== "string" || !parsed.command.trim()) return undefined;
    if ("cwd" in parsed) return undefined;
    if ("env" in parsed || "envs" in parsed || "headers" in parsed || "credentialRef" in parsed) return undefined;
    const command = parsed.command.trim();
    if (parsed.args !== undefined && (!Array.isArray(parsed.args) || parsed.args.some((value) => typeof value !== "string"))) return undefined;
    const args = parsed.args ?? [];
    if (!isHostAllowlistedLocalMcpStdioDescriptor({ command, args })) return undefined;
    const envKeys = parsed.envKeys === undefined
      ? undefined
      : Array.isArray(parsed.envKeys) && parsed.envKeys.every((value): value is string => typeof value === "string")
        ? assertSafeCredentialEnvKeys(parsed.envKeys, "stdio MCP endpoint envKeys")
        : undefined;
    if (parsed.envKeys !== undefined && envKeys === undefined) return undefined;
    const credentialEnv = credentialEnvField(parsed, envKeys);
    if (parsed.credentialEnv !== undefined && credentialEnv === undefined) return undefined;
    return {
      command,
      args,
      envKeys,
      credentialEnv
    };
  } catch {
    return undefined;
  }
}

export const LOCAL_MCP_MECHANISMS = [
  "host-adapter",
  "legacy-stdio",
  "host-ticket",
  "unresolved"
] as const;

export type LocalMcpMechanism = (typeof LOCAL_MCP_MECHANISMS)[number];

export interface LocalMcpMechanismRollup {
  counts: Record<LocalMcpMechanism, number>;
  total: number;
  resolvedExecutionTotal: number;
  legacyShare: number;
}

type LocalMcpMechanismSample = Readonly<{
  localMcpMechanism?: unknown;
  executorOutcome?: unknown;
  outcome?: unknown;
  metadata?: unknown;
}>;

function isLocalMcpMechanism(value: unknown): value is LocalMcpMechanism {
  return value === "host-adapter" ||
    value === "legacy-stdio" ||
    value === "host-ticket" ||
    value === "unresolved";
}

function isInvokedLocalMcpOutcome(value: unknown): boolean {
  return value === "executed" ||
    value === "timed_out" ||
    value === "adapter_failed";
}

/**
 * Count local-MCP mechanism telemetry from execution results or receipt metadata bags.
 * `counts` and `total` retain every stamped path selection, including blocked or
 * unresolved attempts. The execution-share fields include only mechanisms that were
 * actually invoked: executed, timed-out, or adapter-failed outcomes. Pre-dispatch
 * disabled/not-configured results and host-ticket offers therefore cannot inflate the
 * evidence used to retire legacy stdio.
 */
export function rollupLocalMcpMechanisms(
  samples: Iterable<LocalMcpMechanismSample>
): LocalMcpMechanismRollup {
  const counts: Record<LocalMcpMechanism, number> = {
    "host-adapter": 0,
    "legacy-stdio": 0,
    "host-ticket": 0,
    unresolved: 0
  };
  const invokedCounts = {
    "host-adapter": 0,
    "legacy-stdio": 0
  };
  for (const sample of samples) {
    const metadata = sample.metadata;
    const nestedMetadata = metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata)
      ? metadata as Record<string, unknown>
      : undefined;
    const mechanism = sample.localMcpMechanism ?? nestedMetadata?.localMcpMechanism;
    if (!isLocalMcpMechanism(mechanism)) continue;
    counts[mechanism] += 1;

    const outcome = sample.outcome ??
      sample.executorOutcome ??
      nestedMetadata?.executorOutcome;
    if (
      (mechanism === "host-adapter" || mechanism === "legacy-stdio") &&
      isInvokedLocalMcpOutcome(outcome)
    ) {
      invokedCounts[mechanism] += 1;
    }
  }
  const resolvedExecutionTotal = invokedCounts["host-adapter"] + invokedCounts["legacy-stdio"];
  return {
    counts,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    resolvedExecutionTotal,
    legacyShare: resolvedExecutionTotal === 0
      ? 0
      : invokedCounts["legacy-stdio"] / resolvedExecutionTotal
  };
}

function localMcpMetadata(
  input: ToolExecutionInput,
  mechanism: LocalMcpMechanism,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    connectionId: input.tool.connectionId,
    ...extra,
    localMcpMechanism: mechanism
  };
}

function mcpToolErrorMessage(output: unknown): string | undefined {
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined;
  const record = output as Record<string, unknown>;
  if (record.isError !== true) return undefined;
  const messages = Array.isArray(record.content)
    ? record.content.flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const text = (item as Record<string, unknown>).text;
        return typeof text === "string" && text.length > 0 ? [text] : [];
      })
    : [];
  return messages.join("\n") || "MCP tool execution failed.";
}

function workspaceAllowsHostExecution(input: ToolExecutionInput): boolean {
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  return workspace?.settings?.allowHostExecution === true;
}

type ExternalConnectorType = "mcp" | "composio";

function connectorEmergencyDisableReason(
  input: ToolExecutionInput,
  connectorId: string
): string | undefined {
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const configured = workspace?.settings?.connectorEgressEmergencyDisable;
  if (!configured || typeof configured !== "object" || Array.isArray(configured)) return undefined;
  const reason = (configured as Record<string, unknown>)[connectorId];
  return typeof reason === "string" && reason.trim() ? reason.trim() : undefined;
}

function connectorEmergencyDisabledResult(
  input: ToolExecutionInput,
  started: number,
  connectorType: ExternalConnectorType,
  connectorId: string,
  reason: string,
  metadata: Record<string, unknown>
): ToolExecutionResult {
  return {
    outcome: "feature_flag_disabled",
    error: `Executor egress for ${connectorType} connector ${connectorId} is disabled: ${reason}`,
    durationMs: Date.now() - started,
    executorBackend: input.executorBackend,
    provider: input.tool.provider,
    metadata: {
      ...metadata,
      executorOutcome: "feature_flag_disabled",
      egressEmergencyGate: {
        connectorType,
        connectorId,
        reason
      }
    }
  };
}

function createInvocationTaints(values: Iterable<string>): Set<string> {
  const taints = new Set<string>();
  for (const value of values) {
    if (value.length > 0) taints.add(value);
  }
  return taints;
}

function containmentTelemetry(): ExecutorEgressContainmentTelemetry {
  return { scrubCount: 0, opaqueFallbackCount: 0 };
}

function egressContainmentMetadata(input: {
  connectorType: ExternalConnectorType;
  connectorId: string;
  taints: ReadonlySet<string>;
  telemetry: ExecutorEgressContainmentTelemetry;
  connectorBreakage: boolean;
}): Record<string, unknown> {
  return {
    egressContainment: {
      version: "invocation-local-taint.v1",
      connectorType: input.connectorType,
      connectorId: input.connectorId,
      taintCount: input.taints.size,
      scrubCount: input.telemetry.scrubCount,
      opaqueFallbackCount: input.telemetry.opaqueFallbackCount,
      connectorBreakage: input.connectorBreakage
    }
  };
}

function localMcpDisabledResult(
  input: ToolExecutionInput,
  started: number,
  mechanism: LocalMcpMechanism,
  error: string,
  metadata: Record<string, unknown>
): ToolExecutionResult {
  return {
    outcome: "feature_flag_disabled",
    error,
    durationMs: Date.now() - started,
    executorBackend: input.executorBackend,
    provider: input.tool.provider,
    metadata: localMcpMetadata(input, mechanism, { executorOutcome: "feature_flag_disabled", ...metadata })
  };
}

export async function executeLocalMcp(input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const started = Date.now();
  // Same resolver as readiness (resolveToolBindingReadiness), plus the invocation scope: the
  // connection must be global or in the project of BOTH the tool row and this call. An
  // out-of-scope binding is answered exactly like an unknown connection id, before the
  // emergency-disable lookup, credential resolution, or the adapter can see the other project's
  // connection.
  const connection = resolveToolMcpConnection(input.dataset, input.tool, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  if (!connection) {
    return {
      outcome: "not_configured",
      error: `MCP connection ${input.tool.connectionId ?? "(missing)"} is not configured in this scope.`,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "unresolved", { executorOutcome: "not_configured" })
    };
  }

  const emergencyReason = connectorEmergencyDisableReason(input, connection.id);
  if (!connection.enabled || emergencyReason) {
    return connectorEmergencyDisabledResult(
      input,
      started,
      "mcp",
      connection.id,
      emergencyReason ?? "MCP connection is disabled.",
      localMcpMetadata(input, "unresolved")
    );
  }

  const adapter = currentMcpConnectionAdapter();
  if (input.hostTransport === "offer" && (!adapter || !workspaceAllowsHostExecution(input))) {
    const providerToolName = input.tool.providerToolSlug ?? input.tool.name;
    return {
      outcome: "host_execution_ticket",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "host-ticket", {
        executorOutcome: "host_execution_ticket",
        providerToolName,
        toolName: input.tool.name,
        hostTransportTtlMs: input.hostTransportTtlMs,
        resolvedDescriptor: {
          connectionId: connection.id,
          transport: connection.transport,
          scope: connection.scope,
          projectId: connection.projectId
        }
      })
    };
  }

  // Resolve any {{vault:NAME}} placeholders embedded in the tool arguments into
  // workspace-secret plaintext before they leave for the child MCP process. Fail
  // closed (no spawn) on an unresolved secret rather than shipping the literal.
  const resolution = resolveExternalToolArguments(input);
  if (!resolution.ok) {
    return {
      outcome: "not_configured",
      error: unresolvedPlaceholderError(resolution.missing),
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "unresolved", {
        executorOutcome: "not_configured",
        missingSecrets: resolution.missing
      })
    };
  }

  if (adapter) {
    if (connection.transport === "stdio" && !workspaceAllowsHostExecution(input)) {
      return localMcpDisabledResult(
        input,
        started,
        "host-adapter",
        "local-mcp host execution is disabled for this workspace",
        {
          workspaceId: input.workspaceId,
          setting: "allowHostExecution"
        }
      );
    }
    const timeoutMs = input.timeoutMs ?? 30_000;
    const taints = createInvocationTaints(resolution.resolvedSecretValues);
    const telemetry = containmentTelemetry();
    const resolveCredential = async (credentialRef: string) => {
      const value = await resolveMcpCredentialRef({
        store: input.store,
        connection,
        credentialRef,
        resolveCredential: input.resolveCredential
      });
      taints.add(value);
      return value;
    };
    const toolName = input.tool.providerToolSlug ?? input.tool.name;
    try {
      const rawOutput = await withExecutionTimeout(
        () => adapter.callTool({
          connection,
          toolName,
          arguments: resolution.args,
          resolveCredential,
          timeoutMs,
          egressTaints: taints,
          egressContainment: telemetry
        }),
        timeoutMs,
        "tool execution"
      );
      const output = scrubExecutorEgressValue(rawOutput, taints, telemetry).value;
      const toolError = mcpToolErrorMessage(output);
      if (toolError) {
        return {
          outcome: "adapter_failed",
          error: toolError,
          durationMs: Date.now() - started,
          executorBackend: input.executorBackend,
          provider: input.tool.provider,
          metadata: localMcpMetadata(input, "host-adapter", {
            executorOutcome: "adapter_failed",
            mcpToolName: toolName,
            ...vaultResolutionMetadata(resolution),
            ...egressContainmentMetadata({
              connectorType: "mcp",
              connectorId: connection.id,
              taints,
              telemetry,
              connectorBreakage: true
            })
          })
        };
      }
      return {
        outcome: "executed",
        output,
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: localMcpMetadata(input, "host-adapter", {
          executorOutcome: "executed",
          mcpToolName: toolName,
          transport: connection.transport,
          adapterSeam: "host-injected",
          ...vaultResolutionMetadata(resolution),
          ...egressContainmentMetadata({
            connectorType: "mcp",
            connectorId: connection.id,
            taints,
            telemetry,
            connectorBreakage: false
          })
        })
      };
    } catch (error) {
      const message = scrubExecutorEgressError(error, taints, telemetry).message;
      const timedOut = message.includes("timed out");
      return {
        outcome: timedOut ? "timed_out" : "adapter_failed",
        error: message,
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: localMcpMetadata(input, "host-adapter", {
          executorOutcome: timedOut ? "timed_out" : "adapter_failed",
          mcpToolName: toolName,
          transport: connection.transport,
          adapterSeam: "host-injected",
          ...vaultResolutionMetadata(resolution),
          ...egressContainmentMetadata({
            connectorType: "mcp",
            connectorId: connection.id,
            taints,
            telemetry,
            connectorBreakage: true
          })
        })
      };
    }
  }

  // Legacy core-only stdio path. CLI hosts install the adapter seam above, which also supports
  // streamable HTTP; other hosts retain the explicit local-execution opt-in and allowlist.
  if (process.env.SERAI_LOCAL_MCP_ENABLED !== "1") {
    return localMcpDisabledResult(
      input,
      started,
      "legacy-stdio",
      "local-mcp host execution is disabled on this hub",
      {
        featureFlag: "SERAI_LOCAL_MCP_ENABLED"
      }
    );
  }
  if (!workspaceAllowsHostExecution(input)) {
    return localMcpDisabledResult(
      input,
      started,
      "legacy-stdio",
      "local-mcp host execution is disabled for this workspace",
      {
        workspaceId: input.workspaceId,
        setting: "allowHostExecution"
      }
    );
  }
  const endpoint = parseStdioEndpoint(connection);
  if (!endpoint) {
    return {
      outcome: "not_configured",
      error: "Local MCP stdio endpoint is not configured as a JSON command.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "legacy-stdio", { executorOutcome: "not_configured" })
    };
  }

  // Resolve named vault refs into the spawned child's env ONLY. Each env key maps to its
  // own credential ref; legacy connection-wide credentialRef is deliberately ignored so one
  // secret cannot be fanned out across every requested env key.
  const taints = createInvocationTaints(resolution.resolvedSecretValues);
  const telemetry = containmentTelemetry();
  let client: Client | undefined;
  const timeoutMs = input.timeoutMs ?? 5_000;
  try {
    const { Client, StdioClientTransport, getDefaultEnvironment } = await loadMcpClientSdk();
    let transportEnv: Record<string, string> | undefined;
    if (input.resolveCredential && endpoint.credentialEnv && Object.keys(endpoint.credentialEnv).length > 0) {
      const injected: Record<string, string> = { ...getDefaultEnvironment() };
      for (const [key, vaultRef] of Object.entries(endpoint.credentialEnv)) {
        const value = await input.resolveCredential(vaultRef);
        taints.add(value);
        injected[key] = value;
      }
      transportEnv = injected;
    }

    const connectedClient = new Client({ name: "serai-governed-tool-executor", version: "0.0.0" });
    client = connectedClient;
    const transport = new StdioClientTransport({
      command: endpoint.command,
      args: endpoint.args,
      env: transportEnv,
      stderr: "pipe"
    } satisfies StdioServerParameters);
    // Drop the resolved-secret reference from this frame — only the child process retains it.
    transportEnv = undefined;
    await withExecutionTimeout(() => connectedClient.connect(transport), timeoutMs, "tool execution");
    const toolName = input.tool.providerToolSlug ?? input.tool.name;
    const rawOutput = await withExecutionTimeout(
      () => connectedClient.callTool({ name: toolName, arguments: resolution.args }),
      timeoutMs,
      "tool execution"
    );
    const output = scrubExecutorEgressValue(rawOutput, taints, telemetry).value;
    const toolError = mcpToolErrorMessage(output);
    if (toolError) {
      return {
        outcome: "adapter_failed",
        error: toolError,
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: localMcpMetadata(input, "legacy-stdio", {
          executorOutcome: "adapter_failed",
          mcpToolName: toolName,
          ...vaultResolutionMetadata(resolution),
          ...egressContainmentMetadata({
            connectorType: "mcp",
            connectorId: connection.id,
            taints,
            telemetry,
            connectorBreakage: true
          })
        })
      };
    }
    return {
      outcome: "executed",
      output,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "legacy-stdio", {
        executorOutcome: "executed",
        mcpToolName: toolName,
        ...vaultResolutionMetadata(resolution),
        ...egressContainmentMetadata({
          connectorType: "mcp",
          connectorId: connection.id,
          taints,
          telemetry,
          connectorBreakage: false
        })
      })
    };
  } catch (error) {
    const message = scrubExecutorEgressError(error, taints, telemetry).message;
    const timedOut = message.includes("timed out");
    return {
      outcome: timedOut ? "timed_out" : "adapter_failed",
      error: message,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: localMcpMetadata(input, "legacy-stdio", {
        executorOutcome: timedOut ? "timed_out" : "adapter_failed",
        ...vaultResolutionMetadata(resolution),
        ...egressContainmentMetadata({
          connectorType: "mcp",
          connectorId: connection.id,
          taints,
          telemetry,
          connectorBreakage: true
        })
      })
    };
  } finally {
    await client?.close().catch(() => undefined);
  }
}

function isPendingCredentialRef(value: string | undefined): boolean {
  return typeof value === "string" && value.startsWith("vault://pending/");
}

// Invoke-time {{vault:NAME}} resolution for EXTERNAL tool boundaries (local-MCP,
// Composio) only. Skills and callers can embed `{{vault:STRIPE_KEY}}` placeholders
// inside a tool's arguments; here — and only here, just before the outbound call —
// we substitute the referenced workspace-secret plaintext. The orchestrator records
// every receipt from the ORIGINAL placeholder-form input (and hashes/idempotency key
// off it), so the resolved plaintext never enters the audit trail; the substituted
// copy is fresh and used solely for the external call's arguments. Native/direct
// execution deliberately never calls this: a secret must never be substituted into
// content the hub persists (a memory body, a soul). Fails CLOSED — any unresolved
// placeholder aborts the call rather than shipping a literal `{{vault:...}}` (or a
// half-resolved credential) to an external API.
type ResolvedToolArguments =
  | {
      ok: true;
      args: Record<string, unknown>;
      resolvedSecretNames: string[];
      resolvedSecretValues: string[];
    }
  | { ok: false; missing: string[] };

function resolveExternalToolArguments(input: ToolExecutionInput): ResolvedToolArguments {
  const base = recordInput(input.toolInput);
  const names = collectSecretPlaceholderNames(base);
  if (names.length === 0) {
    return { ok: true, args: base, resolvedSecretNames: [], resolvedSecretValues: [] };
  }
  // No store means no custody to resolve from: every placeholder is missing and the call aborts.
  const { values, missing } = input.store
    ? resolveWorkspaceSecretValues(input.store, { workspaceId: input.workspaceId, projectId: input.projectId, names })
    : { values: new Map<string, string>(), missing: names };
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    args: substituteSecretPlaceholdersDeep(base, values).value as Record<string, unknown>,
    resolvedSecretNames: names,
    resolvedSecretValues: [...values.values()]
  };
}

function unresolvedPlaceholderError(missing: string[]): string {
  return `Unresolved vault placeholder secret(s) in tool input: ${missing.join(", ")}. Set the workspace secret(s) before invoking.`;
}

function vaultResolutionMetadata(resolution: Extract<ResolvedToolArguments, { ok: true }>): Record<string, unknown> {
  return resolution.resolvedSecretNames.length > 0
    ? {
        vaultSecretNames: resolution.resolvedSecretNames,
        vaultSecretCount: resolution.resolvedSecretNames.length
      }
    : {};
}

function composioMetadata(input: ToolExecutionInput, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    integrationConnectionId: input.tool.integrationConnectionId,
    providerToolSlug: input.tool.providerToolSlug,
    toolkitSlug: composioToolkitSlug(input.tool),
    ...extra
  };
}

function safeComposioAdapterMetadata(result: ComposioExecuteToolResult): Record<string, unknown> {
  const raw = {
    ...(result.logId !== undefined ? { logId: result.logId } : {}),
    ...(result.sessionInfo !== undefined ? { sessionInfo: result.sessionInfo } : {}),
    ...(result.metadata ?? {})
  };
  const safe = buildSafeEnvelope(raw);
  return JSON.stringify(safe) === JSON.stringify(raw)
    ? safe
    : { ...safe, adapterMetadataRedacted: true };
}

async function withExecutionTimeout<T>(operation: () => Promise<T>, timeoutMs: number | undefined, label: string): Promise<T> {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return Promise.reject(new Error(`${label} timeout must be a positive finite number.`));
  }
  const promise = operation();
  if (timeoutMs === undefined) return await promise;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
    // Keep the deadline referenced while the operation is pending: in a one-shot CLI it may be
    // the only handle guaranteeing the timed-out result and failed receipt are written.
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function executeComposioBoundary(input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const started = Date.now();
  if (process.env.SERAI_COMPOSIO_EXECUTION_ENABLED === "0") {
    return {
      outcome: "feature_flag_disabled",
      error: "Composio execution is feature-flagged off.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "feature_flag_disabled", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" })
    };
  }
  if (!input.composioAdapter) {
    return {
      outcome: "not_configured",
      error: "Composio execution adapter is not configured.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "not_configured" })
    };
  }
  // Same resolver as readiness (resolveToolBindingReadiness), plus the invocation scope: the
  // connection must be global or in the project of BOTH the tool row and this call. An
  // out-of-scope binding is answered exactly like an unbound tool, before the emergency-disable
  // lookup, credential resolution, or the adapter can see the other project's connection.
  const integration = resolveToolIntegrationConnection(input.dataset, input.tool, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  if (!integration) {
    return {
      outcome: "not_configured",
      error: "Composio tool is not bound to an integration connection.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "not_configured" })
    };
  }
  const emergencyReason = connectorEmergencyDisableReason(input, integration.id);
  if (integration.status === "disabled" || emergencyReason) {
    return connectorEmergencyDisabledResult(
      input,
      started,
      "composio",
      integration.id,
      emergencyReason ?? "Integration connection is disabled.",
      composioMetadata(input)
    );
  }
  const noAuth = typeof input.tool.metadata?.composio === "object" && input.tool.metadata.composio && !Array.isArray(input.tool.metadata.composio)
    ? (input.tool.metadata.composio as Record<string, unknown>).noAuth === true
    : false;
  if (!noAuth && integration.status === "pending_auth") {
    return {
      outcome: "auth_required",
      error: "Composio connection is pending authentication.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "auth_required", connectionStatus: integration.status })
    };
  }
  // noAuth waives provider-account authentication only. An integration in `error` is degraded for
  // every tool bound to it, exactly as binding readiness answers, so a no-auth tool is refused too.
  if (integration.status === "error" || (!noAuth && integration.status !== "connected")) {
    return {
      outcome: "not_configured",
      error: `Composio connection is ${integration.status}.`,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "not_configured", connectionStatus: integration.status })
    };
  }
  if (!noAuth && !integration.providerConnectionId) {
    return {
      outcome: "auth_required",
      error: "Composio connection is missing a connected account id.",
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "auth_required", connectionStatus: integration.status })
    };
  }
  // Resolve {{vault:NAME}} placeholders in the arguments before they reach the
  // Composio adapter; fail closed on an unresolved secret rather than forwarding
  // a literal placeholder upstream.
  const resolution = resolveExternalToolArguments(input);
  if (!resolution.ok) {
    return {
      outcome: "not_configured",
      error: unresolvedPlaceholderError(resolution.missing),
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, { executorOutcome: "not_configured", missingSecrets: resolution.missing })
    };
  }
  const taints = createInvocationTaints(resolution.resolvedSecretValues);
  const telemetry = containmentTelemetry();
  let apiKey: string | undefined;
  try {
    if (input.resolveCredential && integration.credentialRef && !isPendingCredentialRef(integration.credentialRef)) {
      apiKey = await input.resolveCredential(integration.credentialRef);
      taints.add(apiKey);
    }
    const metadata = input.tool.metadata?.composio && typeof input.tool.metadata.composio === "object" && !Array.isArray(input.tool.metadata.composio)
      ? input.tool.metadata.composio as Record<string, unknown>
      : {};
    const version = typeof metadata.version === "string" ? metadata.version : undefined;
    // Always bound the upstream call. The default hub_invoke_tool path passes no timeoutMs, and
    // A hung Composio API call would block the invocation forever AND strand the pre-taken
    // approval reservation (released only on a non-executed outcome). Mirror the local-MCP
    // floor with a default ceiling.
    const composioTimeoutMs = input.timeoutMs ?? 30_000;
    const rawResult = await withExecutionTimeout(
      () => input.composioAdapter!.executeTool({
        apiKey,
        userId: composioUserId({ workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId }),
        toolSlug: composioProviderToolSlug(input.tool),
        toolkitSlug: composioToolkitSlug(input.tool, integration.appSlug),
        version,
        connectedAccountId: integration.providerConnectionId,
        arguments: resolution.args,
        sessionId: input.sessionId,
        integration,
        tool: input.tool,
        egressTaints: taints,
        egressContainment: telemetry
      }),
      composioTimeoutMs,
      "Composio execution"
    );
    const result = scrubExecutorEgressValue(rawResult, taints, telemetry).value as ComposioExecuteToolResult;
    if (result.successful === false) {
      return {
        outcome: "adapter_failed",
        error: typeof result.error === "string" ? result.error : JSON.stringify(result.error ?? "Composio tool execution failed."),
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: composioMetadata(input, {
          executorOutcome: "adapter_failed",
          ...vaultResolutionMetadata(resolution),
          ...safeComposioAdapterMetadata(result),
          ...egressContainmentMetadata({
            connectorType: "composio",
            connectorId: integration.id,
            taints,
            telemetry,
            connectorBreakage: true
          })
        })
      };
    }
    return {
      outcome: "executed",
      output: result.data ?? result.raw,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, {
        executorOutcome: "executed",
        ...vaultResolutionMetadata(resolution),
        ...safeComposioAdapterMetadata(result),
        ...egressContainmentMetadata({
          connectorType: "composio",
          connectorId: integration.id,
          taints,
          telemetry,
          connectorBreakage: false
        })
      })
    };
  } catch (error) {
    const message = scrubExecutorEgressError(error, taints, telemetry).message;
    const timedOut = message.includes("timed out");
    return {
      outcome: timedOut ? "timed_out" : "adapter_failed",
      error: message,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: composioMetadata(input, {
        executorOutcome: timedOut ? "timed_out" : "adapter_failed",
        ...vaultResolutionMetadata(resolution),
        ...egressContainmentMetadata({
          connectorType: "composio",
          connectorId: integration.id,
          taints,
          telemetry,
          connectorBreakage: true
        })
      })
    };
  }
}
