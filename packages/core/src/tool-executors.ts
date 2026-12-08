import { currentLatencyTracer } from "./latency/index.js";
import type { HubStore } from "./store.js";
import type { ComposioAdapter } from "./composio.js";
import { Mem0ProviderError } from "./mem0-host.js";
import type { Mem0ProviderAdapter } from "./mem0.js";
import { executeComposioBoundary, executeLocalMcp } from "./tool-executors/external-boundaries.js";
import { executeNative } from "./tool-executors/native-dispatch.js";
import { hostCommandSafeEnvelopeV0, type NormalizedHostCommandDescriptorV0 } from "./host-commands.js";
import { hasMcpConnectionRoute } from "./tool-router/backends.js";
import type {
  AgentSurface,
  HubDataset,
  ToolCatalogEntry,
  ToolExecutorBackend,
  UUID
} from "./types.js";

export {
  EXECUTOR_EGRESS_ERROR_KIND,
  EXECUTOR_EGRESS_OPAQUE_KIND,
  EXECUTOR_EGRESS_REDACTION,
  scrubExecutorEgressError,
  scrubExecutorEgressValue,
  type ExecutorEgressContainmentTelemetry,
  type ExecutorEgressErrorValue,
  type ExecutorEgressOpaqueValue,
  type ExecutorEgressScrubResult
} from "./tool-executors/egress-containment.js";

export type ToolExecutionOutcome =
  | "executed"
  | "adapter_failed"
  | "timed_out"
  | "not_configured"
  | "feature_flag_disabled"
  | "auth_required"
  | "rejected"
  | "host_execution_ticket";

export interface ToolExecutionInput {
  dataset: HubDataset;
  store?: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  invocationId?: UUID;
  finalReceiptId?: UUID;
  inputHash?: string;
  idempotencyKey?: string;
  tool: ToolCatalogEntry;
  toolInput?: unknown;
  executorBackend: ToolExecutorBackend;
  timeoutMs?: number;
  hostTransport?: "offer";
  hostTransportTtlMs?: number;
  // P5.R8: host-injected vault resolver. The hub never holds vault IO in core; the host
  // (mcp-server/cli) supplies this to turn a vault:// ref into plaintext at execute time. The
  // resolved secret is injected ONLY into the spawned child process env — never into any result.
  resolveCredential?: (vaultRef: string) => Promise<string>;
  composioAdapter?: ComposioAdapter;
  mem0Adapter?: Mem0ProviderAdapter;
  /** Canonical, secret-free descriptor used only to produce a ticket candidate. */
  normalizedHostCommand?: NormalizedHostCommandDescriptorV0;
  /** Availability signal only. The executor never receives or calls the adapter. */
  hostCommandRuntimeAvailable?: boolean;
}

export interface ToolExecutionResult {
  outcome: ToolExecutionOutcome;
  output?: unknown;
  error?: string;
  durationMs: number;
  executorBackend: ToolExecutorBackend;
  provider: ToolCatalogEntry["provider"];
  metadata: Record<string, unknown>;
}

interface DefinitiveNativeNoEffect {
  __seraiDefinitiveNoEffect: true;
  code: string;
  output: unknown;
  /**
   * How the router labels the no-effect. Defaults to "rejected" — a DECISION about the caller's
   * input (stale reconciliation, a definitive memory rejection). A host/workspace that was never
   * wired for the tool is a setup gap, not a policy refusal, and asks for "not_configured" so
   * receipts and dashboards do not read an unconfigured workspace as a refusal.
   */
  outcome?: "rejected" | "not_configured";
}

function isDefinitiveNativeNoEffect(value: unknown): value is DefinitiveNativeNoEffect {
  const outcome = (value as Record<string, unknown> | null | undefined)?.outcome;
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).__seraiDefinitiveNoEffect === true &&
    typeof (value as Record<string, unknown>).code === "string" &&
    (outcome === undefined || outcome === "rejected" || outcome === "not_configured")
  );
}

function failedExecutorExceptionResult(input: ToolExecutionInput, started: number, error: unknown): ToolExecutionResult {
  const message = error instanceof Error ? error.message : String(error);
  const mem0Failure = input.tool.name === "hub.offload_memory_to_mem0" && error instanceof Mem0ProviderError ? error : undefined;
  const timedOut = mem0Failure ? mem0Failure.reason === "timeout" : message.includes("timed out");
  const outcome = timedOut ? "timed_out" : "adapter_failed";
  return {
    outcome,
    error: message,
    durationMs: Date.now() - started,
    executorBackend: input.executorBackend,
    provider: input.tool.provider,
    metadata: {
      executorOutcome: outcome,
      executorException: true,
      ...(mem0Failure ? { providerFailure: {
        reason: mem0Failure.reason,
        code: mem0Failure.code,
        delivery: mem0Failure.delivery,
        eventId: mem0Failure.eventId,
        storageConfirmed: false,
        // Single source of truth: the error itself owns the retry policy (mem0-host.ts). The router
        // copies these two fields into the agent-visible failure output and the MCP envelope honours
        // them (tightening only), so receipt, invoke envelope and search diagnostic agree.
        retryable: mem0Failure.retryable,
        doNotRetrySameRoute: mem0Failure.doNotRetrySameRoute
      } } : {})
    }
  };
}

export async function executeGovernedTool(input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "tool.executor.backend",
    metadata: { toolName: input.tool.name, provider: input.tool.provider, backend: input.executorBackend }
  });
  try {
  const started = Date.now();
  try {
    if (input.tool.provider === "native" && input.executorBackend === "direct") {
      let output: unknown;
      try {
        output = await executeNative(input);
      } catch (error) {
        if (input.tool.name === "hub.offload_memory_to_mem0" && error instanceof Mem0ProviderError) {
          return failedExecutorExceptionResult(input, started, error);
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          outcome: "adapter_failed",
          error: message,
          durationMs: Date.now() - started,
          executorBackend: input.executorBackend,
          provider: input.tool.provider,
          metadata: { executorOutcome: "adapter_failed" }
        };
      }
      if (output !== undefined) {
        if (isDefinitiveNativeNoEffect(output)) {
          const noEffectOutcome = output.outcome ?? "rejected";
          return {
            outcome: noEffectOutcome,
            output: output.output,
            error: output.code,
            durationMs: Date.now() - started,
            executorBackend: input.executorBackend,
            provider: input.tool.provider,
            metadata: { executorOutcome: noEffectOutcome, rejectionCode: output.code }
          };
        }
        return {
          outcome: "executed",
          output,
          durationMs: Date.now() - started,
          executorBackend: input.executorBackend,
          provider: input.tool.provider,
          metadata: { executorOutcome: "executed" }
        };
      }
      return {
        outcome: "not_configured",
        error: `No native executor is registered for ${input.tool.name}.`,
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: { executorOutcome: "not_configured" }
      };
    }

    if (
      input.executorBackend === "local-mcp" &&
      (input.tool.provider === "mcp" || hasMcpConnectionRoute(input.tool))
    ) {
      return await executeLocalMcp(input);
    }

    if (input.tool.provider === "composio" || input.executorBackend === "composio") {
      return await executeComposioBoundary(input);
    }

    if (input.executorBackend === "host-command") {
      if (!input.normalizedHostCommand || input.hostCommandRuntimeAvailable !== true) {
        return {
          outcome: "not_configured",
          error: "Host command ticket candidate is missing its canonical descriptor.",
          durationMs: Date.now() - started,
          executorBackend: input.executorBackend,
          provider: input.tool.provider,
          metadata: { executorOutcome: "not_configured", hostCommand: true }
        };
      }
      const safeEnvelope = hostCommandSafeEnvelopeV0(input.normalizedHostCommand);
      return {
        outcome: "host_execution_ticket",
        durationMs: Date.now() - started,
        executorBackend: input.executorBackend,
        provider: input.tool.provider,
        metadata: {
          executorOutcome: "host_execution_ticket",
          hostCommand: true,
          resolverId: safeEnvelope.resolverId,
          descriptorHash: safeEnvelope.descriptorHash
        }
      };
    }

    return {
      outcome: "feature_flag_disabled",
      error: `${input.executorBackend} execution is not enabled in this Serai build.`,
      durationMs: Date.now() - started,
      executorBackend: input.executorBackend,
      provider: input.tool.provider,
      metadata: { executorOutcome: "feature_flag_disabled" }
    };
  } catch (error) {
    return failedExecutorExceptionResult(input, started, error);
  }
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}
