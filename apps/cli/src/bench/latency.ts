// The bench-latency scenario suite behind `hub bench-latency-run` (A-CLI-06): synthetic scenarios
// (fabricated mem0 hits, a vector cache written to tmpdir), their capture, and the run report. The
// per-command production latency / bench-trace telemetry lives in ./latency-telemetry.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeterministicEmbeddingProvider,
  buildRetrievalDocumentEmbeddingRequest,
  buildContextBundle,
  buildContextFrameFromBundle,
  buildLatencyAggregates,
  createLatencyTracer,
  evaluateHookEvent,
  evaluateHookEventFromBundle,
  hydrationSectionsForCliCommand,
  invokeToolThroughHub,
  retrievalEmbeddingInputHash,
  retrieveForContext,
  retrieveForContextWithMem0LiveSearch,
  runWithLatencyTracer,
  type AgentSurface,
  type HubTuning,
  type MemoryProviderConnection,
  type LatencyReport,
  type LatencySpanRecord,
  type SearchableRecord,
  type WorkspaceTuningStore,
  writeEmbeddingCache
} from "@serai/core";
import { resolveBenchRunTuning } from "./l2-arm-tuning.js";
import type { ContextFramePurposeFlag } from "../cli-enums.js";
import {
  DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS,
  buildLocalVectorScorerFactory
} from "../embedding-rank.js";
import { embeddingCacheHeaderForProvider } from "../embedding-sync.js";
import {
  flushRuntimeStore,
  hydrateRuntimeStore,
  runtimeStore
} from "../runtime-store.js";

export type LatencyBenchScenarioInput = {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  runId: string;
  suite: string;
  rep: number;
  codeVersion: string;
  tuning?: HubTuning;
};

type LatencyBenchScenario = {
  name: string;
  description: string;
  run(input: LatencyBenchScenarioInput): Promise<void> | void;
};

export type LatencyBenchScenarioPayload = {
  name: string;
  description: string;
  rep: number;
  status: "ok" | "error";
  traceId?: string;
  spanCount: number;
  totalMs: number;
  telemetryOverheadMs: number;
  topSpan?: {
    unitKind: string;
    unitName: string;
    durationMs: number;
    selfMs: number;
  };
  error?: string;
};

export async function resolveLatencyBenchScenarioTuning(
  store: WorkspaceTuningStore,
  workspaceId: string,
  tuning?: HubTuning
): Promise<HubTuning> {
  return tuning ?? (await resolveBenchRunTuning(store, workspaceId)).tuning;
}

export function codeVersionFromLatencySpans(spans: readonly Partial<Pick<LatencySpanRecord, "codeVersion">>[]): string {
  const versions = new Set<string>();
  for (const span of spans) {
    const codeVersion = typeof span.codeVersion === "string" ? span.codeVersion.trim() : "";
    if (codeVersion) versions.add(codeVersion);
  }
  if (versions.size === 1) return [...versions][0]!;
  if (versions.size > 1) return "mixed";
  return "dev";
}

function latencyBenchContextInput(input: Pick<LatencyBenchScenarioInput, "workspaceId" | "projectId" | "actorId" | "surface" | "tuning">) {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    task: "Fixed latency benchmark: context, hooks, tool routing, approvals, and storage.",
    taskHint: "latency benchmark hooks tools context retrieval approval flow store",
    sessionIntent: "latency benchmark",
    lifecycle: "session-start",
    framePurpose: "boot" as ContextFramePurposeFlag,
    forceRefresh: true,
    limit: 8,
    collectionLimits: {
      documents: 4,
      memories: 4,
      facts: 4,
      skills: 4,
      tools: 8,
      approvals: 4,
      receipts: 4
    },
    ...(input.tuning ? { tuning: input.tuning } : {})
  } satisfies Parameters<typeof buildContextBundle>[1] & { framePurpose: ContextFramePurposeFlag };
}

function latencyBenchMem0Connection(input: Pick<LatencyBenchScenarioInput, "workspaceId" | "projectId" | "actorId" | "surface">): MemoryProviderConnection {
  return {
    id: "mem0_latency_bench",
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    provider: "mem0",
    actorId: input.actorId,
    ownerId: input.actorId,
    agentCaller: input.surface,
    credentialRef: `vault://mem0/${input.workspaceId}/${input.actorId}`,
    keyPreview: "mem0_...bench",
    status: "owner-claimed",
    claimCommand: "mem0 init --agent --agent-caller bench --json",
    createdAt: "2026-06-29T00:00:00.000Z",
    updatedAt: "2026-06-29T00:00:00.000Z",
    metadata: { source: "bench-latency-run" }
  };
}

async function writeLatencyBenchVectorCache(input: Pick<LatencyBenchScenarioInput, "workspaceId" | "projectId"> & { now: Date }): Promise<{
  cacheDir: string;
  memoryId: string;
  cleanup: () => void;
}> {
  const cacheDir = mkdtempSync(join(tmpdir(), "serai-latency-vector-cache-"));
  const provider = new DeterministicEmbeddingProvider();
  const header = embeddingCacheHeaderForProvider(provider);
  const memoryId = "memory_latency_vector_cache_pin";
  const record: SearchableRecord = {
    id: `retr_memory_${memoryId}`,
    resourceKind: "memory",
    resourceId: memoryId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: "project",
    sourceKind: "memories",
    sourceId: memoryId,
    title: "bench.vector-cache: host scorer sentinel",
    content: "HOST_VECTOR_CACHE_SENTINEL: preserve mirrored local vector cache retrieval in boot ranking.",
    createdAt: input.now.toISOString(),
    scopePath: "bench.vector-cache",
    semanticPath: "host scorer sentinel",
    metadata: { provider: "mem0-narrow-memory-only", confidence: 0.99 }
  };
  const request = buildRetrievalDocumentEmbeddingRequest(record);
  const hash = retrievalEmbeddingInputHash(request, provider.name, provider.defaultModel);
  const embedded = await provider.embed(request);
  writeEmbeddingCache(cacheDir, { ...header, syncedAt: input.now.toISOString(), vectors: { [hash]: embedded.vector } });
  return {
    cacheDir,
    memoryId,
    cleanup: () => rmSync(cacheDir, { recursive: true, force: true })
  };
}

export function standardLatencyBenchScenarios(): LatencyBenchScenario[] {
  return [
    {
      name: "store.hydrate-flush",
      description: "Refreshes and flushes the runtime store using the same host wrappers as normal CLI requests.",
      async run(input) {
        await hydrateRuntimeStore(
          { workspaceId: input.workspaceId, projectId: input.projectId },
          { sections: hydrationSectionsForCliCommand("context-frame", {}) }
        );
        await flushRuntimeStore();
      }
    },
    {
      name: "context.bundle-frame",
      description: "Builds a scoped context bundle and compiles the frame from that bundle.",
      run(input) {
        const bundle = buildContextBundle(runtimeStore.snapshot(), latencyBenchContextInput(input));
        buildContextFrameFromBundle(bundle, {
          include: ["tools", "memories", "facts", "skills", "receipts", "goals"],
          framePurpose: "boot",
          maxFrameTokens: 4_000,
          ...(input.tuning ? { tuning: input.tuning } : {})
        } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeFlag });
      }
    },
    {
      name: "retrieval.local",
      description: "Runs the deterministic in-memory retrieval engine directly.",
      run(input) {
        retrieveForContext(runtimeStore.snapshot(), latencyBenchContextInput(input));
      }
    },
    {
      name: "retrieval.mem0-vector-boot",
      description: "Deterministically exercises boot external-memory merge plus local-vector ranking with a fake mem0 hit and injected scorer.",
      async run(input) {
        const contextInput = {
          ...latencyBenchContextInput(input),
          task: "external memory vector boot benchmark sentinel",
          taskHint: "latency mem0 vector boot sentinel",
          budget: { tier: "custom" as const, maxItems: 24, maxTokens: 8_000, perSourceSoftCap: 8 },
          framePurpose: "boot" as ContextFramePurposeFlag
        };
        const result = await retrieveForContextWithMem0LiveSearch({
          dataset: runtimeStore.snapshot(),
          contextInput,
          connection: latencyBenchMem0Connection(input),
          credentialAvailable: true,
          buildSemanticScorer: async () => (record) => record.sourceId === "retr_mem0_latency_boot_pin" ? 1 : undefined,
          fetchHits: async () => [
            {
              id: "latency_boot_pin",
              memory: "LATENCY_MEM0_VECTOR_BOOT_SENTINEL: preserve useful provider recall while ranking through local vector cache.",
              score: 0.99,
              metadata: {
                workspaceId: input.workspaceId,
                projectId: input.projectId,
                actorId: input.actorId,
                namespace: "bench.fact",
                subject: "latency mem0 vector boot sentinel"
              }
            }
          ],
          now: new Date("2026-06-29T00:00:00.000Z")
        });
        const externalMemory = (result.summary as { externalMemory?: { status?: string; merged?: number } }).externalMemory;
        if (externalMemory?.status !== "executed" || externalMemory.merged !== 1) {
          throw new Error(`mem0/vector bench expected executed external memory merge, got ${JSON.stringify(externalMemory)}`);
        }
        if (result.summary.execution.arm !== "local_vector_cache" || result.summary.execution.degraded) {
          throw new Error(`mem0/vector bench expected non-degraded local vector arm, got ${JSON.stringify(result.summary.execution)}`);
        }
        if (!result.items.some((item) => item.sourceId === "retr_mem0_latency_boot_pin")) {
          throw new Error("mem0/vector bench sentinel was not present in boot retrieval results");
        }
      }
    },
    {
      name: "retrieval.host-vector-cache-boot",
      description: "Exercises boot retrieval through the real host local-vector cache scorer with deterministic cached embeddings.",
      async run(input) {
        const now = new Date("2026-06-29T00:00:00.000Z");
        const cache = await writeLatencyBenchVectorCache({ workspaceId: input.workspaceId, projectId: input.projectId, now });
        try {
          const dataset = runtimeStore.snapshot();
          dataset.memories.push({
            id: cache.memoryId,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            scope: "project",
            namespace: "bench.vector-cache",
            subject: "host scorer sentinel",
            content: "HOST_VECTOR_CACHE_SENTINEL: preserve mirrored local vector cache retrieval in boot ranking.",
            source: "agent",
            confidence: 0.99,
            createdAt: now.toISOString()
          });
          dataset.memories.push({
            id: "memory_latency_vector_cache_noise",
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            scope: "project",
            namespace: "bench.vector-cache",
            subject: "lexical noise",
            content: "host scorer boot ranking cache cache cache noise",
            source: "agent",
            confidence: 0.9,
            createdAt: now.toISOString()
          });
          const contextInput = {
            ...latencyBenchContextInput(input),
            task: "host scorer boot ranking cache",
            taskHint: "host local vector cache scorer sentinel",
            budget: { tier: "custom" as const, maxItems: 24, maxTokens: 8_000, perSourceSoftCap: 8 },
            framePurpose: "boot" as ContextFramePurposeFlag
          };
          const provider = new DeterministicEmbeddingProvider();
          const result = await retrieveForContextWithMem0LiveSearch({
            dataset,
            contextInput,
            connection: latencyBenchMem0Connection(input),
            credentialAvailable: true,
            buildSemanticScorer: buildLocalVectorScorerFactory({
              cacheDir: cache.cacheDir,
              provider,
              now,
              maxAgeMs: DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS
            }),
            fetchHits: async () => [],
            now
          });
          const externalMemory = (result.summary as { externalMemory?: { status?: string } }).externalMemory;
          if (externalMemory?.status !== "executed") {
            throw new Error(`host-vector bench expected executed external memory path, got ${JSON.stringify(externalMemory)}`);
          }
          if (result.summary.execution.arm !== "local_vector_cache" || result.summary.execution.degraded) {
            throw new Error(`host-vector bench expected non-degraded local vector arm, got ${JSON.stringify(result.summary.execution)}`);
          }
          if (!result.items.some((item) => item.sourceId === cache.memoryId)) {
            throw new Error("host-vector bench sentinel was not present in boot retrieval results");
          }
        } finally {
          cache.cleanup();
        }
      }
    },
    {
      name: "hook.session-start",
      description: "Evaluates SessionStart through the optimized bundle-reuse hook path.",
      run(input) {
        const bundle = buildContextBundle(runtimeStore.snapshot(), latencyBenchContextInput(input));
        evaluateHookEventFromBundle(runtimeStore.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          eventName: "SessionStart",
          task: "Fixed latency benchmark: SessionStart"
        }, bundle);
      }
    },
    {
      name: "hook.pretool-allow",
      description: "Evaluates a read-tool PreToolUse decision that should allow.",
      run(input) {
        evaluateHookEvent(runtimeStore.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          eventName: "PreToolUse",
          toolName: "hub.get_context",
          toolInput: { task: "latency benchmark allow path" }
        });
      }
    },
    {
      name: "hook.pretool-needs-approval",
      description: "Evaluates a write-tool PreToolUse decision that should request approval.",
      run(input) {
        evaluateHookEvent(runtimeStore.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          eventName: "PreToolUse",
          toolName: "github.push_branch",
          toolInput: { repo: "serai", branch: "main" }
        });
      }
    },
    {
      name: "hook.posttool-record",
      description: "Evaluates PostToolUse receipt-recording logic for an executed read tool.",
      run(input) {
        evaluateHookEvent(runtimeStore.snapshot(), {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          eventName: "PostToolUse",
          toolName: "hub.get_context",
          toolOutput: { ok: true, benchmark: "latency" }
        });
      }
    },
    {
      name: "tool.invoke-read",
      description: "Invokes the native read tool through governed tool routing and execution.",
      async run(input) {
        await invokeToolThroughHub({
          store: runtimeStore,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          toolName: "hub.get_context",
          toolInput: { task: "latency benchmark read invocation", forceRefresh: true },
          idempotencyKey: `${input.runId}:tool-read:r${input.rep}`,
          enrichment: false
        });
      }
    },
    {
      name: "tool.invoke-gated-write",
      description: "Invokes a gated write tool far enough to exercise policy and approval planning, without executing the side effect.",
      async run(input) {
        await invokeToolThroughHub({
          store: runtimeStore,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.runId,
          toolName: "github.push_branch",
          toolInput: { repo: "serai", branch: "main" },
          idempotencyKey: `${input.runId}:tool-gated-write:r${input.rep}`,
          enrichment: false
        });
      }
    }
  ];
}

export function warmStandardLatencyBenchSuite(input: LatencyBenchScenarioInput): void {
  const contextInput = latencyBenchContextInput(input);
  const snapshot = runtimeStore.snapshot();
  const bundle = buildContextBundle(snapshot, contextInput);
  buildContextFrameFromBundle(bundle, {
    include: ["tools", "memories", "facts", "skills", "receipts", "goals"],
    framePurpose: "boot",
    maxFrameTokens: 4_000,
    ...(input.tuning ? { tuning: input.tuning } : {})
  } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeFlag });
  retrieveForContext(snapshot, contextInput);
}

export async function captureLatencyBenchScenario(
  input: LatencyBenchScenarioInput,
  scenario: LatencyBenchScenario
): Promise<{ payload: LatencyBenchScenarioPayload; spans: LatencySpanRecord[] }> {
  const tracer = createLatencyTracer({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.runId,
    requestId: scenario.name,
    unitKind: "benchmark",
    unitName: `bench-latency.${scenario.name}`,
    metadata: { suite: input.suite, rep: input.rep, runId: input.runId },
    sampleRate: 1,
    random: () => 0,
    codeVersion: input.codeVersion
  });
  let status: "ok" | "error" = "ok";
  let errorMessage: string | undefined;
  try {
    const tuning = await resolveLatencyBenchScenarioTuning(runtimeStore, input.workspaceId, input.tuning);
    await runWithLatencyTracer(tracer, () => scenario.run({ ...input, tuning }));
  } catch (error) {
    status = "error";
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  tracer?.finish(status, {
    scenario: scenario.name,
    rep: input.rep,
    ...(errorMessage ? { error: errorMessage } : {})
  });
  const spans = tracer?.drain() ?? [];
  const report = buildLatencyBenchRunReport(input.runId, spans);
  const topSpan = report.spans.find((span) => span.unitKind !== "benchmark" && span.unitKind !== "telemetry") ?? report.spans[0];
  return {
    payload: {
      name: scenario.name,
      description: scenario.description,
      rep: input.rep,
      status,
      ...(tracer?.traceId ? { traceId: tracer.traceId } : {}),
      spanCount: spans.length,
      totalMs: report.totalMs,
      telemetryOverheadMs: report.telemetryOverheadMs,
      ...(topSpan
        ? {
            topSpan: {
              unitKind: topSpan.unitKind,
              unitName: topSpan.unitName,
              durationMs: topSpan.durationMs,
              selfMs: topSpan.selfMs
            }
          }
        : {}),
      ...(errorMessage ? { error: errorMessage } : {})
    },
    spans
  };
}

function roundLatencyMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function buildLatencyBenchRunReport(runId: string, spans: readonly LatencySpanRecord[]): LatencyReport {
  const sorted = [...spans].sort((left, right) => right.durationMs - left.durationMs || left.id.localeCompare(right.id));
  const children = new Map<string, LatencySpanRecord[]>();
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
  }
  const rootBenchmarkSpans = spans.filter((span) => !span.parentSpanId && span.unitKind === "benchmark");
  const totalMs = rootBenchmarkSpans.length > 0
    ? rootBenchmarkSpans.reduce((sum, span) => sum + span.durationMs, 0)
    : spans.reduce((max, span) => Math.max(max, span.startOffsetMs + span.durationMs), 0);
  const telemetryOverheadMs = spans
    .filter((span) => span.unitKind === "telemetry" && span.unitName === "latency.collector.overhead")
    .reduce((sum, span) => sum + span.durationMs, 0);
  return {
    sessionRef: runId,
    totalMs: roundLatencyMs(totalMs),
    spans: sorted.map((span) => {
      const childMs = (children.get(span.id) ?? []).reduce((sum, child) => sum + child.durationMs, 0);
      return {
        spanId: span.id,
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
        unitKind: span.unitKind,
        unitName: span.unitName,
        durationMs: roundLatencyMs(span.durationMs),
        selfMs: roundLatencyMs(Math.max(0, span.durationMs - childMs)),
        percentOfTrace: totalMs > 0 ? roundLatencyMs((span.durationMs / totalMs) * 100) : 0,
        status: span.status,
        ...(span.metadata ? { metadata: span.metadata } : {})
      };
    }),
    aggregates: buildLatencyAggregates(spans),
    telemetryOverheadMs: roundLatencyMs(telemetryOverheadMs)
  };
}

export function assertBenchmarkSuite(value: unknown): "standard" | "frontend" | "full" {
  const suite = String(value ?? "standard");
  if (suite === "standard" || suite === "frontend" || suite === "full") return suite;
  throw new Error("bench-latency-run --suite must be one of: standard, frontend, full.");
}
