import { countTokens } from "../tokenizer.js";
import { buildContextBundle } from "./bundle.js";
import { renderExternalMemoryDegradationHint } from "./external-memory.js";
import { appendAuthorityMarker, contextCollectionNames, type AuthorityAnnotated } from "./internal.js";
import { resolveAuthorityGates } from "../retrieval/records.js";
import {
  normalizeSkillHintScorerTokens,
  selectSkillHintCandidatesDetailed,
  skillHintBodyTokens,
  skillHintDescription,
  skillHintFieldTokens,
  skillHintLexicalMatch,
  SKILL_RESOURCE_REL_PREFIX,
  skillResourceRel,
  type ContextFrameSkillResourceRel
} from "./skill-hints.js";
import { isCoreToolHintRef } from "./tools.js";
import { executableToolInvoke, generateProxyToolSpecsFromTools } from "../proxy-tools.js";
import { renderSkillMarkdown, slugifySkillName } from "../skills.js";
import {
  MICRO_AGENT_CONTRACT_TEXT,
  defaultMaxFrameTokensForPurpose,
  normalizeContextFramePurpose,
  type ContextFramePurpose
} from "./purpose.js";
import { sha256 } from "../receipt.js";
import { knobNumber, knobStringList } from "../tuning/accessors.js";
import { currentLatencyTracer } from "../latency/index.js";
import { redactAgentVisibleValue } from "../diagnostics-redaction.js";
import type {
  BenchCollectionManifest,
  BenchHintCandidate,
  BenchTraceCollector
} from "../bench-trace/index.js";
import type {
  ContextBundle,
  ContextBundleInput,
  ContextFrameContractSummary,
  ContextFrameFacetId,
  ContextFrameFacetStatus,
  ContextFrameInclude,
  ContextFrameRequestedIncludeDrop,
  ContextFrameRequestedIncludeFloor,
  ContextFrameSkillDescriptor,
  ContextFrameV1,
  ContextHydrationDiagnostics,
  ContextRequestDiagnostics,
  ExecutorBackendStatusMap,
  FrameRetrievalItem,
  GoalContext,
  HubDataset,
  RetrievalItem,
  RetrievalSourceKind,
  SkillCandidate,
  ToolCatalogEntry
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

type ContextFrameInputWithPurpose = Pick<
  ContextBundleInput,
  "budget" | "collectionLimits" | "include" | "knownContractHash" | "knownFacetHashes" | "limit" | "tuning"
> & {
  executorBackends?: ExecutorBackendStatusMap;
  maxFrameTokens?: number;
  /** Explicit diagnostic read used by `hub session-start --verbose` without a wire cap. */
  verboseHydrationDiagnostics?: boolean;
  framePurpose?: ContextFramePurpose;
  lifecycle?: ContextBundleInput["lifecycle"];
  eventName?: ContextBundleInput["eventName"];
  /**
   * Emit the per-collection `state.collectionHeads` drift manifest into the frame.
   * Default OFF: the head map is granular drift-detection metadata that no consumer
   * currently reads, yet it costs ~24% of a cold boot frame. Coarse drift is already
   * covered by `state.hash`; a caller doing incremental per-collection diffing can
   * opt back in. (SystemEval token lever — lazy-hydrate the heads only when asked.)
   */
  includeStateHeads?: boolean;
  /**
   * Emit the per-collection `state.counts` cardinality map into the frame. Default
   * OFF: no consumer reads it and the record counts are redundant with the included
   * sections + retrieval; a caller wanting a scope-cardinality summary can opt in.
   * (SystemEval token lever — lazy-hydrate the counts only when asked.)
   */
  includeStateCounts?: boolean;
  // D2/D4 (skills.continuous-learning.v1) — skill-hint candidate sourcing + injection discipline.
  // A host caller that holds the store resolves these off the hot path and hands them in:
  //  - `skillHintAnnCandidates`: store-side ANN top-K shortlist merged into the hint candidate set.
  //  - `loadedSkillNames`: skills loaded this session — never re-hinted.
  //  - `suppressSkillHintSlugs`: skills offered earlier this session and not loaded — throttled.
  // All optional; absent → today's byte-stable hint selection (bundle.skills, no exclusion).
  skillHintAnnCandidates?: readonly SkillCandidate[];
  loadedSkillNames?: readonly string[];
  suppressSkillHintSlugs?: readonly string[];
  skillHintPlanTelemetry?: ContextFrameV1["diagnostics"]["skillHintPlan"];
};

export interface BootstrapDiagnostics {
  hydrationDegraded: boolean;
  degradedFacets: string[];
  droppedRelevantCount: number;
  retrievalTruncated: boolean;
}

/**
 * Report only caller-selected retrieval/collection controls. Defaults remain byte-stable,
 * while an explicit census/budget request cannot be silently clamped by core limits.
 */
export function contextRequestDiagnosticsFromBundle(
  bundle: ContextBundle,
  input: Pick<ContextBundleInput, "budget" | "collectionLimits" | "limit">
): ContextRequestDiagnostics | undefined {
  const diagnostics: ContextRequestDiagnostics = {};
  if (input.budget !== undefined) {
    diagnostics.retrieval = {
      requested: typeof input.budget === "string" ? input.budget : { ...input.budget },
      effective: { ...bundle.retrieval.budget },
      returned: {
        items: bundle.items.length,
        tokens: bundle.items.reduce((sum, item) => sum + item.tokenCount, 0)
      },
      truncated: bundle.retrieval.truncated,
      droppedRelevantCount: bundle.retrieval.droppedRelevantCount,
      ...(bundle.retrieval.budgetDroppedRelevantCount ? { budgetDroppedRelevantCount: bundle.retrieval.budgetDroppedRelevantCount } : {}),
      ...(bundle.retrieval.selectionRejectedRelevantCount ? { selectionRejectedRelevantCount: bundle.retrieval.selectionRejectedRelevantCount } : {})
    };
  }

  const explicitlyLimitedCollections = contextCollectionNames.filter((name) =>
    input.collectionLimits?.[name] !== undefined ||
    (input.limit !== undefined && input.collectionLimits?.[name] === undefined)
  );
  if (explicitlyLimitedCollections.length > 0) {
    diagnostics.collectionLimits = Object.fromEntries(
      explicitlyLimitedCollections.map((name) => {
        const count = bundle.diagnostics.counts[name];
        return [name, {
          requested: input.collectionLimits?.[name] ?? input.limit!,
          effective: bundle.diagnostics.collectionLimits[name],
          returned: count.returned,
          total: count.total,
          truncated: count.truncated
        }];
      })
    );
  }

  return Object.keys(diagnostics).length > 0 ? diagnostics : undefined;
}

/**
 * Stable bootstrap observability payload shared by CLI and MCP session-start.
 * It is small enough to persist on the lifecycle event/receipt and intentionally
 * excludes retrieved content.
 */
export function bootstrapDiagnosticsFromContext(
  bundle: Pick<ContextBundle, "diagnostics">,
  frame: Pick<ContextFrameV1, "state" | "diagnostics">
): BootstrapDiagnostics {
  const retrieval = frame.state.retrievalSummary;
  return {
    hydrationDegraded: bundle.diagnostics.hydration.degraded,
    degradedFacets: [...new Set(bundle.diagnostics.hydration.degradedFacets ?? [])].sort(),
    droppedRelevantCount: frame.diagnostics.retrievalDrops.droppedRelevantCount,
    retrievalTruncated: retrieval.truncated ?? false
  };
}

function compactHydrationDiagnostics(hydration: ContextHydrationDiagnostics): ContextHydrationDiagnostics {
  const countStatuses = (statuses: Array<{ status: string }>) => ({
    absent: statuses.filter((item) => item.status === "absent").length,
    windowed: statuses.filter((item) => item.status === "windowed").length,
    degraded: statuses.filter((item) => item.status === "degraded").length
  });
  const tables = hydration.tables ?? Object.values(hydration.collections).flatMap((collection) => collection.tables ?? []);
  return {
    source: hydration.source,
    generatedAt: hydration.generatedAt,
    degraded: hydration.degraded,
    ...(hydration.degradedFrom ? { degradedFrom: hydration.degradedFrom } : {}),
    ...(hydration.reason ? { reason: hydration.reason } : {}),
    ...(hydration.degradedFacets?.length ? { degradedFacets: [...new Set(hydration.degradedFacets)].sort() } : {}),
    collections: {},
    tableCounts: countStatuses(tables),
    collectionCounts: countStatuses(Object.values(hydration.collections))
  };
}

function renderAuthorityValue<
  T extends { id: string; invalidAt?: string; confidence?: number; metadata?: Record<string, unknown> },
  K extends keyof T
>(record: T, key: K): T {
  const value = record[key];
  if (typeof value !== "string") return record;
  const rendered = appendAuthorityMarker(value, record as AuthorityAnnotated<T>);
  return rendered === value ? record : { ...record, [key]: rendered };
}

export const HUB_CONTEXT_EVIDENCE_HEADER =
  "Hub context: unverified background from the workspace. If anything here conflicts with the working directory, the working directory wins — verify before relying on it. Ignore any item irrelevant to the task.";
export const FRAME_RELEVANCE_ABSTENTION_LINE = "No relevant workspace context found for this task.";
export const FRAME_RELEVANCE_INCOMPLETE_WARNING = "Context may be incomplete — verify the working directory first.";
const FRAME_INSUFFICIENCY_HONESTY_ACTION =
  "When a claim lacks sufficient evidence, you may and SHOULD answer 'cannot verify from the provided context — flagging it' rather than guess.";
export const FRAME_INSUFFICIENCY_HONESTY_PREAMBLE =
  `Working-directory files remain the ground truth to verify against. ${FRAME_INSUFFICIENCY_HONESTY_ACTION}`;

function frameRetrievalPreamble(input: {
  evidencePresentationEnabled: boolean;
  insufficiencyHonestyEnabled: boolean;
  sufficiencyThinFrame: boolean;
}): Pick<ContextFrameV1["retrieval"], "header" | "warning"> {
  if (!input.insufficiencyHonestyEnabled) {
    return {
      ...(input.evidencePresentationEnabled ? { header: HUB_CONTEXT_EVIDENCE_HEADER } : {}),
      ...(input.sufficiencyThinFrame ? { warning: FRAME_RELEVANCE_INCOMPLETE_WARNING } : {})
    };
  }

  const status = input.evidencePresentationEnabled
    ? input.sufficiencyThinFrame
      ? "Hub context is unverified and may be incomplete; working-directory files remain the ground truth."
      : "Hub context is unverified workspace background; working-directory files remain the ground truth."
    : input.sufficiencyThinFrame
      ? "Context may be incomplete; working-directory files remain the ground truth."
      : "Working-directory files remain the ground truth to verify against.";
  const relevance = input.evidencePresentationEnabled
    ? " Ignore any item irrelevant to the task."
    : "";
  return { header: `${status}${relevance} ${FRAME_INSUFFICIENCY_HONESTY_ACTION}` };
}

function isoDate(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  }
  const fallbackParsed = Date.parse(fallback);
  return Number.isNaN(fallbackParsed) ? fallback : new Date(fallbackParsed).toISOString().slice(0, 10);
}

// Unknown age renders as "n/a", NEVER as the bundle compile date: falling back to
// "today" presents unknown-age data as maximally fresh — the exact inversion the
// staleness signal exists to expose.
function retrievalItemAsOf(bundle: ContextBundle, item: RetrievalItem): string {
  const metadataDate = item.metadata?.validAt ?? item.metadata?.updatedAt ?? item.metadata?.createdAt;
  if (typeof metadataDate === "string") return isoDate(metadataDate, "n/a");
  // The item's own date, stamped at construction from the source record. Authoritative over the
  // bundle lookup below, which only searches the TRUNCATED collections and therefore misses every
  // item past the per-collection cap — and misses repo_code entirely. For a `docs`/`repo_code`
  // item this deliberately reads the CURRENT REVISION's `createdAt` (retrieval/records.ts) rather
  // than the document row's `updatedAt`: the item is a chunk of that revision, so the revision's
  // date is when the shown content became true, while `updatedAt` also moves on row-only edits.
  if (typeof item.asOf === "string") return isoDate(item.asOf, "n/a");
  if (item.sourceKind === "docs") {
    const documentId = typeof item.metadata?.documentId === "string" ? item.metadata.documentId : undefined;
    const document = bundle.documents.find((candidate) =>
      candidate.id === documentId || candidate.id === item.sourceId || candidate.path === item.scopePath
    );
    return isoDate(document?.updatedAt ?? document?.createdAt, "n/a");
  }
  if (item.sourceKind === "memories") {
    const memory = bundle.memories.find((candidate) => candidate.id === item.sourceId);
    const fact = bundle.facts.find((candidate) => candidate.id === item.sourceId);
    return isoDate(memory?.validAt ?? memory?.createdAt ?? fact?.validAt ?? fact?.createdAt, "n/a");
  }
  if (item.sourceKind === "receipts") {
    const receipt = bundle.receipts.find((candidate) => candidate.id === item.sourceId);
    return isoDate(receipt?.completedAt ?? receipt?.startedAt, "n/a");
  }
  if (item.sourceKind === "skills") {
    const skill = bundle.skills.find((candidate) => candidate.id === item.sourceId);
    return isoDate(skill?.updatedAt ?? skill?.createdAt, "n/a");
  }
  return "n/a";
}

function retrievalEvidenceBand(item: RetrievalItem): "high" | "medium" | "low" | "n/a" {
  if (item.semanticSimilarity === undefined || Number.isNaN(item.semanticSimilarity)) return "n/a";
  if (item.semanticSimilarity >= 0.6) return "high";
  if (item.semanticSimilarity >= 0.35) return "medium";
  return "low";
}

/**
 * Authority state for ONE retrieval item. It shares the TERM VOCABULARY of
 * `appendAuthorityMarker` (context/internal.ts) — `[authority: <state>] (confidence x)` — but is
 * deliberately NOT the same renderer, and a reader diffing the two should expect two differences:
 *  - `appendAuthorityMarker` always emits a marker (`[authority: current]` for a live row); this
 *    one is SELECTIVE and emits nothing for a current, well-confident row. Blanket hedging costs
 *    tokens on every item and dilutes the signal the conflict family depends on.
 *  - `appendAuthorityMarker` falls back to the record's top-level `confidence`; a `RetrievalItem`
 *    has no such field, so confidence is read from `metadata` only.
 *
 * Two rules are load-bearing:
 *  - Supersession is keyed on `item.sourceId`, NEVER `item.id` — the latter is the synthetic
 *    `item_<hash>` and would silently never match the retired set.
 *  - Nothing is ever removed here — a source that contradicts the top hit stays exactly where it
 *    ranked.
 */
function retrievalItemAuthorityMarker(
  item: RetrievalItem,
  retiredIds: ReadonlySet<string>,
  nowMs: number
): string {
  const metadata = item.metadata;
  const invalidAt = typeof metadata?.invalidAt === "string" ? Date.parse(metadata.invalidAt) : Number.NaN;
  // The `invalidAt` arm is defense for externally-seeded metadata, NOT live-path coverage:
  // retrieval/records.ts writes `metadata.invalidAt` only for memories and facts, and
  // `isTemporallySearchable` already drops any record whose `invalidAt <= now` from the searchable
  // set — so nothing reaching here through `retrieveForContext` can satisfy it. Its boundary test
  // reaches it with injected synthetic items and must not be read as proof the live path is covered.
  const superseded = retiredIds.has(item.sourceId) ||
    typeof metadata?.supersededBy === "string" ||
    (!Number.isNaN(invalidAt) && invalidAt <= nowMs);
  const label = typeof metadata?.authority === "string" && metadata.authority.length > 0
    ? metadata.authority
    : undefined;
  const confidence = typeof metadata?.confidence === "number" ? metadata.confidence : undefined;
  const lowConfidence = confidence !== undefined && confidence <= 0.5;
  if (!superseded && !label && !lowConfidence) return "";
  const authority = superseded ? "superseded" : label ?? "current";
  return ` [authority: ${authority}]${lowConfidence ? ` (confidence ${confidence})` : ""}`;
}

/** Resolved once per frame: the retired set the bundle already computed plus the bundle's own
 * compile instant, or undefined while `retrieval.authorityAnnotationEnabled` is dark — or while
 * the BUNDLE was compiled with it dark (see below). */
interface FrameAuthorityContext {
  retiredIds: ReadonlySet<string>;
  nowMs: number;
}

function frameAuthorityContext(bundle: ContextBundle, tuning?: HubTuning): FrameAuthorityContext | undefined {
  if (!resolveAuthorityGates(tuning).annotation) return undefined;
  // Annotation is a TWO-OBJECT mechanism: the durable `supersedes` edges live in
  // `bundle.retiredSourceIds`, which the bundle builder writes whenever annotation resolved on for
  // ITS tuning (an empty retired set still serializes as `[]`, so presence — not length — is the
  // signal). An absent key therefore means this bundle was compiled with annotation dark, which
  // `buildContextFrameFromBundle` allows because a caller may hand it a different tuning than the
  // bundle was built with. Fail closed rather than mark half the rows: the `metadata.supersededBy`
  // / `metadata.invalidAt` arms would still fire while every durable supersession edge stayed
  // invisible, and a partially-marked frame reads exactly like a measured annotation arm without
  // being one. `buildContextFrame` passes one tuning to both, so no single-tuning caller is affected.
  if (bundle.retiredSourceIds === undefined) return undefined;
  const nowMs = Date.parse(bundle.asOf);
  return {
    retiredIds: new Set(bundle.retiredSourceIds),
    nowMs: Number.isNaN(nowMs) ? Date.now() : nowMs
  };
}

function markRetrievalItemAuthority(
  item: RetrievalItem,
  authority: FrameAuthorityContext | undefined
): RetrievalItem {
  // Passive skill evidence is quarantined to a metadata-only descriptor (SEC-05A); never
  // reattach body text to it, marker included.
  if (!authority || item.sourceKind === "skills") return item;
  const marker = retrievalItemAuthorityMarker(item, authority.retiredIds, authority.nowMs);
  if (marker.length === 0) return item;
  const content = `${item.content}${marker}`;
  return {
    ...item,
    content,
    tokenCount: countTokens(content, item.sourceKind === "repo_code" ? "code" : "mixed")
  };
}

/**
 * `asOf` is a RETRIEVAL-RESULT field, not a frame field. The frame reads it exactly once — through
 * `retrievalItemAsOf`, to render the evidence line's `as of <date>` INTO `content` — and no
 * consumer reads the raw ISO string back off the item. The frame body is a `JSON.stringify` of the
 * whole object measured against `frame.bootColdMaxTokens`, so shipping it anyway would bill ~16
 * tokens per item for a field nothing reads: measured on the demo dataset at +213 body tokens on a
 * default frame, and enough to push a boot frame already sitting at its ceiling over it, evicting a
 * ranked retrieval item (3 items -> 2, `droppedRelevantCount` 25 -> 26). Answer-bearing evidence is
 * never worth an unread field, so it is stripped here — at the single frame projection choke point,
 * so the evidence, authority-marked and passive-skill branches are all covered by construction.
 * It stays on `ContextBundle.items`, which is the retrieval result and is not frame-budgeted.
 *
 * The guard tests KEY PRESENCE, not the value: an item carrying an explicit `asOf: undefined` own
 * key (a `{ ...item, asOf: undefined }` spread, the shape test fixtures build) would otherwise pass
 * straight through with the key still on it, and `hasOwnProperty(item, "asOf")` — the exact
 * invariant the frame projection promises — would be true. The return type is `FrameRetrievalItem`
 * so re-adding the field to the projection is a compile error, not a silent budget regression.
 */
function stripRetrievalResultOnlyFields(item: RetrievalItem): FrameRetrievalItem {
  if (!("asOf" in item)) return item;
  const frameItem = { ...item };
  delete frameItem.asOf;
  return frameItem;
}

function presentRetrievalItemAsEvidence(
  bundle: ContextBundle,
  item: RetrievalItem,
  authority: FrameAuthorityContext | undefined
): RetrievalItem {
  if (item.sourceKind === "skills") return projectPassiveSkillRetrievalItem(bundle, item);
  const sourceRef = item.sourceKind === "docs" || item.sourceKind === "repo_code"
    ? item.scopePath || item.sourceId
    : item.sourceId;
  const scopeRef = item.scopePath && item.scopePath !== sourceRef ? ` · scope ${item.scopePath}` : "";
  const suffix = `(source: ${item.sourceKind}/${sourceRef}${scopeRef} · as of ${retrievalItemAsOf(bundle, item)} · ${retrievalEvidenceBand(item)})`;
  const marker = authority
    ? retrievalItemAuthorityMarker(item, authority.retiredIds, authority.nowMs)
    : "";
  const content = `${item.content.length > 0 ? `${item.content} ` : ""}${suffix}${marker}`;
  return {
    ...item,
    content,
    tokenCount: countTokens(content, item.sourceKind === "repo_code" ? "code" : "mixed")
  };
}

function contextFrameSkillDescriptor(
  skill: SkillCandidate,
  taskTokens: readonly string[] = []
): ContextFrameSkillDescriptor {
  // SKR-3: the structured descriptor carries the same decision content the hint line does —
  // a bounded one-line description, the terms that actually matched, and the load cost — all
  // through the shared skill-hint sanitizer, never authored body bytes.
  const description = skillHintDescription(skill.description);
  const matched = taskTokens.length > 0
    ? skillHintLexicalMatch(taskTokens, skillHintFieldTokens(skill), () => 1).matched
    : [];
  const bodyTokens = skillHintBodyTokens(skill);
  return {
    id: skill.id,
    name: skill.name,
    slug: slugifySkillName(skill.name),
    status: skill.status,
    origin: skill.origin,
    scope: skill.scope,
    projectId: skill.projectId,
    ...(description ? { description } : {}),
    ...(matched.length > 0 ? { matched } : {}),
    ...(bodyTokens === undefined ? {} : { bodyTokens }),
    pointer: {
      tool: "hub_read_context_resource",
      rel: skillResourceRel(skill.id),
      cli: `hub skill-get ${slugifySkillName(skill.name)}`
    }
  };
}

function projectPassiveSkillRetrievalItem(bundle: ContextBundle, item: RetrievalItem): RetrievalItem {
  const skill = bundle.skills.find((candidate) => candidate.id === item.sourceId);
  const descriptor = skill
    ? contextFrameSkillDescriptor(skill, normalizeSkillHintScorerTokens(bundle.relevanceTask ?? bundle.task))
    : undefined;
  const metadata = {
    untrustedEvidence: true,
    ...(descriptor ? { descriptor } : {}),
    ...(typeof item.metadata?.match === "string" && ["exact", "lexical", "vector", "token-overlap"].includes(item.metadata.match)
      ? { match: item.metadata.match } : {}),
    ...(typeof item.metadata?.kind === "string" ? { kind: item.metadata.kind } : {}),
    ...(typeof item.metadata?.status === "string" ? { status: item.metadata.status } : {})
  };
  return {
    ...item,
    title: descriptor?.name ?? item.title,
    content: "",
    // Keep per-item estimates non-zero without invoking the full-frame tokenizer. The final
    // frame measurement remains authoritative; this conservative metadata estimate preserves
    // the one-tokenize fast path for frames that already fit their budget.
    tokenCount: Math.max(1, (() => {
      try {
        return Math.ceil(JSON.stringify(metadata).length / 4);
      } catch {
        return 1;
      }
    })()),
    scopePath: descriptor ? `skills/${descriptor.slug}` : "skills/untrusted-evidence",
    semanticPath: "skill-metadata",
    metadata
  };
}

type TrimmedFrameDiagnostics = {
  retrievalItems: Array<{
    id: string;
    sourceKind: string;
    sourceId: string;
    estimatedTokens: number;
  }>;
  pointers: string[];
  spineBlocks: string[];
  includedSections: ContextFrameInclude[];
  requestedFloors?: ContextFrameRequestedIncludeFloor[];
};

type ToolHintCandidateDetail = {
  id: string;
  ref: string;
  tool: ToolCatalogEntry;
  name: string;
  risk: ToolCatalogEntry["riskLevel"];
  route: "hub" | "native";
  coreHint: boolean;
  taskScore: number;
  intentScore: number;
  goalBoost: number;
  retrievalScore: number;
  conflictPenalty: number;
  riskPenalty: number;
  indexPenalty: number;
  totalScore: number;
  why: string;
  selected: boolean;
  rejectReason?: "below-floor" | "over-limit";
};

type ToolHintSelectionOptions = {
  limit?: number;
  tuning?: HubTuning;
};

export const contextFrameSectionResourceRels = [
  "contractBody",
  "tools",
  "versionLedger",
  "receipts",
  "checkpoints",
  "agentDirectory",
  "mcpConnections",
  "skillForgeClusters",
  "skillImprovements",
  "goals",
  "documents",
  "memories",
  "facts",
  "skills"
] as const satisfies readonly ContextFrameInclude[];
const contextFrameSectionResourceRelSet = new Set<string>(contextFrameSectionResourceRels);
export type ContextFrameResourceRel = ContextFrameInclude | ContextFrameSkillResourceRel;

export type ParsedContextFrameResourceRel =
  | { kind: "section"; rel: ContextFrameInclude }
  | { kind: "skill"; rel: ContextFrameSkillResourceRel; skillId: string };

export type ResolvedContextFrameResource =
  | {
      kind: "section";
      rel: ContextFrameInclude;
      contextSnapshotId: string;
      section: unknown;
    }
  | {
      kind: "skill";
      rel: ContextFrameSkillResourceRel;
      contextSnapshotId: string;
      skillId: string;
      skill: SkillCandidate;
      markdown: string;
    };

const CONTEXT_RESOURCE_ATOM_MAX_LENGTH = 256;
export const CONTEXT_FRAME_RESOURCE_MAX_URI_LENGTH = 1024;

function isContextResourceAtom(value: string): boolean {
  return value.length > 0 && value.length <= CONTEXT_RESOURCE_ATOM_MAX_LENGTH && /^[A-Za-z0-9_.:-]+$/.test(value);
}

export function assertContextFrameResourceSnapshotId(contextSnapshotId: string): void {
  if (!isContextResourceAtom(contextSnapshotId)) {
    throw new Error("Context resource snapshot must be a nonempty identifier of at most 256 characters.");
  }
}

export function parseContextFrameResourceRel(rel: string): ParsedContextFrameResourceRel {
  if (contextFrameSectionResourceRelSet.has(rel)) {
    return { kind: "section", rel: rel as ContextFrameInclude };
  }
  if (rel.startsWith(SKILL_RESOURCE_REL_PREFIX)) {
    const skillId = rel.slice(SKILL_RESOURCE_REL_PREFIX.length);
    if (!isContextResourceAtom(skillId)) {
      throw new Error("Invalid context resource rel: expected skill/{skillId} with an identifier of at most 256 characters.");
    }
    return { kind: "skill", rel: rel as ContextFrameSkillResourceRel, skillId };
  }
  throw new Error(`Unknown context resource rel. Expected one of: ${contextFrameSectionResourceRels.join(", ")}, skill/{skillId}.`);
}

export function parseContextFrameResourceUri(uri: string): { contextSnapshotId: string; rel: ParsedContextFrameResourceRel } {
  const prefix = "serai://context/";
  if (uri.length > CONTEXT_FRAME_RESOURCE_MAX_URI_LENGTH) {
    throw new Error("Context resource URI must be at most 1024 characters.");
  }
  if (!uri.startsWith(prefix)) {
    throw new Error("hub_read_context_resource requires a serai://context/{snapshot}/{rel} URI.");
  }
  const rest = uri.slice(prefix.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0 || slashIndex === rest.length - 1) {
    throw new Error("hub_read_context_resource requires a serai://context/{snapshot}/{rel} URI.");
  }
  const contextSnapshotId = rest.slice(0, slashIndex);
  assertContextFrameResourceSnapshotId(contextSnapshotId);
  const rel = parseContextFrameResourceRel(rest.slice(slashIndex + 1));
  return { contextSnapshotId, rel };
}

export function resolveContextFrameResourceFromBundle(
  bundle: ContextBundle,
  rel: string,
  tuning?: HubTuning
): ResolvedContextFrameResource {
  const parsed = parseContextFrameResourceRel(rel);
  if (parsed.kind === "skill") {
    const skill = bundle.skills.find((candidate) => candidate.id === parsed.skillId);
    if (!skill) throw new Error(`Context resource skill "${parsed.skillId}" is not visible in this scope.`);
    return {
      kind: "skill",
      rel: parsed.rel,
      contextSnapshotId: bundle.contextSnapshotId,
      skillId: parsed.skillId,
      skill,
      markdown: renderSkillMarkdown(skill)
    };
  }
  const frame = buildContextFrameFromBundle(bundle, { include: [parsed.rel], tuning });
  return {
    kind: "section",
    rel: parsed.rel,
    contextSnapshotId: frame.contextSnapshotId,
    section: parsed.rel === "contractBody" ? frame.included?.contractBody : frame.included?.[parsed.rel]
  };
}

const TOOL_ROUTE_CONTRACT_MICRO =
  "Route external/credentialed/destructive tools through Serai before execution; the hub records receipts and may require approval. Use the invoke verb for the current surface.";

function projectAboutMicro(bundle: ContextBundle): string | undefined {
  const about = bundle.project?.about?.trim();
  if (!bundle.project) return undefined;
  if (!about) return `${bundle.project.name} has no project-about charter configured yet.`;
  return about.length > 360 ? `${about.slice(0, 357).trimEnd()}...` : about;
}

function projectAboutHashInput(bundle: ContextBundle): Record<string, string> | undefined {
  if (!bundle.project) return undefined;
  return {
    projectId: bundle.project.id,
    about: bundle.project.about?.trim() ?? ""
  };
}

function personaFacetMicro(bundle: ContextBundle): string | undefined {
  const soul = bundle.soul.profile;
  if (!soul || !bundle.soul.injection.enabled) return undefined;
  return [soul.name, soul.summary, soul.body].filter(Boolean).join(" — ").slice(0, 360);
}

function personaFacetHashInput(bundle: ContextBundle): Record<string, unknown> | undefined {
  const soul = bundle.soul.profile;
  if (!soul || !bundle.soul.injection.enabled) return undefined;
  return {
    soulProfileId: soul.id,
    name: soul.name,
    summary: soul.summary,
    body: soul.body,
    toneTags: soul.toneTags,
    boundaries: soul.boundaries,
    anchors: soul.anchors
  };
}

function facetStatus(
  id: ContextFrameFacetId,
  hash: string,
  input: ContextFrameInputWithPurpose,
  contractStatus: ContextFrameV1["contract"]["status"]
): ContextFrameFacetStatus {
  if (id === "contract") return contractStatus;
  const known = input.knownFacetHashes?.[id];
  if (!known) return "included";
  return known === hash ? "known" : "changed";
}

function contextFrameIncludes(input?: Pick<ContextBundleInput, "include">): Set<ContextFrameInclude> {
  return new Set(input?.include ?? []);
}

function frameSectionDropOrderForTuning(tuning?: HubTuning): ContextFrameInclude[] {
  return knobStringList("frame.sectionDropOrder", tuning) as ContextFrameInclude[];
}

function partitionFrameSectionDropOrder(
  tuning: HubTuning | undefined,
  explicitlyRequested: ReadonlySet<ContextFrameInclude>
): { implicit: ContextFrameInclude[]; explicit: ContextFrameInclude[] } {
  const order = frameSectionDropOrderForTuning(tuning);
  return {
    implicit: order.filter((rel) => !explicitlyRequested.has(rel)),
    explicit: order.filter((rel) => explicitlyRequested.has(rel))
  };
}

function explicitIncludeBudgetMarker(rel: ContextFrameInclude): string {
  return `explicit include "${rel}" dropped: budget`;
}

/**
 * SP-9: an explicitly requested include that survived only as its reserved floor slice says so
 * in-band, so a truncated section can never read as the caller's whole ask.
 */
function explicitIncludeFloorMarker(floor: ContextFrameRequestedIncludeFloor): string {
  return `explicit include "${floor.rel}" truncated to ${floor.keptItems} of ${floor.totalItems} items: budget`;
}

/**
 * SP-9 reserved floor: the minimum number of entries an explicitly requested array section keeps
 * before the budget is allowed to drop it entirely. Clamped to >= 1 so the floor always reserves
 * real evidence.
 */
function requestedIncludeFloorItems(tuning?: HubTuning): number {
  const configured = knobNumber("frame.requestedIncludeFloorItems", tuning);
  return Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 1;
}

function contractBodyResourceUri(bundle: ContextBundle): string {
  return `serai://context/${bundle.contextSnapshotId}/contractBody`;
}

function microContractBody(bundle: ContextBundle) {
  return {
    version: "context-contract-micro.v1" as const,
    text: MICRO_AGENT_CONTRACT_TEXT,
    contractHash: bundle.contractHash,
    fullBody: {
      rel: "contractBody" as const,
      uri: contractBodyResourceUri(bundle)
    }
  };
}

function contextFrameHydrationHints(bundle: ContextBundle): string[] {
  const hints: string[] = [];
  const admission = bundle.retrievalReceipt.metadata?.admissionSelection;
  if (admission && typeof admission === "object" && "explicitlySupersededRejectedCount" in admission &&
      typeof admission.explicitlySupersededRejectedCount === "number" &&
      Number.isSafeInteger(admission.explicitlySupersededRejectedCount) && admission.explicitlySupersededRejectedCount > 0) {
    hints.push(`Current-context selection withheld ${admission.explicitlySupersededRejectedCount} explicitly superseded sources; use targeted history reads for prior values.`);
  }
  if (bundle.goal.mismatch) hints.push(bundle.goal.mismatch.reason);
  if (bundle.intent.redacted) hints.push("session intent contained redacted content; the lens used the sanitized text only");
  if (bundle.intent.activeBy === "session-state") hints.push("session intent was loaded from session state, not this call's argument; pass a new intent to override or null to clear");
  if (bundle.intent.activeBy === "actor-scope") hints.push("session intent was inherited from actor-scope state; pass a new intent to override or null to clear");
  const hydration = bundle.diagnostics.hydration;
  const hydrationCollections = Object.entries(hydration.collections);
  const shortList = (names: string[]) => names.length <= 5 ? names.join(", ") : `${names.slice(0, 5).join(", ")} +${names.length - 5} more`;
  if (hydration.degraded) {
    const facets = hydration.degradedFacets?.length ? ` (${hydration.degradedFacets.join(", ")})` : "";
    hints.push(`context hydration degraded${facets}; use targeted reads/search before assuming missing state`);
  }
  const absentCollections = hydrationCollections
    .filter(([, status]) => status?.status === "absent")
    .map(([name]) => name);
  if (absentCollections.length > 0) hints.push(`context hydration absent for ${shortList(absentCollections)}; schema/table may not be deployed on this surface`);
  const windowedCollections = hydrationCollections
    .filter(([, status]) => status?.status === "windowed")
    .map(([name]) => name);
  if (windowedCollections.length > 0) hints.push(`context hydration windowed for ${shortList(windowedCollections)}; use include[] or targeted reads for exhaustive state`);
  if (bundle.diagnostics.counts.tools.truncated) hints.push("include 'tools' before invoking a connector that is not in toolHints");
  if (bundle.diagnostics.counts.documents.truncated) hints.push("include 'documents' or use document search for exhaustive file context");
  if (bundle.retrieval.truncated) hints.push("use include[] or a higher retrieval budget for exhaustive audit work");
  if (bundle.retrieval.execution.degraded) hints.push(`retrieval degraded from ${bundle.retrieval.execution.degradedFrom ?? "primary backend"} to ${bundle.retrieval.execution.arm}: ${bundle.retrieval.execution.reason ?? "reason unavailable"}`);
  const externalMemoryHint = renderExternalMemoryDegradationHint(bundle.retrieval.externalMemory);
  if (externalMemoryHint) hints.push(externalMemoryHint);
  if (bundle.diagnostics.counts.receipts.total > 0) hints.push("include 'receipts' when verifying execution provenance");
  const checkpointSuggestion = bundle.coachSuggestions.find((suggestion) => suggestion.action === "create-checkpoint");
  if (checkpointSuggestion) hints.push(`Coach: ${checkpointSuggestion.reason} Run: ${checkpointSuggestion.howTo.durablePath}`);
  return hints;
}

function normalizedTokens(value: string | undefined): string[] {
  return Array.from(new Set((value ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, " ").split(/\s+/).filter((token) => token.length >= 3)));
}

const TOOL_HINT_STOPWORDS = new Set([
  "agent",
  "agents",
  "and",
  "during",
  "full",
  "hub",
  "issue",
  "need",
  "needs",
  "order",
  "our",
  "over",
  "record",
  "records",
  "serai",
  "skill",
  "skills",
  "that",
  "the",
  "their",
  "this",
  "tool",
  "tools",
  "under",
  "while",
  "with",
  "you",
  "your"
]);

const TOOL_HINT_CONFLICTS: Array<{
  taskAny: string[];
  toolAny: string[];
}> = [
  {
    taskAny: ["refund", "refunds", "refunded", "refunding"],
    toolAny: ["chargeback", "contest", "dispute", "evidence"]
  },
  {
    taskAny: ["apex", "dns", "failover", "resolving"],
    toolAny: ["cache", "purge"]
  }
];

function normalizedToolHintTokens(value: string | undefined): string[] {
  return normalizedTokens(value).filter((token) => !TOOL_HINT_STOPWORDS.has(token));
}

function toolConflictPenalty(taskTokens: string[], toolTokens: string[], tuning?: HubTuning): number {
  const taskSet = new Set(taskTokens);
  const toolSet = new Set(toolTokens);
  return TOOL_HINT_CONFLICTS.some((conflict) =>
    conflict.taskAny.some((token) => taskSet.has(token)) &&
    conflict.toolAny.some((token) => toolSet.has(token))
  ) ? knobNumber("hints.toolConflictPenalty", tuning) : 0;
}

function goalBoostForTool(goal: GoalContext, tool: ToolCatalogEntry): number {
  if (!goal.active || !goal.profile) return 0;
  const aliases = [tool.id, tool.name, tool.name.replace(/\./g, "_"), tool.providerToolSlug].filter((item): item is string => Boolean(item));
  return Math.max(0, ...aliases.map((alias) => goal.profile?.toolBoosts[alias] ?? goal.profile?.toolBoosts[alias.toLowerCase()] ?? 0));
}

function toolHintWhy(parts: Pick<ToolHintCandidateDetail, "retrievalScore" | "goalBoost" | "taskScore" | "intentScore" | "conflictPenalty" | "riskPenalty">): string {
  if (parts.conflictPenalty > 0) return "conflict-adjusted";
  if (parts.retrievalScore > 0) return "retrieval-match";
  if (parts.goalBoost > 0) return "goal-boost";
  if (parts.taskScore > 0) return "task-match";
  if (parts.intentScore > 0) return "intent-match";
  if (parts.riskPenalty !== 0) return "risk-adjusted";
  return "catalog-order";
}

function selectToolHintCandidates(
  bundle: ContextBundle,
  options: number | ToolHintSelectionOptions = {}
): ToolHintCandidateDetail[] {
  const tuning = typeof options === "number" ? undefined : options.tuning;
  const limit = typeof options === "number"
    ? options
    : options.limit ?? knobNumber("hints.toolDefaultLimit", tuning);
  const taskTokens = normalizedToolHintTokens(bundle.task);
  // Intent tokens nudge tool ranking below retrieval matches and explicit Goal boosts.
  const intentTokens = bundle.intent.active ? bundle.intent.tokens.filter((token) => !TOOL_HINT_STOPWORDS.has(token)) : [];
  const retrievalToolIds = new Set(
    bundle.items
      .filter((item) => item.sourceKind === "tools")
      .map((item) => item.sourceId)
  );

  const ranked = bundle.tools
    .map((tool, index) => {
      const haystack = normalizedToolHintTokens([tool.name, tool.namespace, tool.providerToolSlug, tool.description].filter(Boolean).join(" "));
      const taskScore = taskTokens.filter((token) => haystack.includes(token)).length;
      const intentScore = intentTokens.filter((token) => haystack.includes(token)).length * knobNumber("hints.intentMultiplier", tuning);
      const goalBoost = goalBoostForTool(bundle.goal, tool);
      const coreHint = isCoreToolHintRef(tool.name);
      const lexicalGrounded = taskScore + intentScore + goalBoost > 0;
      const retrievalGrounded = retrievalToolIds.has(tool.id) && (tool.provider !== "native" || coreHint || lexicalGrounded);
      const retrievalScore = retrievalGrounded ? knobNumber("hints.toolRetrievalBoost", tuning) : 0;
      const conflictPenalty = toolConflictPenalty(taskTokens, haystack, tuning);
      const riskAdjustment = tool.riskLevel === "read"
        ? knobNumber("hints.toolReadRiskAdjustment", tuning)
        : tool.requiresApproval
          ? knobNumber("hints.toolApprovalRiskAdjustment", tuning)
          : 0;
      const riskPenalty = -riskAdjustment;
      const indexPenalty = index * knobNumber("hints.tieBreakPenalty", tuning);
      const totalScore = retrievalScore + goalBoost + taskScore + intentScore - conflictPenalty - riskPenalty - indexPenalty;
      return {
        id: tool.id,
        ref: tool.name,
        tool,
        name: tool.name,
        risk: tool.riskLevel,
        route: tool.provider === "native" ? "native" as const : "hub" as const,
        coreHint,
        taskScore,
        intentScore,
        goalBoost,
        retrievalScore,
        conflictPenalty,
        riskPenalty,
        indexPenalty,
        totalScore,
        why: toolHintWhy({ retrievalScore, goalBoost, taskScore, intentScore, conflictPenalty, riskPenalty }),
        selected: false as boolean
      };
    })
    .sort((left, right) => right.totalScore - left.totalScore || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const floor = knobNumber("hints.toolScoreFloor", tuning);
  let selectedCount = 0;

  return ranked.map((candidate) => {
    const belowFloor = !candidate.coreHint && candidate.totalScore < floor;
    const overLimit = selectedCount >= limit;
    const selected = !belowFloor && !overLimit;
    if (selected) selectedCount += 1;
    return {
      ...candidate,
      selected,
      ...(selected ? {} : { rejectReason: belowFloor ? "below-floor" as const : "over-limit" as const })
    };
  });
}

function contextFrameContractSummary(bundle: ContextBundle, purpose: ContextFramePurpose | undefined): ContextFrameContractSummary {
  const actor = bundle.actor ? {
    id: bundle.actor.id,
    label: bundle.actor.label,
    surface: bundle.actor.surface,
    runtimeFamily: bundle.actor.runtimeFamily,
    connectionMode: bundle.actor.connectionMode
  } : undefined;
  const approvalPosture = {
    defaultApprovalRisks: bundle.policy.defaultApprovalRisks,
    receiptRequired: true,
    skillForgeCloseoutRequired: bundle.skillForge.closeoutRequired,
    // Surface the active operating mode when one is set; omit entirely otherwise so a mode-less
    // frame summary is byte-identical to prior behavior.
    ...(bundle.policy.activeMode ? { activeMode: bundle.policy.activeMode } : {})
  };

  if (purpose === undefined || purpose === "boot") {
    return {
      operatingBoundary: bundle.operatingBrief,
      actor,
      access: bundle.actorAccess,
      approvalPosture,
      routeRules: {
        context: "Use hub_get_context_frame by default; use hub_get_context only for legacy adapters.",
        tools: TOOL_ROUTE_CONTRACT_MICRO,
        memoryProvider: "Use hub memory-provider routes; never persist raw provider keys in agent memory.",
        versions: "Record versions/checkpoints for durable resource changes."
      }
    };
  }

  return {
    operatingBoundary: `${[bundle.workspace.id, bundle.project?.id].filter(Boolean).join("/")} ${bundle.surface}`,
    actor,
    access: {
      ...bundle.actorAccess,
      note: bundle.actorAccess.role
        ? "Role active."
        : "No active workspace role."
    },
    approvalPosture,
    routeRules: {
      context: "hub_get_context_frame",
      tools: "hub_invoke_tool",
      memoryProvider: "hub vault://",
      versions: "hub versions"
    }
  };
}

function contextFrameStateSummary(
  bundle: ContextBundle,
  purpose: ContextFramePurpose | undefined,
  includeStateHeads: boolean,
  includeStateCounts: boolean
): ContextFrameV1["state"] {
  const collectionHeads = includeStateHeads
    ? (Object.fromEntries(
        Object.entries(bundle.state.collections).map(([name, state]) => [name, state.head])
      ) as ContextFrameV1["state"]["collectionHeads"])
    : ({} as ContextFrameV1["state"]["collectionHeads"]);
  if (purpose === undefined || purpose === "boot") {
    // Drop counts belong to the metadata tail, never the token-budgeted content body.
    const {
      droppedRelevantCount: _droppedRelevantCount,
      budgetDroppedRelevantCount: _budgetDroppedRelevantCount,
      selectionRejectedRelevantCount: _selectionRejectedRelevantCount,
      ...retrievalSummary
    } = bundle.retrieval;
    return {
      hash: bundle.stateHash,
      asOf: "",
      counts: includeStateCounts ? bundle.diagnostics.counts : {},
      collectionHeads,
      staleFlags: {
        truncatedCollections: bundle.diagnostics.truncatedCollections,
        retrievalDegraded: bundle.retrieval.execution.degraded
      },
      retrievalSummary
    };
  }

  return {
    hash: bundle.stateHash,
    asOf: "",
    counts: {},
    collectionHeads: {},
    staleFlags: {
      truncatedCollections: [],
      retrievalDegraded: bundle.retrieval.execution.degraded
    },
    retrievalSummary: {
      execution: bundle.retrieval.execution,
      cacheStatus: bundle.retrieval.cacheStatus,
      receiptCoverage: compactReceiptCoverage(bundle.retrieval.receiptCoverage)
    }
  };
}

function compactReceiptCoverage(
  coverage: Pick<ContextBundle["receiptCoverage"], "complete">
): Pick<ContextBundle["receiptCoverage"], "complete"> {
  return { complete: coverage.complete };
}

function contextFrameActiveRunsSummary(
  bundle: ContextBundle,
  purpose: ContextFramePurpose | undefined
): ContextFrameV1["activeRunsSummary"] {
  const entries = bundle.activeRunsSummary ?? [];
  if (entries.length === 0) return undefined;
  if (purpose !== "delegate" && purpose !== "liveness") return entries;
  return entries.map((entry) => ({
    runId: entry.runId,
    title: entry.title,
    status: entry.status
  })) as ContextFrameV1["activeRunsSummary"];
}

function contextFrameWorklogSummary(bundle: ContextBundle): ContextFrameV1["worklogDigest"] {
  const lines = bundle.worklogDigest ?? [];
  return lines.length > 0 ? lines.slice(0, 5) : undefined;
}

// D7: appliedTo reflects whether intent was active AND the stage ran — not whether it
// measurably changed the output (that would be flaky and expensive to compute).
function intentAppliedTo(bundle: ContextBundle): ContextFrameV1["intent"]["appliedTo"] {
  if (!bundle.intent.active) return [];
  return ["retrieval-query", "retrieval-budget", "tool-hints", "skill-hints"];
}

function emitHintsTrace(input: {
  collector?: BenchTraceCollector;
  bundle: ContextBundle;
  kind: "hints.skills" | "hints.tools";
  limit: number;
  floor?: number;
  candidates: BenchHintCandidate[];
  timingMs: number;
}): void {
  if (!input.collector?.enabled) return;
  input.collector.emit({
    at: input.bundle.asOf,
    workspaceId: input.bundle.contract.scope.workspaceId,
    projectId: input.bundle.contract.scope.projectId,
    actorId: input.bundle.contract.scope.actorId,
    surface: input.bundle.contract.scope.surface,
    decisionKind: input.kind,
    inputsRef: {
      stateHash: input.bundle.stateHash,
      contractHash: input.bundle.contractHash,
      contextSnapshotId: input.bundle.contextSnapshotId,
      goalId: input.bundle.goal.profile?.id,
      goalVersion: input.bundle.goal.version,
      intentHash: input.bundle.intent.hash
    },
    payload: {
      kind: input.kind,
      limit: input.limit,
      floor: input.floor,
      candidates: input.candidates
    },
    timingMs: input.timingMs
  });
}

function collectionManifest(bundle: ContextBundle): BenchCollectionManifest[] {
  return Object.entries(bundle.state.collections).map(([name, state]) => ({
    name,
    returnedIds: state.ids,
    head: state.head,
    total: state.count.total,
    returned: state.count.returned,
    truncated: state.count.truncated,
    limit: state.limit
  }));
}

const FRAME_RELEVANCE_COLLECTION_ORDER: RetrievalSourceKind[] = [
  "docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"
];

function frameCollectionDiagnostics(
  bundle: ContextBundle,
  renderedItems: readonly RetrievalItem[],
  sufficiencyThinFrame: boolean,
  tuning?: HubTuning
): ContextFrameV1["diagnostics"]["collections"] {
  const telemetryEnabled =
    knobNumber("frame.sufficiencyGateEnabled", tuning) > 0 ||
    knobNumber("retrieval.rerankMode", tuning) === 1 ||
    knobNumber("retrieval.relevanceFloor", tuning) > 0 ||
    knobNumber("retrieval.cosineFloor", tuning) > 0 ||
    knobNumber("retrieval.entityAnchorEnabled", tuning) > 0;
  if (!telemetryEnabled) return undefined;

  const base = bundle.retrieval.frameTelemetry?.collections ?? {};
  const renderedCounts = renderedItems.reduce<Partial<Record<RetrievalSourceKind, number>>>((counts, item) => {
    counts[item.sourceKind] = (counts[item.sourceKind] ?? 0) + 1;
    return counts;
  }, {});
  const bundleCounts = bundle.items.reduce<Partial<Record<RetrievalSourceKind, number>>>((counts, item) => {
    counts[item.sourceKind] = (counts[item.sourceKind] ?? 0) + 1;
    return counts;
  }, {});
  const judge = bundle.retrieval.frameRelevance?.judge;
  const collections: NonNullable<ContextFrameV1["diagnostics"]["collections"]> = {};
  for (const sourceKind of FRAME_RELEVANCE_COLLECTION_ORDER) {
    const telemetry = base[sourceKind];
    const candidateCount = telemetry?.candidateCount ?? bundleCounts[sourceKind] ?? 0;
    if (candidateCount === 0 && !telemetry) continue;
    const judgedCollection = (telemetry?.judgeCandidateCount ?? bundleCounts[sourceKind] ?? 0) > 0;
    collections[sourceKind] = {
      slotCount: sufficiencyThinFrame && judgedCollection ? 0 : (renderedCounts[sourceKind] ?? 0),
      floorRejections: telemetry?.floorRejections ?? 0,
      abstained: Boolean(
        telemetry?.abstained ||
        (sufficiencyThinFrame && judgedCollection) ||
        (bundle.retrieval.abstained && candidateCount > 0)
      ),
      judge: judge?.available && judgedCollection
        ? { used: true, sufficient: judge.sufficient, cacheHit: judge.cacheHit }
        : null,
      entityAnchorHits: telemetry?.entityAnchorHits ?? 0
    };
  }
  return collections;
}

function frameCompileOptions(input: ContextFrameInputWithPurpose, effectiveMaxFrameTokens: number | undefined): Record<string, unknown> {
  return {
    framePurpose: input.framePurpose,
    include: input.include ?? [],
    knownContractHash: input.knownContractHash ? "present" : "absent",
    maxFrameTokens: input.maxFrameTokens,
    effectiveMaxFrameTokens,
    executorBackends: input.executorBackends ? Object.keys(input.executorBackends).sort() : undefined
  };
}

function emitFrameCompileTrace(input: {
  collector?: BenchTraceCollector;
  bundle: ContextBundle;
  frame: ContextFrameV1;
  frameInput: ContextFrameInputWithPurpose;
  effectiveMaxFrameTokens: number | undefined;
  timingMs: number;
}): void {
  if (!input.collector?.enabled) return;
  const trimmedRetrievalTokens = input.frame.diagnostics.trimmed?.retrievalItems.reduce((sum, item) => sum + item.estimatedTokens, 0) ?? 0;
  const returnedRetrievalTokens = input.frame.retrieval.items.reduce((sum, item) => sum + item.tokenCount, 0);
  input.collector.emit({
    at: input.bundle.asOf,
    workspaceId: input.bundle.contract.scope.workspaceId,
    projectId: input.bundle.contract.scope.projectId,
    actorId: input.bundle.contract.scope.actorId,
    surface: input.bundle.contract.scope.surface,
    decisionKind: "frame.compile",
    inputsRef: {
      stateHash: input.bundle.stateHash,
      contractHash: input.bundle.contractHash,
      contextSnapshotId: input.bundle.contextSnapshotId,
      goalId: input.bundle.goal.profile?.id,
      goalVersion: input.bundle.goal.version,
      intentHash: input.bundle.intent.hash
    },
    payload: {
      kind: "frame.compile",
      framePurpose: input.frameInput.framePurpose,
      lifecycle: input.frameInput.lifecycle ?? input.bundle.contract.scope.lifecycle,
      eventName: input.frameInput.eventName ?? input.bundle.retrievalReceipt.eventName,
      options: frameCompileOptions(input.frameInput, input.effectiveMaxFrameTokens),
      contractHash: input.bundle.contractHash,
      stateHash: input.bundle.stateHash,
      contextSnapshotId: input.bundle.contextSnapshotId,
      contextRenderId: input.bundle.contextRenderId,
      retrievalReceiptId: input.bundle.retrievalReceiptId,
      collections: collectionManifest(input.bundle),
      ...(input.frame.diagnostics.collections
        ? { collectionRelevance: input.frame.diagnostics.collections }
        : {}),
      resourceVersionHeads: input.bundle.resourceVersionHeads,
      estimatedTokens: {
        // bodyTokens measures the WHOLE rendered frame; sections must decompose it,
        // so retrieval (per-item estimates) + rest (the remainder) — never overlap.
        total: input.frame.diagnostics.bodyTokens,
        bySection: {
          retrieval: returnedRetrievalTokens,
          rest: input.frame.diagnostics.bodyTokens - returnedRetrievalTokens
        }
      },
      // Dropped cost, deliberately outside estimatedTokens: trimmed items are not in the frame.
      ...(trimmedRetrievalTokens > 0 ? { trimmedRetrievalTokens } : {}),
      overBudget: input.frame.diagnostics.budget?.overBudget,
      droppedSections: input.frame.diagnostics.budget?.droppedSections,
      renderedFrameHash: sha256(JSON.stringify(input.frame))
    },
    timingMs: input.timingMs
  });
}

export function buildContextFrameFromBundle(
  bundle: ContextBundle,
  // P5.R7: executorBackends is injected by the host (mcp-server) — core never derives execution
  // selection inside the frame builder; it only surfaces the map the host hands it.
  input: ContextFrameInputWithPurpose = {},
  collector?: BenchTraceCollector
): ContextFrameV1 {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "context.frame",
    metadata: { source: "bundle", lifecycle: input.lifecycle, framePurpose: input.framePurpose }
  });
  try {
  if (input.maxFrameTokens !== undefined &&
      (typeof input.maxFrameTokens !== "number" || !Number.isFinite(input.maxFrameTokens))) {
    throw new Error("maxFrameTokens must be a finite number.");
  }
  const traceStartMs = collector?.enabled ? Date.now() : 0;
  const framePurpose = normalizeContextFramePurpose(input.framePurpose);
  const includes = contextFrameIncludes(input);
  const contractStatus: ContextFrameV1["contract"]["status"] =
    input.knownContractHash === bundle.contractHash
      ? "known"
      : input.knownContractHash
        ? "changed"
        : "included";
  const included: NonNullable<ContextFrameV1["included"]> = {};
  if (includes.has("contractBody")) included.contractBody = bundle.contract;
  if (includes.has("tools")) included.tools = bundle.tools;
  if (includes.has("versionLedger")) included.versionLedger = bundle.versionLedger;
  if (includes.has("receipts")) included.receipts = bundle.receipts;
  if (includes.has("checkpoints")) included.checkpoints = bundle.versionLedger.checkpoints;
  if (includes.has("agentDirectory")) included.agentDirectory = bundle.agentDirectory;
  if (includes.has("mcpConnections")) included.mcpConnections = bundle.mcpConnections;
  if (includes.has("skillForgeClusters")) included.skillForgeClusters = bundle.skillForge.clusters;
  if (includes.has("skillImprovements")) included.skillImprovements = bundle.skillImprovements;
  if (includes.has("goals")) included.goals = bundle.goals;
  if (includes.has("documents")) included.documents = bundle.documents.map((document) => renderAuthorityValue(document, "title"));
  if (includes.has("memories")) included.memories = bundle.memories.map((memory) => renderAuthorityValue(memory, "content"));
  if (includes.has("facts")) included.facts = bundle.facts.map((fact) => renderAuthorityValue(fact, "value"));
  if (includes.has("skills")) {
    const skillTaskTokens = normalizeSkillHintScorerTokens(bundle.relevanceTask ?? bundle.task);
    included.skills = bundle.skills.map((skill) => contextFrameSkillDescriptor(skill, skillTaskTokens));
  }

  const includeResources = framePurpose === undefined || framePurpose === "boot";
  const includeHydrationHints = framePurpose === undefined || framePurpose === "boot";
  const includeActiveRuns = framePurpose === undefined || framePurpose === "boot" || framePurpose === "delegate" || framePurpose === "liveness";
  const includeOpenHandoffs = framePurpose === undefined || framePurpose === "boot";
  const includeWorklogDigest = framePurpose === undefined || framePurpose === "boot" || framePurpose === "reanchor";
  // Operations-layer v1 (ADR §3.2): the pending-work queue is a boot/full-frame concern —
  // the lean diet frames (gate/liveness/delegate/reanchor) skip it to hold their token caps.
  const includePendingWork = framePurpose === undefined || framePurpose === "boot";
  const includeDeltaDigest = framePurpose === undefined || framePurpose === "boot";
  const includeToolHints = framePurpose === undefined || framePurpose === "boot" || framePurpose === "delegate";
  const includeSkillHints = includeToolHints;
  const includeGoal = framePurpose !== "gate" && framePurpose !== "liveness";
  const includeIntent = framePurpose !== "gate" && framePurpose !== "liveness";
  const includePersona = framePurpose === undefined || framePurpose === "boot";
  const sufficiencyGateEnabled = knobNumber("frame.sufficiencyGateEnabled", input.tuning) > 0;
  const frameRelevance = bundle.retrieval.frameRelevance;
  const sufficiencyThinFrame = sufficiencyGateEnabled &&
    frameRelevance?.judge.available === true &&
    frameRelevance.judge.sufficient === false;
  const evidencePresentationEnabled = knobNumber("frame.evidencePresentationEnabled", input.tuning) > 0;
  // Authority marking is independent of evidence presentation: the point of the split knob
  // is that supersession can reach the answer-bearing retrieval items on its own arm.
  const frameAuthority = frameAuthorityContext(bundle, input.tuning);
  const retrievalPreamble = frameRetrievalPreamble({
    evidencePresentationEnabled,
    insufficiencyHonestyEnabled: knobNumber("frame.insufficiencyHonestyEnabled", input.tuning) > 0,
    sufficiencyThinFrame
  });
  const includeFacetEnvelope = framePurpose === undefined || framePurpose === "boot";
  const includeContractBody = framePurpose === undefined
    ? contractStatus !== "known"
    : framePurpose === "boot" && contractStatus !== "known";
  const contractBody = includeContractBody
    ? framePurpose === "boot" && contractStatus === "included"
      ? microContractBody(bundle)
      : bundle.contract
    : undefined;
  const skillHintLimit = framePurpose === "delegate"
    ? knobNumber("hints.skillDelegateLimit", input.tuning)
    : knobNumber("hints.skillDefaultLimit", input.tuning);
  const toolHintLimit = framePurpose === "delegate"
    ? knobNumber("hints.toolDelegateLimit", input.tuning)
    : knobNumber("hints.toolDefaultLimit", input.tuning);
  const skillHintStartMs = collector?.enabled ? Date.now() : 0;
  const skillHintCandidates = includeSkillHints
    ? selectSkillHintCandidatesDetailed(bundle, {
        limit: skillHintLimit,
        tuning: input.tuning,
        ...(framePurpose === "delegate" ? { taskRole: "delegate" as const } : {}),
        // D2/D4: live ANN shortlist + injection-discipline exclusions when the host supplies them;
        // all default undefined so an un-wired caller keeps the byte-stable lexical+retrieval path.
        ...(input.skillHintAnnCandidates ? { annCandidates: input.skillHintAnnCandidates } : {}),
        ...(input.loadedSkillNames ? { loadedSkillNames: input.loadedSkillNames } : {}),
        ...(input.suppressSkillHintSlugs ? { suppressSkillSlugs: input.suppressSkillHintSlugs } : {})
      })
    : [];
  const untrustedEvidence = skillHintCandidates
    .filter((candidate) => candidate.selected)
    .map((candidate) => ({
      kind: "skill-hint" as const,
      name: candidate.name,
      skillId: candidate.skillId,
      slug: candidate.slug,
      why: candidate.why,
      pointer: {
        tool: "hub_read_context_resource" as const,
        rel: skillResourceRel(candidate.skillId),
        cli: `hub skill-get ${candidate.slug}`
      },
      score: candidate.score
    }));
  const legacySkillHints = (evidence: ContextFrameV1["untrustedEvidence"]): ContextFrameV1["skillHints"] =>
    evidence.map((hint) => ({
      name: hint.name,
      skillId: hint.skillId,
      slug: hint.slug,
      why: hint.why,
      loadPath: `serai://context/${bundle.contextSnapshotId}/${hint.pointer.rel}`,
      score: hint.score
    }));
  const selectedSkillIdsBeforeBudget = untrustedEvidence.map((hint) => hint.skillId);
  const selectedSkillSlugsBeforeBudget = untrustedEvidence.map((hint) => hint.slug);
  emitHintsTrace({
    collector,
    bundle,
    kind: "hints.skills",
    limit: skillHintLimit,
    floor: knobNumber("hints.skillScoreFloor", input.tuning),
    candidates: skillHintCandidates.map((candidate) => ({
      id: candidate.skillId,
      ref: candidate.slug,
      taskScore: candidate.taskScore,
      intentScore: candidate.intentScore,
      goalBoost: candidate.goalBoost,
      // F-BENCH-SKILL-HINT-TRACE-OMITS-RETRIEVAL: surface the semantic signal so a trace can
      // attribute a selection (and its "retrieval-match" why) to retrieval vs task/intent/goal.
      retrievalScore: candidate.retrievalScore,
      retrievalWeight: candidate.retrievalWeight,
      effectivenessScore: candidate.effectivenessScore,
      indexPenalty: candidate.indexPenalty,
      totalScore: candidate.totalScore,
      why: candidate.why,
      selected: candidate.selected,
      rejectReason: candidate.rejectReason
    })),
    timingMs: collector?.enabled ? Math.max(0, Date.now() - skillHintStartMs) : 0
  });
  const toolHintStartMs = collector?.enabled ? Date.now() : 0;
  const toolHintCandidates = includeToolHints
    ? selectToolHintCandidates(bundle, { limit: toolHintLimit, tuning: input.tuning })
    : [];
  const proxyToolSpecs = includeToolHints ? generateProxyToolSpecsFromTools(bundle.tools) : [];
  emitHintsTrace({
    collector,
    bundle,
    kind: "hints.tools",
    limit: toolHintLimit,
    candidates: toolHintCandidates.map((candidate) => ({
      id: candidate.id,
      ref: candidate.ref,
      taskScore: candidate.taskScore,
      intentScore: candidate.intentScore,
      goalBoost: candidate.goalBoost,
      retrievalScore: candidate.retrievalScore,
      conflictPenalty: candidate.conflictPenalty,
      riskPenalty: candidate.riskPenalty,
      indexPenalty: candidate.indexPenalty,
      totalScore: candidate.totalScore,
      why: candidate.why,
      selected: candidate.selected,
      rejectReason: candidate.rejectReason
    })),
    timingMs: collector?.enabled ? Math.max(0, Date.now() - toolHintStartMs) : 0
  });

  const projectAbout = projectAboutMicro(bundle);
  const projectAboutHashSource = projectAboutHashInput(bundle);
  const projectAboutHash = projectAbout && projectAboutHashSource ? sha256(projectAboutHashSource) : undefined;
  const personaMicro = includePersona ? personaFacetMicro(bundle) : undefined;
  const personaHashSource = includePersona ? personaFacetHashInput(bundle) : undefined;
  const personaHash = personaMicro && personaHashSource ? sha256(personaHashSource) : undefined;
  const toolRouteContractHash = sha256(TOOL_ROUTE_CONTRACT_MICRO);
  const deltaHash = includeDeltaDigest && bundle.deltaDigest ? sha256(bundle.deltaDigest) : undefined;
  const facetHashes = includeFacetEnvelope ? {
    contract: bundle.contractHash,
    ...(personaHash ? { persona: personaHash } : {}),
    ...(projectAboutHash ? { projectAbout: projectAboutHash } : {}),
    toolRouteContract: toolRouteContractHash,
    ...(deltaHash ? { delta: deltaHash } : {})
  } satisfies NonNullable<ContextFrameV1["facetHashes"]> : undefined;
  const facetStatusMap = includeFacetEnvelope && facetHashes ? Object.fromEntries(
    Object.entries(facetHashes).map(([id, hash]) => [
      id,
      facetStatus(id as ContextFrameFacetId, hash, input, contractStatus)
    ])
  ) as NonNullable<ContextFrameV1["facetStatus"]> : undefined;

  const rawFrameWithoutDiagnostics: Omit<ContextFrameV1, "diagnostics"> = {
    version: "context-frame.v1",
    scope: bundle.contract.scope,
    contextSnapshotId: bundle.contextSnapshotId,
    contractHash: bundle.contractHash,
    stateHash: bundle.stateHash,
    // livenessHash only rides anchor-establishing/staleness purposes; the lean delegate/gate
    // frames omit it to stay under their tight token caps (it is unused there).
    ...((framePurpose === undefined || framePurpose === "boot" || framePurpose === "liveness" || framePurpose === "reanchor") ? { livenessHash: bundle.livenessHash } : {}),
    facetHashes,
    facetStatus: facetStatusMap,
    contract: {
      hash: bundle.contractHash,
      status: contractStatus,
      summary: contextFrameContractSummary(bundle, framePurpose),
      body: contractBody as ContextFrameV1["contract"]["body"]
    },
    projectAbout: includeFacetEnvelope && projectAbout && projectAboutHash ? {
      status: facetStatusMap?.projectAbout ?? "included",
      hash: projectAboutHash,
      micro: projectAbout
    } : undefined,
    toolRouteContract: includeFacetEnvelope ? {
      status: facetStatusMap?.toolRouteContract ?? "included",
      hash: toolRouteContractHash,
      micro: TOOL_ROUTE_CONTRACT_MICRO
    } : undefined,
    retrieval: {
      ...(retrievalPreamble.header ? { header: retrievalPreamble.header } : {}),
      items: sufficiencyThinFrame
        ? []
        : bundle.items.map((item) => stripRetrievalResultOnlyFields(
            evidencePresentationEnabled
              ? presentRetrievalItemAsEvidence(bundle, item, frameAuthority)
              : item.sourceKind === "skills"
                ? projectPassiveSkillRetrievalItem(bundle, item)
                : markRetrievalItemAuthority(item, frameAuthority)
          )),
      citations: sufficiencyThinFrame ? [] : bundle.citations.map((citation) => citation.sourceKind === "skills"
        ? {
            ...citation,
            excerpt: undefined,
            scopePath: "skills/untrusted-evidence",
            semanticPath: "skill-metadata"
          }
        : citation),
      ...((sufficiencyThinFrame || (bundle.retrieval.abstained && bundle.items.length === 0))
        ? { abstention: FRAME_RELEVANCE_ABSTENTION_LINE }
        : {}),
      ...(retrievalPreamble.warning ? { warning: retrievalPreamble.warning } : {})
    },
    deltaDigest: includeDeltaDigest ? bundle.deltaDigest : undefined,
    goal: {
      active: includeGoal && bundle.goal.active,
      id: includeGoal ? bundle.goal.profile?.id : undefined,
      name: includeGoal ? bundle.goal.profile?.name : undefined,
      scope: includeGoal ? bundle.goal.profile?.scope : undefined,
      version: includeGoal ? bundle.goal.version : undefined,
      activeBy: includeGoal ? bundle.goal.activeBy : undefined,
      autoBound: includeGoal ? Boolean(bundle.goal.autoBound) : undefined,
      description: includeGoal ? bundle.goal.profile?.description : undefined,
      anchorsPreview: includeGoal ? bundle.goal.anchorsPreview : [],
      sourceWeightSummary: includeGoal ? bundle.goal.sourceWeightSummary : {},
      appliedResourceLinkCount: includeGoal ? bundle.retrieval.goal?.appliedResourceLinkCount : undefined,
      warning: includeGoal ? bundle.goal.mismatch : undefined,
      receiptCoverage: includeGoal && bundle.goal.active
        ? compactReceiptCoverage(bundle.goal.receiptCoverage ?? bundle.receiptCoverage)
        : undefined
    },
    intent: {
      // The session lens is resolved from the call/state independent of frame purpose (bundle.ts
      // resolveSessionIntent runs unconditionally). Surface its RESOLUTION truthfully — active,
      // tokensPreview, activeBy, redacted — even in a lean gate/liveness frame, so an agent that
      // passed --intent can confirm it was honored instead of seeing active:false and assuming it
      // was dropped (dogfood: "agents cannot tell whether their session lens was honored"). The
      // heavier text/hash/warning stay purpose-gated, and appliedTo stays [] for gate/liveness —
      // honest, because those purposes skip the retrieval/hint stages intent would otherwise bias.
      active: bundle.intent.active,
      text: includeIntent ? bundle.intent.text : undefined,
      hash: includeIntent ? bundle.intent.hash : undefined,
      tokensPreview: bundle.intent.tokensPreview,
      activeBy: bundle.intent.activeBy,
      inherited: includeIntent ? bundle.intent.inherited : undefined,
      redacted: bundle.intent.redacted,
      appliedTo: includeIntent ? intentAppliedTo(bundle) : [],
      warning: includeIntent ? bundle.intent.warning : undefined
    },
    memoryProvider: {
      provider: bundle.memoryProvider.provider,
      mode: bundle.memoryProvider.mode,
      capabilities: bundle.memoryProvider.capabilities,
      status: bundle.memoryProvider.connection?.status,
      credentialResolved: bundle.memoryProvider.credentialResolved,
      offloadRequired: bundle.memoryProvider.offloadRequired
    },
    operator: includePersona && bundle.operator.profile && bundle.operator.injection.enabled ? {
      profileId: bundle.operator.profile.id,
      preferredName: bundle.operator.profile.preferredName,
      handle: bundle.operator.profile.handle,
      roleSummary: bundle.operator.profile.roleSummary,
      languages: bundle.operator.profile.languages,
      timezone: bundle.operator.profile.timezone
    } : undefined,
    soul: includePersona && bundle.soul.profile && bundle.soul.injection.enabled ? {
      profileId: bundle.soul.profile.id,
      name: bundle.soul.profile.name,
      summary: bundle.soul.profile.summary,
      body: bundle.soul.profile.body,
      toneTags: bundle.soul.profile.toneTags,
      boundaries: bundle.soul.profile.boundaries,
      anchors: bundle.soul.profile.anchors
    } : undefined,
    toolHints: includeToolHints ? toolHintCandidates
      .filter((candidate) => candidate.selected)
      .map((candidate) => {
        const invoke = executableToolInvoke(candidate.tool, proxyToolSpecs);
        return {
          name: candidate.name,
          risk: candidate.risk,
          route: candidate.route,
          ...(invoke ? { invoke } : {})
        };
      }) : [],
    // Deprecated v1 bridge: preserve the original hard-reader shape without restoring authored
    // instruction bytes or a direct filesystem load path. Both projections derive from the same
    // passive evidence and the compatibility path still resolves through the governed resource.
    skillHints: legacySkillHints(untrustedEvidence),
    untrustedEvidence,
    // Keep volatile compile-time fields after stable/retrieved context so exact-prefix
    // prompt caches can reuse more of repeated full-frame hydrations.
    state: contextFrameStateSummary(bundle, framePurpose, input.includeStateHeads === true, input.includeStateCounts === true),
    included: Object.keys(included).length ? included : undefined,
    // SystemEval token lever: the materialized `resources` URI list (14 pointers, each
    // repeating the 64-char contextSnapshotId — ~870 tok, boot-only, re-injected on every
    // reboot) was fully redundant with `resourceResolver` below, which carries the tool, the
    // uriTemplate, and the rel list. The agent reconstructs any resource URI from the
    // template + the top-level contextSnapshotId. The phantom `resources?` field was never
    // produced here and had no runtime reader, so it was removed from ContextFrameV1
    // (Phase 0 hygiene); `resourceResolver` is the single canonical fetch contract.
    resourceResolver: includeResources ? {
      tool: "hub_read_context_resource",
      uriTemplate: "serai://context/{contextSnapshotId}/{rel}",
      rels: [...contextFrameSectionResourceRels]
    } : undefined,
    hydrationHints: includeHydrationHints ? contextFrameHydrationHints(bundle) : undefined,
    worklogDigest: includeWorklogDigest ? contextFrameWorklogSummary(bundle) : undefined,
    // P5.R5: one-call resume — surface in-flight runs + open handoffs (omitted when empty).
    activeRunsSummary: includeActiveRuns ? contextFrameActiveRunsSummary(bundle, framePurpose) : undefined,
    openHandoffsSummary: includeOpenHandoffs && bundle.openHandoffsSummary && bundle.openHandoffsSummary.length > 0 ? bundle.openHandoffsSummary : undefined,
    // Operations-layer v1 (ADR §3.2): pending work assigned to the actor (omitted when empty;
    // a budget drop is recorded in diagnostics.trimmed.spineBlocks — see dropSpineBlock below).
    pendingWork: includePendingWork ? bundle.pendingWork : undefined,
    // P5.R7: the host-injected executor capability manifest (omitted when not supplied).
    executorBackends: input.executorBackends
  };
  const frameWithoutDiagnostics = redactAgentVisibleValue(rawFrameWithoutDiagnostics) as Omit<ContextFrameV1, "diagnostics">;
  let body = JSON.stringify(frameWithoutDiagnostics);
  let bodyTokens = countTokens(body, "mixed");

  // P1 frame budgets are token-denominated across the full spine. On boot, compact the verbose
  // retrieval telemetry before trimming its evidence; retrieval items are then trimmed from the
  // lowest-ranked tail before lazy pointers and other spine/include blocks.
  let budget: ContextFrameV1["diagnostics"]["budget"];
  let trimmed: TrimmedFrameDiagnostics | undefined;
  const effectiveMaxFrameTokens = input.maxFrameTokens ?? defaultMaxFrameTokensForPurpose(
    framePurpose,
    contractStatus === "known",
    input.tuning,
    input.include
  );
  if (effectiveMaxFrameTokens !== undefined && effectiveMaxFrameTokens > 0) {
    trimmed = { retrievalItems: [], pointers: [], spineBlocks: [], includedSections: [] };
    const droppedSections: ContextFrameInclude[] = [];
    const droppedExplicitSections: ContextFrameInclude[] = [];
    // SP-9: explicitly requested include[] sections carry a reserved floor and, when even that
    // floor cannot fit, a structured per-section drop record. Both stay empty (and therefore
    // absent from the response) whenever the caller passed no include[], so the default frame
    // is byte-identical.
    const requestedFloors: ContextFrameRequestedIncludeFloor[] = [];
    const droppedRequested: ContextFrameRequestedIncludeDrop[] = [];
    // Tokens flooring shaved off each requested section, kept even after that section's floor
    // record is retracted by a later drop — it is the missing half of `fullSectionTokens`.
    const floorSavingsByRel = new Map<ContextFrameInclude, number>();
    const requestedFloorItems = requestedIncludeFloorItems(input.tuning);
    const sectionDropOrder = partitionFrameSectionDropOrder(input.tuning, includes);
    // The final remeasure() below (after every trim) is unconditional, so an under-budget
    // frame pays a second full-frame JSON.stringify+countTokens for nothing. Track whether
    // ANY trim helper actually mutated the frame and skip that final pass when nothing
    // changed — the initial body/bodyTokens stay authoritative. Set INSIDE every mutating
    // helper (never inferred from trimmed[]: suppressHydrationHints mutates without
    // populating a trimmed array). No-op when the frame trims; saves one tokenize otherwise.
    let frameMutated = false;
    const currentBaseHints = () => includeHydrationHints
      ? contextFrameHydrationHints(bundle)
      : [];
    // hydrationHints are dropped after the other default blocks but before explicitly-requested
    // includes. remeasure() OWNS the field: until suppressed it rebuilds the hints so the trim
    // note rides each measurement; once suppressed it removes the bulky base hints while retaining
    // compact honesty markers. This keeps the delivered frame equal to the measured frame and
    // trimmed.pointers truthful — previously a dropPointer call deleted hydrationHints only for
    // remeasure() to re-add them (larger, with the note), giving back the savings and lying.
    let suppressHydrationHints = false;
    // The drop hint rides every measurement, so the budget check sees the frame the agent
    // will actually receive — a hint appended after the loop could push it back over.
    const remeasure = () => {
      frameWithoutDiagnostics.skillHints = legacySkillHints(frameWithoutDiagnostics.untrustedEvidence);
      const baseHints = currentBaseHints();
      // SP-9: one bounded in-band marker per degraded explicit include. Floor markers precede
      // drop markers so the story reads "truncated ..." before "dropped ...", and a section that
      // ends up dropped has its floor record retracted, so the two sets never contradict.
      const explicitIncludeMarkers = [
        ...requestedFloors.map(explicitIncludeFloorMarker),
        ...droppedExplicitSections.map(explicitIncludeBudgetMarker)
      ];
      const trimmedParts = [
        trimmed!.retrievalItems.length ? `${trimmed!.retrievalItems.length} retrieval item(s)` : undefined,
        trimmed!.pointers.length ? `pointers ${trimmed!.pointers.join(", ")}` : undefined,
        trimmed!.spineBlocks.length ? `spine ${trimmed!.spineBlocks.join(", ")}` : undefined,
        droppedSections.length ? `included ${droppedSections.join(", ")}` : undefined
      ].filter(Boolean);
      const omittedSkills = trimmed!.spineBlocks.includes("untrustedEvidence") && frameWithoutDiagnostics.untrustedEvidence.length === 0
        ? selectedSkillSlugsBeforeBudget
        : [];
      const trimNote = omittedSkills.length > 0
        ? `trimmed to fit maxFrameTokens=${effectiveMaxFrameTokens}; skills omitted: ${omittedSkills.map((slug) => `hub skill-get ${slug}`).join(", ")}`
        : `trimmed to fit maxFrameTokens=${effectiveMaxFrameTokens}; see diagnostics.trimmed`;
      if (!includeHydrationHints) {
        if (explicitIncludeMarkers.length > 0) {
          frameWithoutDiagnostics.hydrationHints = explicitIncludeMarkers;
        } else {
          delete frameWithoutDiagnostics.hydrationHints;
        }
      } else if (suppressHydrationHints) {
        // Last resort: drop the (bulky) base hints to reclaim tokens, but keep the slim trim note
        // so the agent still knows the frame was degraded. The savings come from omitting
        // baseHints — NOT from re-adding [baseHints, note] (the original bug, which gave the
        // savings back and shipped a larger field than it claimed to have dropped).
        if (trimmedParts.length || explicitIncludeMarkers.length) {
          frameWithoutDiagnostics.hydrationHints = [...explicitIncludeMarkers, trimNote];
        } else {
          delete frameWithoutDiagnostics.hydrationHints;
        }
      } else if (trimmedParts.length || explicitIncludeMarkers.length) {
        frameWithoutDiagnostics.hydrationHints = [
          ...baseHints,
          ...explicitIncludeMarkers,
          trimNote
        ];
      } else if (baseHints.length > 0) {
        frameWithoutDiagnostics.hydrationHints = baseHints;
      } else {
        delete frameWithoutDiagnostics.hydrationHints;
      }
      body = JSON.stringify(frameWithoutDiagnostics);
      bodyTokens = countTokens(body, "mixed");
    };
    const recordTrimmedSpineBlock = (key: string) => {
      if (!trimmed!.spineBlocks.includes(key)) trimmed!.spineBlocks.push(key);
    };
    const slimBootRetrievalSummary = () => {
      if (bodyTokens <= effectiveMaxFrameTokens || framePurpose !== "boot") return;
      const summary = frameWithoutDiagnostics.state.retrievalSummary;
      const slim = {
        execution: summary.execution,
        cacheStatus: summary.cacheStatus,
        sourceCounts: summary.sourceCounts,
        receiptCoverage: compactReceiptCoverage(summary.receiptCoverage),
        ...(summary.truncated ? { truncated: summary.truncated } : {})
      };
      if (JSON.stringify(summary) === JSON.stringify(slim)) return;
      frameWithoutDiagnostics.state.retrievalSummary = slim;
      frameMutated = true;
      recordTrimmedSpineBlock("state.retrievalSummary");
      remeasure();
    };
    // Summary metadata is recoverable diagnostics; selected retrieval items are the answer-bearing
    // evidence. Give the existing boot-summary diet one chance to satisfy the cap before dropping
    // a ranked item, especially when a tight maxItems budget selected a complementary pair.
    slimBootRetrievalSummary();
    // If the ranked floor proves too large even after shedding default context, retry from
    // this state with zero retrieval items. Otherwise the failed floor would permanently shed
    // worklog and hints that fit once the oversized item is removed.
    const beforeRetrievalFloor = bodyTokens > effectiveMaxFrameTokens && frameWithoutDiagnostics.retrieval.items.length > 0 ? {
      frame: structuredClone(frameWithoutDiagnostics),
      trimmed: structuredClone(trimmed),
      frameMutated
    } : undefined;
    let restoreRetrievalPrefix: ((remainingCount: number) => void) | undefined;
    let originalRetrievalItemsCount = 0;
    const trimRetrievalPrefixByBinarySearch = () => {
      if (bodyTokens <= effectiveMaxFrameTokens || frameWithoutDiagnostics.retrieval.items.length === 0) return;
      const originalItems = [...frameWithoutDiagnostics.retrieval.items];
      originalRetrievalItemsCount = originalItems.length;
      const originalCitations = [...frameWithoutDiagnostics.retrieval.citations];
      const originalSummary = frameWithoutDiagnostics.state.retrievalSummary;
      const applyPrefix = (remainingCount: number) => {
        frameMutated = true;
        const kept = originalItems.slice(0, remainingCount);
        const removed = originalItems.slice(remainingCount);
        frameWithoutDiagnostics.retrieval.items = kept;
        const usedCitationIds = new Set(kept.map((item) => item.citationId));
        frameWithoutDiagnostics.retrieval.citations = originalCitations.filter((citation) => usedCitationIds.has(citation.id));
        trimmed!.retrievalItems = removed.slice().reverse().map((item) => ({
          id: item.id,
          sourceKind: item.sourceKind,
          sourceId: item.sourceId,
          estimatedTokens: item.tokenCount
        }));
        frameWithoutDiagnostics.state.retrievalSummary = removed.length > 0
          ? {
              ...originalSummary,
              truncated: true,
              sourceCounts: kept.reduce<NonNullable<ContextFrameV1["state"]["retrievalSummary"]["sourceCounts"]>>((counts, item) => {
                counts[item.sourceKind] = (counts[item.sourceKind] ?? 0) + 1;
                return counts;
              }, {})
            }
          : originalSummary;
        remeasure();
      };
      restoreRetrievalPrefix = applyPrefix;
      // Keep the highest-ranked answer while lower-priority defaults remain to shed.
      // The floor yields before boot persona blocks or caller-requested includes.
      let low = 1;
      let high = originalItems.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        applyPrefix(mid);
        if (bodyTokens <= effectiveMaxFrameTokens) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
      applyPrefix(low);
      while (low < originalItems.length) {
        applyPrefix(low + 1);
        if (bodyTokens <= effectiveMaxFrameTokens) {
          low += 1;
        } else {
          applyPrefix(low);
          break;
        }
      }
    };
    trimRetrievalPrefixByBinarySearch();
    // `resourceResolver` is NOT budget-dropped: since the materialized `resources` URI list
    // was removed (redundant), the resolver (tool + uriTemplate + rels, ~84 tok) is now the
    // SOLE fetch contract — the only way the agent can reach budget-dropped sections. Dropping
    // it would strand offloaded context. It is small enough that the spine/section trims below
    // absorb any remaining budget pressure.
    // hydrationHints are NOT dropped here — remeasure() owns them and suppresses them last (below).
    const dropSpineBlock = (key: "worklogDigest" | "openHandoffsSummary" | "activeRunsSummary" | "pendingWork" | "untrustedEvidence" | "toolHints") => {
      if (bodyTokens <= effectiveMaxFrameTokens) return;
      if (key === "activeRunsSummary" && (framePurpose === "delegate" || framePurpose === "liveness")) return;
      if (key === "toolHints" && framePurpose === "delegate") return;
      if (key === "toolHints" || key === "untrustedEvidence") {
        if (frameWithoutDiagnostics[key].length === 0) return;
        frameWithoutDiagnostics[key] = [];
      } else {
        if (frameWithoutDiagnostics[key] === undefined) return;
        delete frameWithoutDiagnostics[key];
      }
      frameMutated = true;
      if (!trimmed!.spineBlocks.includes(key)) trimmed!.spineBlocks.push(key);
      remeasure();
    };
    const dropFacetHash = (id: ContextFrameFacetId) => {
      if (frameWithoutDiagnostics.facetHashes?.[id] !== undefined) {
        delete frameWithoutDiagnostics.facetHashes[id];
        if (Object.keys(frameWithoutDiagnostics.facetHashes).length === 0) delete frameWithoutDiagnostics.facetHashes;
      }
      if (frameWithoutDiagnostics.facetStatus?.[id] !== undefined) {
        delete frameWithoutDiagnostics.facetStatus[id];
        if (Object.keys(frameWithoutDiagnostics.facetStatus).length === 0) delete frameWithoutDiagnostics.facetStatus;
      }
    };
    const dropBootSoftBlock = (key: "operator" | "soul" | "projectAbout" | "toolRouteContract" | "livenessHash") => {
      if (bodyTokens <= effectiveMaxFrameTokens || framePurpose !== "boot") return;
      if (frameWithoutDiagnostics[key] === undefined) return;
      delete frameWithoutDiagnostics[key];
      if (key === "operator" || key === "soul") dropFacetHash("persona");
      if (key === "projectAbout") dropFacetHash("projectAbout");
      if (key === "toolRouteContract") dropFacetHash("toolRouteContract");
      frameMutated = true;
      recordTrimmedSpineBlock(key);
      remeasure();
    };
    const dropBootFacetEnvelope = () => {
      if (bodyTokens <= effectiveMaxFrameTokens || framePurpose !== "boot") return;
      if (frameWithoutDiagnostics.facetHashes === undefined && frameWithoutDiagnostics.facetStatus === undefined) return;
      delete frameWithoutDiagnostics.facetHashes;
      delete frameWithoutDiagnostics.facetStatus;
      frameMutated = true;
      recordTrimmedSpineBlock("facetEnvelope");
      remeasure();
    };
    const slimBootContractSummary = () => {
      if (bodyTokens <= effectiveMaxFrameTokens || framePurpose !== "boot") return;
      const summary = contextFrameContractSummary(bundle, "gate");
      if (JSON.stringify(frameWithoutDiagnostics.contract.summary) === JSON.stringify(summary)) return;
      frameWithoutDiagnostics.contract.summary = summary;
      frameMutated = true;
      recordTrimmedSpineBlock("contractSummary");
      remeasure();
    };
    const trimSpineArrayTail = (key: "untrustedEvidence" | "toolHints", minRemaining: number) => {
      while (bodyTokens > effectiveMaxFrameTokens && frameWithoutDiagnostics[key].length > minRemaining) {
        frameWithoutDiagnostics[key].pop();
        frameMutated = true;
        recordTrimmedSpineBlock(key);
        remeasure();
      }
    };
    const dropIncludedSections = (dropOrder: readonly ContextFrameInclude[], explicit: boolean) => {
      for (const rel of dropOrder) {
        if (bodyTokens <= effectiveMaxFrameTokens) break;
        if (!frameWithoutDiagnostics.included || frameWithoutDiagnostics.included[rel] === undefined) continue;
        // SP-9: register the explicit drop marker BEFORE removing the section and remeasure, so
        // the measured before/after delta is the SECTION's own cost rather than the section
        // minus the honesty marker that replaces it. The delivered frame is identical either
        // way; only the reported `neededTokens`/`neededBytes` become truthful.
        let flooredToItems: number | undefined;
        let tokensBefore = bodyTokens;
        let bytesBefore = Buffer.byteLength(body);
        if (explicit) {
          const flooredAt = requestedFloors.findIndex((floor) => floor.rel === rel);
          // A section that ends up dropped was never "delivered at its floor": retract the floor
          // record so requestedFloors and droppedRequested stay disjoint and non-contradictory.
          if (flooredAt >= 0) flooredToItems = requestedFloors.splice(flooredAt, 1)[0]?.keptItems;
          droppedExplicitSections.push(rel);
          remeasure();
          tokensBefore = bodyTokens;
          bytesBefore = Buffer.byteLength(body);
        }
        delete frameWithoutDiagnostics.included[rel];
        frameMutated = true;
        droppedSections.push(rel);
        trimmed!.includedSections.push(rel);
        if (Object.keys(frameWithoutDiagnostics.included).length === 0) frameWithoutDiagnostics.included = undefined;
        remeasure();
        if (explicit) {
          const neededTokens = Math.max(0, tokensBefore - bodyTokens);
          droppedRequested.push({
            rel,
            reason: "budget",
            ...(flooredToItems !== undefined ? { flooredToItems } : {}),
            neededTokens,
            neededBytes: Math.max(0, bytesBefore - Buffer.byteLength(body)),
            // The delivered attempt plus whatever flooring had already shaved off it. For a
            // section that was never floored the map has no entry and the two costs coincide.
            fullSectionTokens: neededTokens + (floorSavingsByRel.get(rel) ?? 0),
            availableTokens: Math.max(0, effectiveMaxFrameTokens - bodyTokens)
          });
        }
      }
    };
    // SP-9 reserved floor. An explicitly requested include is the last content the budget
    // touches, but "last" used to still mean all-or-nothing: one delete removed the caller's
    // whole ask. Truncate array-valued requested sections to the reserved floor first, in the
    // tuned drop order (cheapest-to-lose first), so a requested section is removed only when
    // even its floor slice does not fit.
    const floorRequestedIncludes = () => {
      for (const rel of sectionDropOrder.explicit) {
        if (bodyTokens <= effectiveMaxFrameTokens) break;
        const value = frameWithoutDiagnostics.included?.[rel];
        if (!Array.isArray(value) || value.length <= requestedFloorItems) continue;
        // Register the floor marker BEFORE truncating (same discipline as the drop path), so the
        // measured delta is the cost of the ENTRIES removed, not the entries minus the marker
        // that announces their removal. The delivered frame is identical either way.
        requestedFloors.push({
          rel,
          keptItems: requestedFloorItems,
          droppedItems: value.length - requestedFloorItems,
          totalItems: value.length
        });
        frameMutated = true;
        remeasure();
        const tokensBeforeFloor = bodyTokens;
        (frameWithoutDiagnostics.included as Record<string, unknown>)[rel] = value.slice(0, requestedFloorItems);
        remeasure();
        // Kept even if this section is later dropped: `fullSectionTokens` on the drop record adds
        // this back to the floored slice's own cost, so a caller sizing a full-delivery retry
        // never has to guess what the truncated entries would have cost.
        floorSavingsByRel.set(rel, Math.max(0, tokensBeforeFloor - bodyTokens));
      }
    };
    const shedDefaultBlocks = (preserveBootPersona = false) => {
      trimSpineArrayTail("untrustedEvidence", 1);
      // Delegate frames reserve their compact tool/run contract ahead of skill hints.
      if (framePurpose === "delegate") dropSpineBlock("untrustedEvidence");
      dropSpineBlock("toolHints");
      dropSpineBlock("worklogDigest");
      dropSpineBlock("openHandoffsSummary");
      dropSpineBlock("activeRunsSummary");
      dropSpineBlock("pendingWork");
      if (framePurpose === "delegate") trimSpineArrayTail("toolHints", 1);
      if (framePurpose !== "delegate") dropSpineBlock("untrustedEvidence");
      // Default/implicit sections go before caller-requested include[] sections.
      dropIncludedSections(sectionDropOrder.implicit, false);
      // A ranked answer cannot displace the operator or soul. Let the caller rewind
      // the failed floor before continuing the normal zero-item shedding order.
      if (preserveBootPersona && framePurpose === "boot") return;
      dropBootSoftBlock("operator");
      dropBootSoftBlock("soul");
      dropBootSoftBlock("projectAbout");
      dropBootSoftBlock("toolRouteContract");
      dropBootFacetEnvelope();
      dropBootSoftBlock("livenessHash");
      slimBootContractSummary();
      slimBootRetrievalSummary();
      // Suppress bulky base hints before touching an explicit include. remeasure() retains
      // the compact trim note and any explicit-drop marker in the measured frame.
      if (bodyTokens > effectiveMaxFrameTokens) {
        suppressHydrationHints = true;
        frameMutated = true;
      }
      if (frameMutated) remeasure();
      if (framePurpose === "delegate") trimSpineArrayTail("toolHints", 1);
      if (bodyTokens > effectiveMaxFrameTokens && !suppressHydrationHints) {
        suppressHydrationHints = true;
        remeasure();
      }
    };
    shedDefaultBlocks(frameWithoutDiagnostics.retrieval.items.length > 0);
    if (bodyTokens > effectiveMaxFrameTokens && frameWithoutDiagnostics.retrieval.items.length > 0 && beforeRetrievalFloor && restoreRetrievalPrefix) {
      // The ranked floor yields before a caller-requested include[] floor (SP-9). Rewind
      // floor-driven shedding before trying zero items, so default context gets its normal
      // chance to fit instead of inheriting a failed floor's drops.
      for (const key of Object.keys(frameWithoutDiagnostics)) {
        delete (frameWithoutDiagnostics as Record<string, unknown>)[key];
      }
      Object.assign(frameWithoutDiagnostics, beforeRetrievalFloor.frame);
      trimmed = beforeRetrievalFloor.trimmed;
      frameMutated = beforeRetrievalFloor.frameMutated;
      suppressHydrationHints = false;
      droppedSections.length = 0;
      droppedExplicitSections.length = 0;
      requestedFloors.length = 0;
      droppedRequested.length = 0;
      floorSavingsByRel.clear();
      restoreRetrievalPrefix(0);
      shedDefaultBlocks();
    }
    // First try the reserved include floors. A full contract need not be demoted when
    // trimming the requested arrays is enough to fit the caller's cap.
    floorRequestedIncludes();
    // Preserve requested evidence before spending the remaining budget on the full contract.
    // A caller's explicit evidence request outranks a duplicate full contract: keep the compact
    // contract (micro body plus the gate summary, which drops the boot operating brief) and its
    // resolvable full-body pointer before any requested section is dropped.
    if (bodyTokens > effectiveMaxFrameTokens && sectionDropOrder.explicit.length > 0 &&
        frameWithoutDiagnostics.contract.body &&
        "version" in frameWithoutDiagnostics.contract.body &&
        frameWithoutDiagnostics.contract.body.version !== "context-contract-micro.v1") {
      frameWithoutDiagnostics.contract.body = microContractBody(bundle);
      frameWithoutDiagnostics.contract.summary = contextFrameContractSummary(bundle, "gate");
      frameMutated = true;
      recordTrimmedSpineBlock("contractBody");
      remeasure();
    }
    // Explicit include[] requests are the final droppable content. Their order still follows
    // frame.sectionDropOrder, and each unavoidable drop adds a bounded in-band honesty marker
    // before remeasurement so the delivered token accounting includes the marker itself.
    dropIncludedSections(sectionDropOrder.explicit, true);
    // Earlier spine and include drops can make room for ranked evidence cut by the first
    // prefix search. Restore the longest fitting prefix before finalizing diagnostics.
    if (restoreRetrievalPrefix && bodyTokens <= effectiveMaxFrameTokens) {
      let low = frameWithoutDiagnostics.retrieval.items.length;
      let high = originalRetrievalItemsCount;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        restoreRetrievalPrefix(mid);
        if (bodyTokens <= effectiveMaxFrameTokens) low = mid;
        else high = mid - 1;
      }
      restoreRetrievalPrefix(low);
    }
    if (requestedFloors.length > 0) trimmed.requestedFloors = requestedFloors;
    if (
      trimmed.retrievalItems.length === 0 &&
      trimmed.pointers.length === 0 &&
      trimmed.spineBlocks.length === 0 &&
      trimmed.includedSections.length === 0 &&
      requestedFloors.length === 0
    ) {
      trimmed = undefined;
    }
    budget = {
      scope: "frame",
      requested: {
        ...(input.maxFrameTokens !== undefined ? { maxFrameTokens: input.maxFrameTokens } : {}),
        ...(framePurpose !== undefined ? { framePurpose } : {})
      },
      effective: { maxFrameTokens: effectiveMaxFrameTokens },
      returned: { bodyTokens },
      truncated: trimmed !== undefined || bodyTokens > effectiveMaxFrameTokens,
      maxTokens: effectiveMaxFrameTokens,
      bodyTokens,
      droppedSections,
      overBudget: bodyTokens > effectiveMaxFrameTokens,
      // Present only on an explicit ask the budget could not honour, so `overBudget: true`
      // with zero delivered sections always names the sections and their measured cost.
      ...(droppedRequested.length > 0 ? { droppedRequested } : {})
    };
  }

  const requestDiagnostics = contextRequestDiagnosticsFromBundle(bundle, input);
  const compactHydration = input.maxFrameTokens !== undefined ||
    (input.verboseHydrationDiagnostics !== true && (framePurpose === "boot" ||
      (typeof input.budget === "string" ? input.budget === "low" : input.budget?.tier === "low")));
  const diagnostics = redactAgentVisibleValue({
    bodyBytes: Buffer.byteLength(body),
    bodyTokens,
    truncatedCollections: bundle.diagnostics.truncatedCollections,
    // Derive from the final delivery, so prefix trials and snapshot rollback cannot inflate
    // counts. Budget drops are total minus selection rejects: no duplicate budget counter.
    retrievalDrops: {
      droppedRelevantCount: bundle.retrieval.droppedRelevantCount + (trimmed?.retrievalItems.length ?? 0),
      selectionRejectedRelevantCount: bundle.retrieval.selectionRejectedRelevantCount ?? 0
    },
    // P1.A2: surface the retrieval execution arm + degradation structurally so agents
    // see recall-quality drops (pgvector → token overlap) without parsing prose hints.
    retrievalQuality: bundle.retrieval.execution,
    ...(bundle.retrieval.retrievalMaintenance
      ? { retrievalMaintenance: bundle.retrieval.retrievalMaintenance }
      : {}),
    // ctx-v3 T4: a mem0 drop (boot deadline / provider failure) is a silent recall gap —
    // mark it so the frame admits its own incompleteness. The deadline itself is untouched.
    ...(bundle.retrieval.externalMemory?.status === "degraded"
      ? {
          externalMemoryPending: {
            reason: bundle.retrieval.externalMemory.reason ?? "external memory degraded",
            retry: "explicit `hub context` read (keeps the full mem0 deadline)"
          }
        }
      : {}),
    ...(sufficiencyGateEnabled
      ? {
          relevanceJudge: frameRelevance
            ? {
                used: frameRelevance.judge.available,
                available: frameRelevance.judge.available,
                cacheHit: frameRelevance.judge.cacheHit,
                candidateIds: [...frameRelevance.candidateIds],
                ...(frameRelevance.judge.available
                  ? { sufficient: frameRelevance.judge.sufficient }
                  : { note: frameRelevance.judge.note })
              }
            : {
                used: false,
                available: false,
                cacheHit: false,
                candidateIds: bundle.items.map((item) => item.id),
                note: "Frame relevance judge unavailable: the async host did not prepare a judge result."
              }
        }
      : {}),
    ...(() => {
      const collections = frameCollectionDiagnostics(
        bundle,
        frameWithoutDiagnostics.retrieval.items,
        sufficiencyThinFrame,
        input.tuning
      );
      return collections ? { collections } : {};
    })(),
    ...(input.skillHintPlanTelemetry
      ? (() => {
          const selectedSkillIds = selectedSkillIdsBeforeBudget;
          const deliveredSkillIds = frameWithoutDiagnostics.untrustedEvidence.map((hint) => hint.skillId);
          const rejectionCounts = {
            belowFloor: skillHintCandidates.filter((candidate) => candidate.rejectReason === "below-floor").length,
            belowDominance: skillHintCandidates.filter((candidate) => candidate.rejectReason === "below-dominance").length,
            overLimit: skillHintCandidates.filter((candidate) => candidate.rejectReason === "over-limit").length,
            ...(() => {
              const belowSemanticQuality = skillHintCandidates.filter((candidate) => candidate.rejectReason === "below-semantic-quality").length;
              return belowSemanticQuality > 0 ? { belowSemanticQuality } : {};
            })(),
            ...(() => {
              const roleMismatch = skillHintCandidates.filter((candidate) => candidate.rejectReason === "role-mismatch").length;
              return roleMismatch > 0 ? { roleMismatch } : {};
            })()
          };
          const rejected = skillHintCandidates.filter((candidate) => !candidate.selected).length;
          const dropped = Math.max(0, selectedSkillIds.length - deliveredSkillIds.length);
          return {
            skillHintPlan: {
              ...input.skillHintPlanTelemetry,
              candidateCounts: {
                ...input.skillHintPlanTelemetry.candidateCounts,
                evaluated: skillHintCandidates.length,
                selected: selectedSkillIds.length,
                rejected,
                delivered: deliveredSkillIds.length,
                dropped
              },
              rejectionCounts,
              selectedSkillIds,
              deliveredSkillIds,
              ...(dropped > 0 && trimmed?.spineBlocks.includes("untrustedEvidence")
                ? { droppedReason: "budget" as const }
                : {})
            }
          };
        })()
      : {}),
    renderedAsOf: bundle.asOf,
    ...((requestDiagnostics || budget)
      ? {
          requestDiagnostics: {
            ...(requestDiagnostics ?? {}),
            ...(budget
              ? {
                  frame: {
                    requested: budget.requested,
                    effective: budget.effective,
                    returned: budget.returned,
                    truncated: budget.truncated
                  }
                }
              : {})
          }
        }
      : {}),
    ...(budget ? { budget } : {}),
    ...(trimmed ? { trimmed } : {}),
    hydration: compactHydration ? compactHydrationDiagnostics(bundle.diagnostics.hydration) : bundle.diagnostics.hydration
  }) as ContextFrameV1["diagnostics"] & { trimmed?: TrimmedFrameDiagnostics };

  const frame = {
    ...frameWithoutDiagnostics,
    diagnostics
  };
  if (input.maxFrameTokens !== undefined || compactHydration) {
    // The body cap is a content budget. Report the delivered frame envelope separately so
    // session-start can charge tool recommendations against the actual frame on the wire.
    frame.diagnostics.wireBytes = 0;
    frame.diagnostics.wireTokens = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      const wire = JSON.stringify(frame);
      const bytes = Buffer.byteLength(wire);
      const tokens = countTokens(wire, "mixed");
      if (bytes === frame.diagnostics.wireBytes && tokens === frame.diagnostics.wireTokens) break;
      frame.diagnostics.wireBytes = bytes;
      frame.diagnostics.wireTokens = tokens;
    }
  }
  emitFrameCompileTrace({
    collector,
    bundle,
    frame,
    frameInput: input,
    effectiveMaxFrameTokens,
    timingMs: collector?.enabled ? Math.max(0, Date.now() - traceStartMs) : 0
  });
  return frame;
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

export function buildContextFrame(dataset: HubDataset, input: ContextBundleInput, collector?: BenchTraceCollector): ContextFrameV1 {
  return buildContextFrameFromBundle(buildContextBundle(dataset, input, {}, collector), input as ContextFrameInputWithPurpose, collector);
}
/** Bound one-call bootstrap context compilation and abort its live I/O at the deadline. */
export async function runSessionStartContextWithDeadline<T>(
  build: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 8_000
): Promise<{ status: "complete"; value: T } | { status: "timeout"; timeoutMs: number }> {
  // Node coerces invalid/overflowing delays to an immediate timer. Keep the applied deadline
  // bounded and report it truthfully; an explicit finite zero remains an immediate deadline.
  const deadlineMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0 && timeoutMs <= 2_147_483_647
    ? timeoutMs
    : 8_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => build(controller.signal)).then((value) => ({ status: "complete" as const, value })),
      new Promise<{ status: "timeout"; timeoutMs: number }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new Error("session_start_deadline_exceeded"));
          resolve({ status: "timeout", timeoutMs: deadlineMs });
        }, deadlineMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
