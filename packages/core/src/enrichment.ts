import { randomUUID } from "node:crypto";
import { redactThrownText } from "./diagnostics-redaction.js";
import { createReceipt, sha256 } from "./receipt.js";
import { latestResourceVersions, listResourceVersions } from "./versioning.js";
import type {
  AgentSurface,
  EnrichmentComponent,
  EnrichmentComponentStatus,
  HubDataset,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolEnrichmentBudget,
  ToolEnrichmentCacheRef,
  ToolEnrichmentFacet,
  ToolEnrichmentFeedback,
  ToolEnrichmentFeedbackVerdict,
  ToolEnrichmentOmission,
  ToolEnrichmentRequest,
  ToolEnrichmentUsedItem,
  ToolInvocationEnrichment,
  UUID
} from "./types.js";
import { MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK } from "./retrieval/usage.js";
import { parseToolEnrichmentRequest } from "./enrichment-request-validation.js";
import { defaultProviders, isDestructiveChain } from "./enrichment/facets.js";

export const toolEnrichmentFacets: ToolEnrichmentFacet[] = [
  "skill",
  "context",
  "prewarm",
  "checkpoint",
  "pattern",
  "approver",
  "tone",
  "provenance"
];

export const defaultToolEnrichmentBudget: ToolEnrichmentBudget = {
  mode: "standard",
  softLatencyMs: 1200,
  hardLatencyMs: 2500,
  contextTokenBudget: 1200,
  maxPrewarmTools: 2,
  paidPrewarmBudget: 0,
  allowPaidPrewarm: false
};

// Enrichment is an explicit opt-in, not invocation response-path work. This also lets the
// hydration router keep documents/retrieval/memory/skills/version state out of ordinary calls.
// Destructive tools retain their fail-closed checkpoint envelope in the governed router.
export const defaultToolEnrichmentMode: ToolEnrichmentBudget["mode"] = "off";

const modeBudgetDefaults: Record<ToolEnrichmentBudget["mode"], ToolEnrichmentBudget> = {
  off: {
    ...defaultToolEnrichmentBudget,
    mode: "off",
    softLatencyMs: 0,
    hardLatencyMs: 0,
    contextTokenBudget: 0,
    maxPrewarmTools: 0
  },
  lean: {
    ...defaultToolEnrichmentBudget,
    mode: "lean",
    softLatencyMs: 600,
    hardLatencyMs: 1200,
    contextTokenBudget: 600,
    maxPrewarmTools: 1
  },
  standard: defaultToolEnrichmentBudget,
  deep: {
    ...defaultToolEnrichmentBudget,
    mode: "deep",
    softLatencyMs: 1800,
    hardLatencyMs: 2500,
    contextTokenBudget: 2400,
    maxPrewarmTools: 4
  }
};

const facetCachePolicy: Record<ToolEnrichmentFacet, { ttlSeconds?: number; ttlScope?: "session" }> = {
  skill: { ttlSeconds: 600 },
  context: { ttlSeconds: 120 },
  prewarm: { ttlSeconds: 30 },
  checkpoint: {},
  pattern: { ttlSeconds: 600 },
  approver: { ttlSeconds: 300 },
  tone: { ttlScope: "session" },
  provenance: {}
};

type FacetBuildResult = {
  status?: "ready" | "skipped" | "omitted";
  reason: string;
  data?: unknown;
  omissions?: ToolEnrichmentOmission[];
};

/** Provider-authored diagnostics cross the same caller-visible boundary as thrown text. */
function redactFacetBuildDiagnostics(result: FacetBuildResult): FacetBuildResult {
  return {
    ...result,
    reason: redactThrownText(result.reason),
    omissions: result.omissions?.map((omission) => ({
      ...omission,
      message: redactThrownText(omission.message)
    }))
  };
}

// Providers may be synchronous (the in-memory defaults) or asynchronous (I/O-bound
// providers such as network embeddings, ADR 0015). Async providers receive an
// AbortSignal on the context that fires when the hard latency budget is exhausted, so
// in-flight work can be cancelled rather than abandoned.
export type ToolEnrichmentProvider = (
  context: ToolEnrichmentProviderContext
) => FacetBuildResult | Promise<FacetBuildResult>;

export type ToolEnrichmentProviders = Partial<Record<ToolEnrichmentFacet, ToolEnrichmentProvider>>;

export interface ToolEnrichmentProviderContext {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  tool?: ToolCatalogEntry;
  toolName: string;
  toolInput?: unknown;
  toolInputHash: string;
  request: ToolEnrichmentRequest;
  budget: ToolEnrichmentBudget;
  resourceVersionHead: string;
  now: Date;
  // Aborts when the hard latency budget is exhausted while this facet is still pending.
  // Async providers should pass it to fetch/AbortController so I/O cancels promptly.
  signal?: AbortSignal;
}

export interface BuildToolInvocationEnrichmentInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  tool?: ToolCatalogEntry;
  toolName: string;
  toolInput?: unknown;
  toolInputHash: string;
  request?: false | ToolEnrichmentRequest;
  providers?: ToolEnrichmentProviders;
  now?: Date;
}

type CachedFacet = {
  expiresAtMs?: number;
  component: EnrichmentComponent;
  omissions: ToolEnrichmentOmission[];
};

export const ENRICHMENT_FACET_CACHE_MAX_ENTRIES = 128;
const facetCache = new Map<string, CachedFacet>();

function pruneFacetCache(nowMs: number): void {
  for (const [key, cached] of facetCache) {
    if (cached.expiresAtMs && cached.expiresAtMs <= nowMs) facetCache.delete(key);
  }
  while (facetCache.size > ENRICHMENT_FACET_CACHE_MAX_ENTRIES) {
    const oldest = facetCache.keys().next().value;
    if (!oldest) break;
    facetCache.delete(oldest);
  }
}

export function clearEnrichmentFacetCache(): void {
  facetCache.clear();
}

export function getEnrichmentFacetCacheSize(): number {
  return facetCache.size;
}

function resolveBudget(request: ToolEnrichmentRequest = {}): ToolEnrichmentBudget {
  const mode = request.mode ?? defaultToolEnrichmentMode;
  const defaults = modeBudgetDefaults[mode];
  const maxPrewarmTools = request.maxPrewarmTools ?? defaults.maxPrewarmTools;
  const paidPrewarmBudget = request.paidPrewarmBudget ?? defaults.paidPrewarmBudget;
  return {
    mode,
    softLatencyMs: request.softLatencyMs ?? defaults.softLatencyMs,
    hardLatencyMs: request.hardLatencyMs ?? defaults.hardLatencyMs,
    contextTokenBudget: request.contextTokenBudget ?? defaults.contextTokenBudget,
    maxPrewarmTools: Math.max(0, maxPrewarmTools),
    paidPrewarmBudget: Math.max(0, paidPrewarmBudget),
    allowPaidPrewarm: request.allowPaidPrewarm ?? defaults.allowPaidPrewarm
  };
}

function scopedVersionsHead(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): string {
  const latest = latestResourceVersions(listResourceVersions(dataset, workspaceId, projectId));
  return sha256(
    latest.map((version) => ({
      resourceKind: version.resourceKind,
      resourceId: version.resourceId,
      version: version.version,
      contentHash: version.contentHash
    }))
  );
}

function baseCacheKey(input: ToolEnrichmentProviderContext): string {
  return sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    toolId: input.tool?.id,
    toolName: input.toolName,
    toolInputHash: input.toolInputHash,
    resourceVersionHead: input.resourceVersionHead,
    budget: input.budget,
    requestPolicy: {
      destructiveChain: input.request.destructiveChain,
      checkpointResourceKinds: input.request.checkpointResourceKinds
    }
  });
}

function cacheRef(facet: ToolEnrichmentFacet, key: string, resourceVersionHead: string, hit: boolean, now: Date): ToolEnrichmentCacheRef | undefined {
  const policy = facetCachePolicy[facet];
  if (!policy.ttlSeconds && !policy.ttlScope) return undefined;
  return {
    key,
    hit,
    ttlSeconds: policy.ttlSeconds,
    ttlScope: policy.ttlScope,
    expiresAt: policy.ttlSeconds ? new Date(now.getTime() + policy.ttlSeconds * 1000).toISOString() : undefined,
    resourceVersionHead
  };
}

function maybeCached(
  facet: ToolEnrichmentFacet,
  key: string,
  resourceVersionHead: string,
  now: Date
): { component: EnrichmentComponent; omissions: ToolEnrichmentOmission[] } | undefined {
  const cached = facetCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAtMs && cached.expiresAtMs <= now.getTime()) {
    facetCache.delete(key);
    return undefined;
  }
  return {
    component: {
      ...cached.component,
      status: "cached",
      cache: cacheRef(facet, key, resourceVersionHead, true, now)
    },
    omissions: cached.omissions.map((omission) => ({ ...omission }))
  };
}

function rememberFacet(
  facet: ToolEnrichmentFacet,
  key: string,
  component: EnrichmentComponent,
  omissions: ToolEnrichmentOmission[],
  now: Date
) {
  const policy = facetCachePolicy[facet];
  if (!policy.ttlSeconds && !policy.ttlScope) return;
  facetCache.set(key, {
    expiresAtMs: policy.ttlSeconds ? now.getTime() + policy.ttlSeconds * 1000 : undefined,
    component,
    omissions: omissions.map((omission) => ({ ...omission }))
  });
  pruneFacetCache(now.getTime());
}

function emptyComponents(reason: string): Record<ToolEnrichmentFacet, EnrichmentComponent> {
  return Object.fromEntries(
    toolEnrichmentFacets.map((facet) => [
      facet,
      {
        facet,
        status: "skipped",
        reason
      } satisfies EnrichmentComponent
    ])
  ) as Record<ToolEnrichmentFacet, EnrichmentComponent>;
}

// Text of a thrown provider value for an omission message and a facet reason. Both are returned
// to the caller inside the enrichment envelope, so the text is redacted (secret spans, absolute
// paths), collapsed to one line and capped. Always a string, converted at most once, never throws.
function toMessage(error: unknown): string {
  let raw: unknown;
  try {
    raw = error instanceof Error ? error.message : error;
    if (typeof raw !== "string") raw = String(raw);
  } catch {
    raw = undefined;
  }
  return redactThrownText(raw);
}

// Thrown when a still-pending facet provider is abandoned because the hard latency
// budget ran out. Treated like a `hard_latency_exceeded` omission (or a block when it
// guards a destructive checkpoint), exactly as the between-facet budget check is.
class EnrichmentDeadlineError extends Error {
  constructor(
    readonly facet: ToolEnrichmentFacet,
    readonly hardLatencyMs: number
  ) {
    super(`Hard enrichment latency budget of ${hardLatencyMs}ms was exceeded during ${facet}.`);
    this.name = "EnrichmentDeadlineError";
  }
}

function isThenable(value: unknown): value is Promise<FacetBuildResult> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

// Run a single facet provider under the remaining hard-latency budget. A synchronous
// provider runs inline and is returned without arming a timer — a CPU-bound sync provider
// blocks the single thread and cannot be preempted, so the deterministic between-facet
// check is its only enforcement. An asynchronous provider is raced against a wall-clock
// deadline: if the deadline wins, the provider's AbortSignal fires (cancelling in-flight
// I/O) and an EnrichmentDeadlineError rejects the race so the facet is abandoned.
async function runFacetProvider(
  provider: ToolEnrichmentProvider,
  context: ToolEnrichmentProviderContext,
  facet: ToolEnrichmentFacet,
  remainingMs: number,
  hardLatencyMs: number
): Promise<FacetBuildResult> {
  if (remainingMs <= 0) throw new EnrichmentDeadlineError(facet, hardLatencyMs);
  const controller = new AbortController();
  const pending = provider({ ...context, signal: controller.signal });
  if (!isThenable(pending)) return pending;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new EnrichmentDeadlineError(facet, hardLatencyMs));
        }, remainingMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function componentFromResult(
  facet: ToolEnrichmentFacet,
  result: FacetBuildResult,
  key: string,
  resourceVersionHead: string,
  now: Date
): EnrichmentComponent {
  return {
    facet,
    status: result.status ?? "ready",
    reason: result.reason,
    data: result.data,
    cache: cacheRef(facet, key, resourceVersionHead, false, now)
  };
}

export async function buildToolInvocationEnrichment(input: BuildToolInvocationEnrichmentInput): Promise<ToolInvocationEnrichment> {
  const parsedRequest = parseToolEnrichmentRequest(input.request);
  const now = input.now ?? new Date();
  pruneFacetCache(now.getTime());
  const startedAt = now.toISOString();
  const request = parsedRequest === false ? {} : (parsedRequest ?? {});
  const budget = resolveBudget(request);
  const traceId = randomUUID();
  // Even the OFF envelope used to compute scopedVersionsHead before returning, which silently
  // consulted the unselected versionLedger projection during phase one. Use a stable sentinel
  // for the no-enrichment path so OFF truly reads no phase-two facet.
  const resourceVersionHead =
    parsedRequest === false || budget.mode === "off"
      ? sha256({ enrichment: "off" })
      : scopedVersionsHead(input.dataset, input.workspaceId, input.projectId);
  const rootCacheKey = sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: input.tool?.name ?? input.toolName,
    toolInputHash: input.toolInputHash,
    resourceVersionHead
  });

  if (parsedRequest === false || budget.mode === "off") {
    const reason = parsedRequest === false
      ? "Enrichment explicitly disabled for this invocation."
      : "Enrichment mode is off for this invocation.";
    return {
      status: "skipped",
      mode: budget.mode,
      requested: false,
      traceId,
      budget,
      budgetReport: {
        softLatencyMs: budget.softLatencyMs,
        hardLatencyMs: budget.hardLatencyMs,
        elapsedMs: 0,
        softExceeded: false,
        hardExceeded: false
      },
      cache: { key: rootCacheKey, resourceVersionHead },
      omissions: [],
      components: emptyComponents(reason),
      trace: { startedAt, completedAt: startedAt, steps: [] }
    };
  }

  const context: ToolEnrichmentProviderContext = {
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    tool: input.tool,
    toolName: input.toolName,
    toolInput: input.toolInput,
    toolInputHash: input.toolInputHash,
    request,
    budget,
    resourceVersionHead,
    now
  };

  const omissions: ToolEnrichmentOmission[] = [];
  const steps: ToolInvocationEnrichment["trace"]["steps"] = [];
  const components = {} as Record<ToolEnrichmentFacet, EnrichmentComponent>;
  const baseKey = baseCacheKey(context);
  const loopStartedMs = Date.now();
  let exhaustedHardLatencyMs: number | undefined;
  // P1.B3 guard: when the hard latency budget is MODE-derived (lean default = 1200ms), the
  // fail-closed destructive checkpoint keeps at least the standard budget, so the envelope
  // diet can never convert enrichment timing into a spurious destructive-chain block. An
  // EXPLICIT request.hardLatencyMs override is honored verbatim — callers (and the latency
  // fail-closed tests) that pin a deadline get exactly that deadline.
  const checkpointHardLatencyMs = request.hardLatencyMs !== undefined
    ? budget.hardLatencyMs
    : Math.max(budget.hardLatencyMs, modeBudgetDefaults.standard.hardLatencyMs);

  function recordFacetFailure(
    facet: ToolEnrichmentFacet,
    code: ToolEnrichmentOmission["code"],
    message: string,
    destructiveCheckpoint: boolean,
    buildFailureDetails: (destructiveCheckpoint: boolean) => { reason: string; data?: unknown },
    stepStarted: number
  ): void {
    omissions.push({ facet, code, message, failOpen: !destructiveCheckpoint });
    // Preserve the omission if reading provider diagnostics or data throws.
    const { reason, ...details } = buildFailureDetails(destructiveCheckpoint);
    components[facet] = {
      facet,
      status: destructiveCheckpoint ? "blocked" : "omitted",
      reason,
      ...details
    };
    steps.push({ facet, status: components[facet].status, elapsedMs: Date.now() - stepStarted, cacheHit: false });
  }

  for (const facet of toolEnrichmentFacets) {
    const stepStarted = Date.now();
    const facetKey = `${facet}:${baseKey}`;
    const destructiveCheckpointFacet = facet === "checkpoint" && isDestructiveChain(context);
    const facetHardLatencyMs = destructiveCheckpointFacet ? checkpointHardLatencyMs : budget.hardLatencyMs;
    const hardBudgetSpent = (exhaustedHardLatencyMs !== undefined && facetHardLatencyMs <= exhaustedHardLatencyMs)
      || Date.now() - loopStartedMs >= facetHardLatencyMs;
    if (hardBudgetSpent) {
      recordFacetFailure(
        facet,
        "hard_latency_exceeded",
        `Hard enrichment latency budget of ${facetHardLatencyMs}ms was exceeded before ${facet}.`,
        destructiveCheckpointFacet,
        (destructiveCheckpoint) => ({
          reason: destructiveCheckpoint
            ? "Destructive checkpoint blocked because enrichment hard latency was exhausted."
            : "Enrichment facet omitted because the hard latency budget was exhausted."
        }),
        stepStarted
      );
      continue;
    }

    const cached = request.forceRefresh ? undefined : maybeCached(facet, facetKey, resourceVersionHead, now);
    if (cached) {
      components[facet] = cached.component;
      if (cached.omissions.length) omissions.push(...cached.omissions);
      steps.push({ facet, status: cached.component.status, elapsedMs: Date.now() - stepStarted, cacheHit: true });
      continue;
    }

    try {
      const provider = input.providers?.[facet] ?? defaultProviders[facet];
      const remainingMs = facetHardLatencyMs - (Date.now() - loopStartedMs);
      const result = await runFacetProvider(provider, context, facet, remainingMs, facetHardLatencyMs);
      const destructiveCheckpointSkipped = destructiveCheckpointFacet
        && (result.status === "skipped" || result.status === "omitted");
      if (destructiveCheckpointSkipped) {
        recordFacetFailure(
          facet,
          "not_applicable",
          `Destructive checkpoint facet returned ${result.status}.`,
          destructiveCheckpointFacet,
          () => ({
            reason: `Destructive checkpoint unavailable: ${redactThrownText(result.reason)}`,
            data: result.data
          }),
          stepStarted
        );
        continue;
      }
      const safeResult = redactFacetBuildDiagnostics(result);
      const facetOmissions = safeResult.omissions ?? [];
      if (facetOmissions.length) omissions.push(...facetOmissions);
      const component = componentFromResult(facet, safeResult, facetKey, resourceVersionHead, now);
      components[facet] = component;
      if (component.status === "ready") rememberFacet(facet, facetKey, component, facetOmissions, now);
      steps.push({ facet, status: component.status, elapsedMs: Date.now() - stepStarted, cacheHit: false });
    } catch (error) {
      if (error instanceof EnrichmentDeadlineError) {
        exhaustedHardLatencyMs = Math.max(exhaustedHardLatencyMs ?? 0, error.hardLatencyMs);
        recordFacetFailure(
          facet,
          "hard_latency_exceeded",
          error.message,
          destructiveCheckpointFacet,
          (destructiveCheckpoint) => ({
            reason: destructiveCheckpoint
              ? "Destructive checkpoint blocked because enrichment hard latency was exhausted."
              : "Enrichment facet omitted because the hard latency budget was exhausted."
          }),
          stepStarted
        );
        continue;
      }
      const message = toMessage(error);
      recordFacetFailure(
        facet,
        "provider_error",
        message,
        destructiveCheckpointFacet,
        (destructiveCheckpoint) => ({
          reason: destructiveCheckpoint
            ? `Destructive checkpoint failed: ${message}`
            : `Enrichment provider failed open: ${message}`
        }),
        stepStarted
      );
    }
  }

  const elapsedMs = steps.reduce((sum, step) => sum + step.elapsedMs, 0);
  const completedAt = new Date(now.getTime() + elapsedMs).toISOString();
  const blocked = Object.values(components).some((component) => component.status === "blocked");
  return {
    status: blocked ? "blocked" : omissions.length ? "degraded" : "ready",
    mode: budget.mode,
    requested: true,
    traceId,
    budget,
    budgetReport: {
      softLatencyMs: budget.softLatencyMs,
      hardLatencyMs: budget.hardLatencyMs,
      elapsedMs,
      softExceeded: elapsedMs > budget.softLatencyMs,
      hardExceeded: elapsedMs > budget.hardLatencyMs
    },
    cache: { key: rootCacheKey, resourceVersionHead },
    omissions,
    components,
    trace: { startedAt, completedAt, steps }
  };
}

// P1.B3: compact agent-facing projection of the envelope for allow-path invoke responses.
// The full envelope stays on the core result (and on every non-allow decision, where its
// diagnostic value is real); the wire keeps the traceId so hub_record_enrichment_feedback
// and follow-up detail requests still correlate.
export interface ToolInvocationEnrichmentSummary {
  summarized: true;
  status: ToolInvocationEnrichment["status"];
  mode: ToolEnrichmentBudget["mode"];
  traceId: UUID;
  componentStatus: Partial<Record<ToolEnrichmentFacet, EnrichmentComponentStatus>>;
  omissions: Array<Pick<ToolEnrichmentOmission, "facet" | "code">>;
  elapsedMs: number;
  cacheKey: string;
  detailHint: string;
}

export function summarizeEnrichmentEnvelope(enrichment: ToolInvocationEnrichment): ToolInvocationEnrichmentSummary {
  return {
    summarized: true,
    status: enrichment.status,
    mode: enrichment.mode,
    traceId: enrichment.traceId,
    componentStatus: Object.fromEntries(
      Object.values(enrichment.components).map((component) => [component.facet, component.status])
    ) as Partial<Record<ToolEnrichmentFacet, EnrichmentComponentStatus>>,
    omissions: enrichment.omissions.map(({ facet, code }) => ({ facet, code })),
    elapsedMs: enrichment.budgetReport.elapsedMs,
    cacheKey: enrichment.cache.key,
    detailHint: 'Pass enrichment: { mode: "standard" } (or "deep") to receive the full envelope.'
  };
}

export function enrichmentMetadata(enrichment: ToolInvocationEnrichment): Record<string, unknown> {
  if (enrichment.status === "skipped") return {};
  return {
    enrichmentTraceId: enrichment.traceId,
    enrichmentStatus: enrichment.status,
    enrichmentOmissionCount: enrichment.omissions.length
  };
}

export function recordToolEnrichmentFeedback(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  traceId: UUID;
  component?: ToolEnrichmentFacet;
  verdict: ToolEnrichmentFeedbackVerdict;
  comment?: string;
  goalId?: UUID;
  retrievalReceiptId?: UUID;
  contextSnapshotId?: UUID;
  sourceReceiptId?: UUID;
  // P2.A5: the retrieval items the agent actually used — (sourceKind, sourceId) pairs it
  // already holds from the frame. Drives the workspace usage aggregates on `useful` verdicts.
  usedItems?: ToolEnrichmentUsedItem[];
}): { feedback: ToolEnrichmentFeedback; receipt: ToolCallReceipt } {
  const now = new Date().toISOString();
  const usedItems = input.usedItems?.length
    ? input.usedItems.slice(0, MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK)
    : undefined;
  const feedback: ToolEnrichmentFeedback = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    sessionId: input.sessionId,
    traceId: input.traceId,
    component: input.component,
    verdict: input.verdict,
    comment: input.comment,
    goalId: input.goalId,
    retrievalReceiptId: input.retrievalReceiptId,
    contextSnapshotId: input.contextSnapshotId,
    sourceReceiptId: input.sourceReceiptId,
    usedItems,
    createdAt: now
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_record_enrichment_feedback",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(feedback),
    metadata: {
      enrichmentTraceId: input.traceId,
      enrichmentFeedbackId: feedback.id,
      enrichmentComponent: input.component,
      verdict: input.verdict
    },
    input: {
      traceId: input.traceId,
      component: input.component,
      verdict: input.verdict,
      goalId: input.goalId,
      retrievalReceiptId: input.retrievalReceiptId,
      contextSnapshotId: input.contextSnapshotId,
      sourceReceiptId: input.sourceReceiptId,
      usedItems
    }
  });

  return { feedback, receipt };
}
