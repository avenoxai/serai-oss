// Live external-memory (mem0) legs of context assembly and failure-precedent recall. Core stays
// passive: the host injects the actual network fetch (`fetchHits`) and, for context, an optional
// local-vector scorer factory; this module owns only the safety gates, the merge-through-the-ACL
// step, and the retrieval-arm selection. The context live search runs for the latency-sensitive
// live-search purposes (boot + reanchor — ctx-audit-v1 P2c), skipping every other purpose.
import { evaluateHookEvent, isFailurePostToolEvent, type HookEvaluationOptions } from "./harness.js";
import { Mem0ProviderError, mem0ProviderFailureReason } from "./mem0-host.js";
import { externalMemoryLiveSearchPurposes } from "./context/purpose.js";
import { buildMem0MemorySearchRequest, memoryModeUsesMem0, mergeMem0SearchHits, type Mem0SearchHit, type Mem0ProviderRequest } from "./mem0.js";
import { retrieveForContext, retrieveForContextWithVectors, type RetrievalResult, type SemanticVectorScorerFactory } from "./retrieval.js";
import { knobNumber } from "./tuning/index.js";
import { currentLatencyTracer } from "./latency/index.js";
import { getDatasetHydrationDiagnostics, setDatasetHydrationDiagnostics } from "./store/hydration.js";
import { redactDiagnosticsText } from "./diagnostics-redaction.js";
import type { BenchTraceCollector } from "./bench-trace/types.js";
import type { ContextBundleInput, HookEvaluation, HookEvaluationInput, HubDataset, MemoryMode, MemoryProviderConnection, RetrievalBudgetInput } from "./types.js";

export type ExternalMemoryDiagnostic =
  | { enabled: false; status: "disabled" }
  | { enabled: true; status: "skipped"; reason: "non-boot-purpose" | "memory-mode-wiki" | "missing-actor" | "missing-connection" | "missing-credential" }
  | { enabled: true; status: "executed"; requested: number; received: number; merged: number }
  | { enabled: true; status: "degraded"; reason: string };

export interface RetrieveWithMem0LiveSearchInput {
  dataset: HubDataset;
  contextInput: ContextBundleInput & { framePurpose?: string };
  connection?: MemoryProviderConnection;
  credentialAvailable?: boolean;
  enabled?: boolean;
  memoryMode?: MemoryMode;
  // P3 (ADR adr-local-first-hook-sync-v1 §4.3): the host's local vector cache scorer factory.
  // When present, retrieval ranks with cosine over mirrored vectors (degrading per-record to
  // lexical for un-mirrored records); when absent, retrieval is the lexical engine unchanged.
  // Injected so core stays passive — the host owns the cache read + query embed; this module
  // only chooses which engine entry to call.
  buildSemanticScorer?: SemanticVectorScorerFactory;
  fetchHits: (request: Mem0ProviderRequest) => Promise<Mem0SearchHit[]>;
  now?: Date;
  /** Decision-local collector owned by the host invocation. */
  collector?: BenchTraceCollector;
}

function attachExternalMemoryDiagnostic(result: RetrievalResult, diagnostic: ExternalMemoryDiagnostic): RetrievalResult {
  return {
    ...result,
    receipt: {
      ...result.receipt,
      metadata: {
        ...(result.receipt.metadata ?? {}),
        externalMemory: diagnostic
      }
    },
    summary: {
      ...result.summary,
      // Typed on ContextRetrievalSummary since ctx-v3 T4 — flows into bundle.retrieval and,
      // when status is "degraded", surfaces as frame diagnostics.externalMemoryPending.
      externalMemory: diagnostic
    }
  };
}

function externalMemoryLimit(input: ContextBundleInput): number {
  const budget = input.budget && typeof input.budget === "object" ? input.budget as RetrievalBudgetInput : undefined;
  const limit = knobNumber("mem0.defaultSearchLimit");
  return Math.max(1, Math.min(limit, budget?.maxItems ?? limit));
}

/** Copy only the collections mutated while transient mem0 search hits are merged. */
function copyDatasetForMem0Merge(dataset: HubDataset): HubDataset {
  const copy: HubDataset = {
    ...dataset,
    memories: [...(dataset.memories ?? [])],
    resourceMarkings: [...(dataset.resourceMarkings ?? [])]
  };
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (diagnostics) setDatasetHydrationDiagnostics(copy, diagnostics);
  return copy;
}

export async function retrieveForContextWithMem0LiveSearch(input: RetrieveWithMem0LiveSearchInput): Promise<RetrievalResult> {
  const now = input.now ?? new Date();
  const buildSemanticScorer = input.buildSemanticScorer;
  // P3: when the host supplies a vector scorer factory, every retrieval — the mem0-merged dataset
  // AND every skip/degrade fallback — ranks through the local-vector arm; without it, the lexical
  // engine runs unchanged. retrieveForContextWithVectors itself degrades to lexical when the
  // factory yields no scorer (cold/stale cache, query embed unavailable), so the frame is always served.
  const runRetrieval = (dataset: HubDataset): Promise<RetrievalResult> =>
    buildSemanticScorer
      ? retrieveForContextWithVectors(dataset, input.contextInput, buildSemanticScorer, now, input.collector)
      : Promise.resolve(retrieveForContext(dataset, input.contextInput, now, input.collector));
  const baseRetrieval = () => runRetrieval(input.dataset);
  if (input.enabled === false) return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: false, status: "disabled" });
  if (!memoryModeUsesMem0(input.memoryMode ?? "mem0")) {
    return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: true, status: "skipped", reason: "memory-mode-wiki" });
  }
  // ctx-audit-v1 P2c: live search runs for the latency-sensitive live-search purposes
  // (boot AND reanchor), not boot alone — reanchor re-grounds a running agent and benefits from
  // fresh external recall just like the first turn. The skipped-reason literal stays
  // "non-boot-purpose" for wire/diagnostic compatibility (it is a typed union consumed by frame
  // diagnostics + receipts); it now means "purpose outside the live-search set".
  if (!(typeof input.contextInput.framePurpose === "string" && externalMemoryLiveSearchPurposes.has(input.contextInput.framePurpose))) {
    return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: true, status: "skipped", reason: "non-boot-purpose" });
  }
  if (!input.contextInput.actorId) {
    return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: true, status: "skipped", reason: "missing-actor" });
  }
  if (!input.connection) {
    return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: true, status: "skipped", reason: "missing-connection" });
  }
  if (!input.connection.credentialRef || input.credentialAvailable !== true) {
    return attachExternalMemoryDiagnostic(await baseRetrieval(), { enabled: true, status: "skipped", reason: "missing-credential" });
  }

  let latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "memory.external-search",
    metadata: { purpose: "context", enabled: true, hasConnection: true }
  });
  try {
    const request = buildMem0MemorySearchRequest({
      connection: input.connection,
      workspaceId: input.contextInput.workspaceId,
      projectId: input.contextInput.projectId,
      actorId: input.contextInput.actorId,
      query: input.contextInput.taskHint ?? input.contextInput.task ?? input.contextInput.eventName ?? "workspace context",
      // No caller-filter seam here: the context path has no producer for one (the governed
      // narrowing seam lives on the MCP search tool, which IS wired). buildMem0MemorySearchRequest
      // computes the bound entity filters itself, so the request shape is unchanged.
      limit: externalMemoryLimit(input.contextInput)
    });
    const hits = await input.fetchHits(request);
    const workingDataset = copyDatasetForMem0Merge(input.dataset);
    const added = mergeMem0SearchHits(workingDataset, {
      workspaceId: input.contextInput.workspaceId,
      projectId: input.contextInput.projectId,
      actorId: input.contextInput.actorId,
      hits,
      now: now.toISOString()
    });
    const diagnostic: ExternalMemoryDiagnostic = {
      enabled: true,
      status: "executed",
      requested: Number(request.body?.top_k ?? 0),
      received: hits.length,
      merged: added.length
    };
    latencySpan?.end("ok", diagnostic);
    latencySpan = undefined;
    return attachExternalMemoryDiagnostic(
      await runRetrieval(workingDataset),
      diagnostic
    );
  } catch (error) {
    // Legacy context hosts use AbortError for their own deadline; new host adapters carry
    // an explicit Mem0ProviderError so caller cancellation is no longer confused with that deadline.
    const reason = error instanceof Mem0ProviderError ? error.reason : error instanceof Error && error.name === "AbortError"
      ? "timeout"
      : mem0ProviderFailureReason(error);
    latencySpan?.end("error", { reason });
    return attachExternalMemoryDiagnostic(await baseRetrieval(), {
      enabled: true,
      status: "degraded",
      reason
    });
  } finally {
    latencySpan?.end();
  }
}

// P6 semantic leg: the in-process failure-precedent recall is token-overlap over the local
// dataset, so a paraphrased lesson stored in mem0 never surfaces. This wrapper mirrors the
// boot live-search pattern at the failure moment ONLY (failures are rare — never the hot
// PreToolUse allow path): the host fetches semantically-matched anti-pattern hits, they merge
// into a cloned dataset, and the unchanged evaluateHookEvent P6 path surfaces them inside the
// same capped "this failed before" block. Fail-open: any miss or error degrades to the plain
// local evaluation. The external query carries toolName + task only — never raw toolOutput,
// which may hold secrets and must not leave the host.

export type ExternalAntiPatternDiagnostic =
  | { enabled: false; status: "disabled" }
  | { enabled: true; status: "skipped"; reason: "not-failure-event" | "missing-tool" | "missing-actor" | "missing-connection" | "missing-credential" }
  | { enabled: true; status: "executed"; requested: number; received: number; merged: number }
  | { enabled: true; status: "degraded"; reason: string };

export interface EvaluateHookWithMem0FailureSearchInput {
  dataset: HubDataset;
  hookInput: HookEvaluationInput;
  connection?: MemoryProviderConnection;
  credentialAvailable?: boolean;
  enabled?: boolean;
  fetchHits: (request: Mem0ProviderRequest) => Promise<Mem0SearchHit[]>;
  now?: Date;
  /** Forwarded to every inner evaluateHookEvent call (bench-trace capture rides here). */
  options?: HookEvaluationOptions;
}

function attachAntiPatternDiagnostic(evaluation: HookEvaluation, diagnostic: ExternalAntiPatternDiagnostic): HookEvaluation {
  return {
    ...evaluation,
    event: {
      ...evaluation.event,
      metadata: { ...(evaluation.event.metadata ?? {}), externalAntiPatterns: diagnostic }
    }
  };
}

export async function evaluateHookEventWithMem0FailureSearch(input: EvaluateHookWithMem0FailureSearchInput): Promise<HookEvaluation> {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "memory.failure-search",
    metadata: { purpose: "hook-failure", enabled: input.enabled !== false, hasConnection: Boolean(input.connection) }
  });
  try {
  const now = input.now ?? new Date();
  const baseEvaluation = () => evaluateHookEvent(input.dataset, input.hookInput, input.options);
  if (input.enabled === false) return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: false, status: "disabled" });
  if (!isFailurePostToolEvent(input.hookInput)) {
    return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: true, status: "skipped", reason: "not-failure-event" });
  }
  if (!input.hookInput.toolName) {
    return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: true, status: "skipped", reason: "missing-tool" });
  }
  if (!input.hookInput.actorId) {
    return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: true, status: "skipped", reason: "missing-actor" });
  }
  if (!input.connection) {
    return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: true, status: "skipped", reason: "missing-connection" });
  }
  if (!input.connection.credentialRef || input.credentialAvailable !== true) {
    return attachAntiPatternDiagnostic(baseEvaluation(), { enabled: true, status: "skipped", reason: "missing-credential" });
  }

  try {
    const request = buildMem0MemorySearchRequest({
      connection: input.connection,
      workspaceId: input.hookInput.workspaceId,
      projectId: input.hookInput.projectId,
      actorId: input.hookInput.actorId,
      query: [input.hookInput.toolName, input.hookInput.task, "failure anti-pattern lesson"].filter(Boolean).join(" "),
      limit: knobNumber("mem0.failureSearchLimit")
    });
    const hits = await input.fetchHits(request);
    const workingDataset = copyDatasetForMem0Merge(input.dataset);
    const added = mergeMem0SearchHits(workingDataset, {
      workspaceId: input.hookInput.workspaceId,
      projectId: input.hookInput.projectId,
      actorId: input.hookInput.actorId,
      hits,
      now: now.toISOString()
    });
    return attachAntiPatternDiagnostic(
      evaluateHookEvent(workingDataset, input.hookInput, input.options),
      { enabled: true, status: "executed", requested: Number(request.body?.top_k ?? 0), received: hits.length, merged: added.length }
    );
  } catch (error) {
    return attachAntiPatternDiagnostic(baseEvaluation(), {
      enabled: true,
      status: "degraded",
      reason: error instanceof Mem0ProviderError ? error.reason : error instanceof Error && error.name === "AbortError" ? "timeout" : mem0ProviderFailureReason(error)
    });
  }
  } catch (error) {
    latencySpan?.end("error", { error: redactDiagnosticsText(error instanceof Error ? error.message : String(error)) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}
