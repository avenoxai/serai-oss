import type { BenchTraceCollector } from "../bench-trace/index.js";
import {
  resolveMem0Connection,
  type Mem0ProviderRequest,
  type Mem0SearchHit
} from "../mem0.js";
import { mem0DeadlineForFramePurpose, resolveMem0HostCredential, contextInputWantsExternalMemory } from "../mem0-host.js";
import { retrieveForContextWithMem0LiveSearch } from "../mem0-live-search.js";
import type { SemanticVectorScorerFactory } from "../retrieval/engine.js";
import type { ContextBundle, ContextBundleInput, HubDataset, MemoryMode, MemoryProviderConnection } from "../types.js";
import { buildContextBundle, contextInputWithProjectRelevance } from "./bundle.js";
import { judgeFrameRetrieval, type FrameRelevanceJudge } from "./frame-relevance.js";
import { normalizeContextFramePurpose, retrievalSkippedByPurpose } from "./purpose.js";

// One core orchestrator for "assemble a context bundle, optionally merging live external-memory
// (mem0) hits" (ctx-audit-v1 P2). The CLI `hub` command and the MCP server used to each carry a
// near-identical, DIVERGED copy of this sequence (the CLI passed a local-vector scorer + project
// relevance; the MCP passed neither, so MCP frames ranked lexically whenever mem0 was configured
// and re-derived the deadline policy separately). Both surfaces now call buildHostContextBundle
// and inject only the pieces that are genuinely host-owned (the network fetch, the store hydrate/
// snapshot/persist, and — via resolveLocalVectorScorerFactory — the local cache scorer).

/** The context input both surfaces pass: a context bundle input plus the external-memory toggle. */
export type HostContextInput = ContextBundleInput & {
  framePurpose?: string;
  externalMemory?: boolean;
  memoryMode?: MemoryMode;
};

export interface HostContextEnvironment {
  /** The current in-memory dataset (post-hydrate). */
  snapshot(): HubDataset;
  /**
   * Refresh the store for this scope before the snapshot is read. The host owns the declared
   * optional-context degrade policy; authority failures and unknown errors must propagate.
   * Omit to skip hydration entirely (e.g. the CLI's skipHydrate: the caller already hydrated).
   */
  hydrate?(input: HostContextInput): Promise<void>;
  /**
   * The surface's non-external assembly path (the store-internal / pgvector semantic arm). Used
   * when external memory is not wanted, when there is no actor, and — for hosts that opt in via
   * preferInternalRetrievalWithoutCredential — when no usable mem0 credential is available.
   */
  fallback(input: HostContextInput): Promise<ContextBundle> | ContextBundle;
  /** The host's mem0 network fetch. Core stays passive; the host owns the wire + the deadline. */
  fetchHits(request: Mem0ProviderRequest, credential: string, timeoutMs: number, signal?: AbortSignal): Promise<Mem0SearchHit[]>;
  /** Resolve the mem0 credential for a connection's ref. Defaults to resolveMem0HostCredential. */
  resolveCredential?(credentialRef?: string): string | undefined | Promise<string | undefined>;
  /** The host's local-vector scorer factory (typically core resolveLocalVectorScorerFactory). */
  scorerFactory?(input: { forceRefresh?: boolean; signal?: AbortSignal }, now: Date): SemanticVectorScorerFactory | undefined;
  /** Persist the assembled bundle's derived artifacts (best-effort; host-owned store write). */
  persist?(bundle: ContextBundle): void;
  /**
   * When true and there is NO usable mem0 credential, prefer the surface's `fallback` (the
   * store-internal / TRUE semantic arm) over the in-core lexical/local-vector skip path. The MCP
   * server sets this: without a credential it wants the pgvector arm (compileContextFromHydrated-
   * Snapshot), not the in-core arm. The CLI leaves it false: it rides
   * retrieveForContextWithMem0LiveSearch's own skip path WITH the injected local-vector scorer,
   * so it still ranks semantically off the mirrored cache without a live mem0 provider.
   */
  preferInternalRetrievalWithoutCredential?: boolean;
  /** Environment for deadline resolution (defaults to process.env; injectable for tests). */
  env?: NodeJS.ProcessEnv;
  /** @deprecated Retained for compatibility. The passive hub never reads or invokes this judge. */
  frameRelevanceJudge?: FrameRelevanceJudge;
}

export async function buildHostContextBundle(
  host: HostContextEnvironment,
  input: HostContextInput,
  collector?: BenchTraceCollector
): Promise<ContextBundle> {
  const throwIfCancelled = () => input.signal?.throwIfAborted();
  throwIfCancelled();
  const externalMemoryEnabled = input.externalMemory !== false;
  const killSwitch = (host.env ?? process.env).SERAI_NO_EXTERNAL_MEMORY?.trim() === "1";
  const memoryMode = input.memoryMode ?? "mem0";
  const framePurpose = normalizeContextFramePurpose(input.framePurpose);

  // Gate: only the live-search purposes (boot + reanchor) with a resolved actor attempt external
  // memory. Everything else assembles through the surface's own non-external arm.
  //
  // Warm-reanchor carve-out (F-HOST-CONTEXT-WARM-REANCHOR-BYPASS): a reanchor carrying a
  // knownStateHash is a cheap state-hash refresh that must NOT pay hydrate/fetch/retrieval.
  // buildContextBundle honors that skip (emptyRetrievalForPurpose) ONLY when options.retrieval is
  // absent — but this orchestrator otherwise always injects retrieval, making the skip
  // structurally unreachable on the host path. Bail such calls to the fallback arm (exactly like
  // gate/liveness/delegate already do via contextInputWantsExternalMemory), where the bundle
  // applies its own warm skip. A COLD reanchor (no knownStateHash) still takes the external path.
  if (
    !contextInputWantsExternalMemory(input, externalMemoryEnabled) ||
    !input.actorId ||
    retrievalSkippedByPurpose(framePurpose, input.knownStateHash)
  ) {
    return host.fallback(input);
  }

  // Hosts degrade optional context while retaining explicit read diagnostics. Swallowing an
  // exception here would also swallow a missing-authority refusal from that same boundary.
  if (host.hydrate) await host.hydrate(input);
  throwIfCancelled();
  const baseDataset = host.snapshot();
  const project = baseDataset.projects.find(
    (item) =>
      item.workspaceId === input.workspaceId &&
      (item.id === input.projectId || item.slug === input.projectId)
  );
  const retrievalInput = contextInputWithProjectRelevance(input, project);

  let credential: string | undefined;
  const markCredentialAvailability = (bundle: ContextBundle): ContextBundle => {
    if (bundle.memoryProvider?.connection) bundle.memoryProvider.credentialResolved = Boolean(credential);
    return bundle;
  };

  // MCP keeps its store-internal semantic arm without touching credential custody. CLI preview
  // hosts require the in-core live-search skip path below: their fallback may be unavailable.
  if (killSwitch && host.preferInternalRetrievalWithoutCredential) {
    throwIfCancelled();
    return markCredentialAvailability(await host.fallback(input));
  }

  const connection: MemoryProviderConnection | undefined = resolveMem0Connection(
    baseDataset,
    input.workspaceId,
    input.projectId,
    input.actorId
  );
  const resolveCredential = host.resolveCredential ?? ((credentialRef?: string) =>
    resolveMem0HostCredential(credentialRef, host.env ?? process.env, input.workspaceId));
  credential = await resolveCredential(connection?.credentialRef);
  throwIfCancelled();

  // Preserved MCP semantic: with no usable mem0 credential, prefer the store's TRUE semantic arm
  // (fallback) over the in-core lexical/local-vector arm. The CLI opts out and keeps riding the
  // mem0-live-search skip path with its local-vector scorer.
  if (host.preferInternalRetrievalWithoutCredential && (!connection?.credentialRef || !credential)) {
    throwIfCancelled();
    return markCredentialAvailability(await host.fallback(input));
  }

  const now = new Date();
  const timeoutMs = mem0DeadlineForFramePurpose(input.framePurpose, host.env);
  const retrieval = await retrieveForContextWithMem0LiveSearch({
    dataset: baseDataset,
    contextInput: retrievalInput,
    connection,
    credentialAvailable: Boolean(credential),
    enabled: externalMemoryEnabled && !killSwitch,
    memoryMode,
    buildSemanticScorer: host.scorerFactory?.(retrievalInput, now),
    collector,
    now,
    fetchHits: (request) => host.fetchHits(request, credential ?? "", timeoutMs, input.signal)
  });

  throwIfCancelled();
  const judgedRetrieval = await judgeFrameRetrieval(retrieval, input);
  throwIfCancelled();
  const bundle = buildContextBundle(baseDataset, input, { retrieval: judgedRetrieval }, collector);
  markCredentialAvailability(bundle);
  host.persist?.(bundle);
  return bundle;
}
