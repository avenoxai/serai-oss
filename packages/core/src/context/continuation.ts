import { sha256 } from "../receipt.js";
import { countTokens } from "../tokenizer.js";
import type { ContextBundle, ContextCollectionName, ContextHydrationStatus, RetrievalItem } from "../types.js";
import type { HubTuning } from "../tuning/types.js";
import { COMPACT_FRAME_RULE_LINE } from "./compact.js";
import { assertContextFrameResourceSnapshotId, parseContextFrameResourceRel, resolveContextFrameResourceFromBundle } from "./frame.js";
import { resolveContextReadRequirements } from "./read-requirements.js";

/** Continuation is a read of current scoped truth, never an authorization cache. */
export const CONTEXT_CONTINUATION_DEFAULT_MAX_TOKENS = 2048;
export const CONTEXT_CONTINUATION_MAX_TOKENS = 16384;

export interface ContextContinuationInput {
  requestedSnapshotId: string;
  rel: string;
  expectedContentHash?: string;
  offset?: number;
  maxTokens?: number;
  tuning?: HubTuning;
  /** Stamped by the host after its read requirement succeeds, never accepted as MCP input. */
  served?: "live" | "compiled";
  /** Host-owned measurement of the exact emitted envelope; never accepted from tool input. */
  measureTokens?: (payload: unknown) => number;
}

function measuredTokens(payload: unknown, input: ContextContinuationInput): number {
  const tokens = input.measureTokens ? input.measureTokens(payload) : countTokens(JSON.stringify(payload), "mixed");
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("Context continuation measurement must return a nonnegative token count.");
  return tokens;
}

export interface ContextSourceDigest {
  sourceId: string;
  contentHash: string;
}

/** A recoverable cursor failure after the host has admitted the current scoped read. */
export class ContextContinuationInvalidatedError extends Error {
  readonly response: {
    error: "context_continuation_invalidated";
    message: string;
    continuation: {
      version: "context-continuation.v1";
      status: "invalidated";
      requestedSnapshotId: string;
      currentContextSnapshotId: string;
      scope: ContextBundle["contract"]["scope"];
    };
    recovery: ContextBundle["contract"]["scope"] & { tool: "hub_read_context_resource"; uri: string; expectedContentHash: string; offset: 0 };
    budget: { maxTokens: number; overBudget: boolean; measurement: "transport" | "resource-payload" };
  };

  constructor(bundle: ContextBundle, input: ContextContinuationInput, rel: string, contentHash: string) {
    const message = "Context resource continuation changed or lacks a valid cursor; restart at offset 0 with the current scope.";
    super(message);
    this.name = "ContextContinuationInvalidatedError";
    this.response = {
      error: "context_continuation_invalidated",
      message,
      continuation: {
        version: "context-continuation.v1", status: "invalidated",
        requestedSnapshotId: input.requestedSnapshotId, currentContextSnapshotId: bundle.contextSnapshotId,
        scope: bundle.contract.scope
      },
      recovery: { ...bundle.contract.scope, tool: "hub_read_context_resource", uri: `serai://context/${bundle.contextSnapshotId}/${rel}`,
        expectedContentHash: contentHash, offset: 0 },
      budget: { maxTokens: input.maxTokens ?? CONTEXT_CONTINUATION_DEFAULT_MAX_TOKENS, overBudget: false,
        measurement: input.measureTokens ? "transport" : "resource-payload" }
    };
    this.response.budget.overBudget = measuredTokens(this.response, input) > this.response.budget.maxTokens;
  }
}

/** The source identity is stable when ranking/wrapper ids change; content equality is separate. */
export function contextContinuationSourceDigests(items: readonly RetrievalItem[]): ContextSourceDigest[] {
  const sources = new Map<string, string[]>();
  for (const item of items) {
    const sourceId = sha256({ sourceKind: item.sourceKind, sourceId: item.sourceId });
    const contents = sources.get(sourceId) ?? [];
    // Ignore rank, score, render ids, and the compiler's asOf clock. These are selected
    // evidence bytes, not a claim that every row of the source was captured.
    contents.push(sha256({ title: item.title, content: item.content, scopePath: item.scopePath,
      semanticPath: item.semanticPath, metadata: item.metadata }));
    sources.set(sourceId, contents);
  }
  return [...sources].sort(([left], [right]) => left.localeCompare(right))
    .map(([sourceId, hashes]) => ({ sourceId, contentHash: sha256([...new Set(hashes)].sort()) }));
}

export function compareContextContinuationSources(
  previous: readonly ContextSourceDigest[] | undefined,
  current: readonly ContextSourceDigest[],
  truncated = false
): { comparison: "observed" | "unknown"; added: string[]; removed: string[]; changed: string[]; truncated: boolean } {
  if (!previous) return { comparison: "unknown", added: [], removed: [], changed: [], truncated };
  const before = new Map(previous.map((source) => [source.sourceId, source.contentHash]));
  const after = new Map(current.map((source) => [source.sourceId, source.contentHash]));
  return {
    comparison: "observed",
    added: [...after.keys()].filter((id) => !before.has(id)).slice(0, 128),
    removed: [...before.keys()].filter((id) => !after.has(id)).slice(0, 128),
    changed: [...after].filter(([id, hash]) => before.has(id) && before.get(id) !== hash).map(([id]) => id).slice(0, 128),
    truncated: truncated || previous.length > 128 || current.length > 128
  };
}

interface ContextResourceCoverage {
  collections: readonly ContextCollectionName[];
  /** Facets whose admitted host read directly covers a projection without a backing collection diagnostic. */
  facetOnly?: boolean;
}

const resourceCoverage: Readonly<Record<string, ContextResourceCoverage | undefined>> = {
  contractBody: { collections: [], facetOnly: true },
  agentDirectory: { collections: [], facetOnly: true },
  tools: { collections: ["tools"] }, versionLedger: { collections: ["latestVersions", "checkpoints"] },
  receipts: { collections: ["receipts"] }, checkpoints: { collections: ["checkpoints"] },
  mcpConnections: { collections: ["mcpConnections"] }, skillForgeClusters: { collections: ["skillForgeClusters"] },
  skillImprovements: { collections: ["skillImprovements"] }, goals: { collections: ["goalProfiles"] },
  documents: { collections: ["documents"] }, memories: { collections: ["memories"] }, facts: { collections: ["facts"] },
  skills: { collections: ["skills"] }
};

function contextResourceCoverage(bundle: ContextBundle, rel: string) {
  const parsed = parseContextFrameResourceRel(rel);
  const declaration = resourceCoverage[parsed.kind === "skill" ? "skills" : parsed.rel];
  if (!declaration) return undefined;
  const requirements = resolveContextReadRequirements({ mode: "resource", rel: parsed.rel });
  const degradedFacet = requirements.sections.some(section => bundle.diagnostics.hydration.degradedFacets?.includes(section));
  const collections = declaration.collections.map(name => ({
    name, hydration: bundle.diagnostics.hydration.collections[name], count: bundle.diagnostics.counts[name]
  }));
  return { declaration, degradedFacet, collections };
}

/** Whether this resource's own facets and constituent collections are currently available. */
export function contextResourceIsAvailable(bundle: ContextBundle, rel: string): boolean {
  const coverage = contextResourceCoverage(bundle, rel);
  if (!coverage || coverage.degradedFacet) return false;
  if (coverage.declaration.facetOnly) return true;
  return coverage.collections.every(collection => {
    const status = collection.hydration?.status ?? "unknown";
    return status !== "absent" && status !== "degraded" && status !== "unknown";
  });
}

/** Content identity includes scope and the section bytes; the legacy snapshot hash alone does not. */
export function contextResourceContentHash(bundle: ContextBundle, rel: string, content: unknown): string {
  return sha256({ version: "context-resource-content.v1", scope: bundle.contract.scope, rel, content });
}

/**
 * Project ONE section from a bundle freshly compiled by the host. This pure helper cannot prove
 * that its input was live: the host's read requirement and transport capture supply that evidence.
 * It does not call a model, retrieve, hydrate, persist, or use a caller hash as read authority.
 */
export function resolveContextContinuationFromBundle(bundle: ContextBundle, input: ContextContinuationInput) {
  assertContextFrameResourceSnapshotId(input.requestedSnapshotId);
  const parsed = parseContextFrameResourceRel(input.rel);
  const maxTokens = input.maxTokens ?? CONTEXT_CONTINUATION_DEFAULT_MAX_TOKENS;
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > CONTEXT_CONTINUATION_MAX_TOKENS) {
    throw new Error(`Context resource maxTokens must be an integer from 1 to ${CONTEXT_CONTINUATION_MAX_TOKENS}.`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Context resource offset must be a nonnegative safe integer.");
  if (input.expectedContentHash !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedContentHash)) {
    throw new Error("Context resource expectedContentHash must be a SHA-256 digest.");
  }
  const coverage = contextResourceCoverage(bundle, parsed.rel);
  const collections = coverage?.collections ?? [];
  const compound = collections.length > 1;
  const count = compound ? {
    total: collections.reduce((total, collection) => total + collection.count.total, 0),
    truncated: collections.some(collection => collection.count.truncated)
  } : collections[0]?.count;
  const missingFacet = coverage?.degradedFacet ?? false;
  const statuses = collections.map(collection => collection.hydration?.status ?? "unknown");
  const hydrationStatus: ContextHydrationStatus | "unknown" = missingFacet ? "degraded"
    : coverage?.declaration.facetOnly ? "complete"
    : statuses.includes("degraded") ? "degraded" : statuses.includes("absent") ? "absent"
      : statuses.includes("unknown") || statuses.length === 0 ? "unknown"
        : statuses.includes("windowed") ? "windowed" : statuses.every(status => status === "empty") ? "empty" : "complete";
  // Partial stores can retain old rows after a failed refresh. An optional unavailable
  // section is explicitly degraded, never a current body copied from that residual state.
  const unavailable = hydrationStatus === "absent" || hydrationStatus === "degraded";
  // A failed optional read cannot establish whether a named skill exists or is visible.
  // Report availability before lookup; only successfully observed state may refuse visibility.
  const resource = unavailable && parsed.kind === "skill" ? {
    kind: "skill" as const, rel: parsed.rel, skillId: parsed.skillId,
    contextSnapshotId: bundle.contextSnapshotId, skill: undefined, markdown: undefined
  } : resolveContextFrameResourceFromBundle(bundle, parsed.rel, input.tuning);
  const content = unavailable ? undefined
    : resource.kind === "skill" ? { skill: resource.skill, markdown: resource.markdown } : resource.section;
  const contentHash = contextResourceContentHash(bundle, parsed.rel, content);
  // Pagination is content-bound. A changed collection, actor or policy can never make an
  // old offset skip rows of a different current read, including when snapshot IDs collide.
  if (offset > 0 && input.expectedContentHash !== contentHash) {
    throw new ContextContinuationInvalidatedError(bundle, input, parsed.rel, contentHash);
  }
  if (offset > 0 && !Array.isArray(content)) throw new ContextContinuationInvalidatedError(bundle, input, parsed.rel, contentHash);
  const available = Array.isArray(content) ? content.length : content === undefined ? 0 : 1;
  if (offset > available) throw new ContextContinuationInvalidatedError(bundle, input, parsed.rel, contentHash);
  const scope = bundle.contract.scope;
  const uri = `serai://context/${bundle.contextSnapshotId}/${parsed.rel}`;
  const contentComparison = input.expectedContentHash === undefined ? "unknown"
    : input.expectedContentHash === contentHash ? "same" : "changed";
  const changed = input.requestedSnapshotId !== bundle.contextSnapshotId || contentComparison === "changed";
  const fullCoverage = !count?.truncated && (hydrationStatus === "complete" || hydrationStatus === "empty");

  const buildResponse = (returned: number, overBudget = false) => {
    const hasContent = returned > 0 || (Array.isArray(content) && available === 0);
    const projected = hasContent ? Array.isArray(content) ? content.slice(offset, offset + returned) : content : undefined;
    const budgetLimited = offset + returned < available;
    const nextOffset = returned > 0 && budgetLimited && Array.isArray(content) ? offset + returned : undefined;
    return {
      uri,
      kind: resource.kind,
      rel: resource.rel,
      contextSnapshotId: bundle.contextSnapshotId,
      served: input.served ?? "compiled",
      ...(resource.kind === "skill" ? { skillId: resource.skillId,
        ...(hasContent ? { skill: resource.skill, markdown: resource.markdown } : {}) } : { section: projected }),
      continuation: {
        version: "context-continuation.v1" as const,
        requestedSnapshotId: input.requestedSnapshotId,
        status: changed ? "changed" as const : contentComparison === "same" ? "matched" as const : "unverified" as const,
        contentComparison,
        contentHash,
        asOf: bundle.asOf,
        scope,
        // The current contract is compiled from the host's admitted read. It still must
        // be consulted by the governed tool route at execution, never replayed as a grant.
        authority: { contractHash: bundle.contractHash, role: bundle.actorAccess.role ?? "none", rule: COMPACT_FRAME_RULE_LINE },
        completeness: {
          complete: fullCoverage && !budgetLimited && offset === 0,
          hydration: hydrationStatus,
          ...(count ? { totalInHydratedScope: count.total, collectionTruncated: count.truncated } : {}),
          ...(compound ? { collections: Object.fromEntries(collections.map(collection => [collection.name, {
            hydration: missingFacet ? "degraded" : collection.hydration?.status ?? "unknown", totalInHydratedScope: collection.count.total,
            returned: collection.count.returned, collectionTruncated: collection.count.truncated
          }])) } : {}),
          available, offset, returned, budgetLimited
        },
        recovery: {
          ...scope,
          tool: "hub_read_context_resource" as const,
          uri,
          expectedContentHash: contentHash,
          ...(compound && !fullCoverage ? { unobservedCollections: collections.filter(collection => missingFacet || collection.count.truncated
            || (collection.hydration?.status !== "complete" && collection.hydration?.status !== "empty")).map(collection => collection.name) } : {}),
          ...(nextOffset !== undefined ? { offset: nextOffset } : {}),
          action: nextOffset !== undefined ? "read-next-page" as const
            : budgetLimited ? "increase-budget-or-use-targeted-domain-read" as const
              : !fullCoverage ? "use-targeted-domain-read-for-unobserved-state" as const : "none" as const
        },
        budget: { maxTokens, overBudget, measurement: input.measureTokens ? "transport" as const : "resource-payload" as const }
      }
    };
  };

  // At most log2(collection length) trials; never cut a record's content or provenance.
  // When the irreducible authority/recovery envelope cannot fit, return an explicit floor
  // failure. No payload is added just because the operator requested an impossible cap.
  let low = 0;
  let high = available - offset;
  if (measuredTokens(buildResponse(0), input) > maxTokens) return buildResponse(0, true);
  while (low < high) {
    const trial = Math.ceil((low + high) / 2);
    if (measuredTokens(buildResponse(trial), input) <= maxTokens) low = trial;
    else high = trial - 1;
  }
  return buildResponse(low);
}
