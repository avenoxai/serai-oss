import { isProxy } from "node:util/types";
import { createResourceCreationTimeLookup, isAudienceReadable, isShareableResourceKind, resolveResourceViewer } from "../sharing.js";
import { documentChunkRetrievalRecordId, stableEmbeddingKeyForDocumentChunk } from "../documents/embedding-keys.js";
import { attachDocumentInjectionMetadata } from "../documents/lifecycle.js";
import { redactDiagnosticsValue } from "../diagnostics-redaction.js";
import { sha256 } from "../ids.js";
import { PROJECT_SAFE_SKILL_EVIDENCE_VIEWER, projectSkillImprovementForViewer } from "../skill-evidence-projection.js";
import { retainedReceiptSlice, type RetainedReceiptSlice } from "../receipt-slice.js";
import { parseTimestamp } from "./internal.js";
import { knobNumber } from "../tuning/accessors.js";
import { DEFAULT_TUNING } from "../tuning/defaults.js";
import type { HubTuning } from "../tuning/types.js";
import type {
  ContextBundleInput,
  HubDataset,
  MemoryRecord,
  ResourceVersionRecord,
  RetrievalSourceKind,
  ScopedResource,
  ShareableResourceKind,
  VersionedResourceKind,
  UUID
} from "../types.js";

/** Reserved id prefix for advisory memories projected from a live external recall. */
export const LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX = "retr_mem0_";

// ACL stamp written into a retrieval embedding row's `source_metadata`. The
// hybrid_retrieve_embeddings RPC (service-role / BYPASSRLS) re-resolves each row's
// audience live via can_read_resource_as_viewer keyed on this stamp, so a ceiling /
// audience change on the source governs its embeddings for free (sharing-modes-design
// Correction #8). A record with no shareable `resourceKind` (chats / compaction
// artifacts) carries NO stamp — the RPC lets it through and the TS post-filter re-gates
// it on ownership.
export interface RetrievalRecordAclStamp {
  aclResourceKind: ShareableResourceKind;
  aclResourceId: UUID;
}

// Single source of truth for the embedding-write ACL stamp. The Supabase store calls this
// at embedding-write time (supabase-store.ts buildRetrievalEmbeddingCandidates). Kept pure
// + exported so the no-silent-unstamp contract test can drive it across EVERY
// ShareableResourceKind without a live DB: a future kind added to ShareableResourceKind
// that does not propagate a `resourceKind` onto its retrieval record would fail to stamp
// here, and the ceiling/audience would silently not reach its embeddings.
export function retrievalRecordAclStamp(
  record: Pick<SearchableRecord, "resourceKind" | "resourceId" | "sourceId">
): RetrievalRecordAclStamp | undefined {
  if (!record.resourceKind) return undefined;
  return {
    aclResourceKind: record.resourceKind,
    aclResourceId: record.resourceId ?? record.sourceId
  };
}

export interface SearchableRecord extends ScopedResource {
  id: UUID;
  resourceKind?: ShareableResourceKind;
  resourceId?: UUID;
  // Owning actor for kinds with no shareable resourceKind (compaction artifacts, chats/hook
  // events, non-shareable resource-versions). recordIsAudienceReadable gates those on ownership.
  ownerActorId?: UUID;
  sourceKind: RetrievalSourceKind;
  sourceId: UUID;
  title: string;
  content: string;
  createdAt?: string;
  scopePath: string;
  semanticPath: string;
  metadata?: Record<string, unknown>;
}

function isInScope(resource: ScopedResource, workspaceId: string, projectId?: string): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

// World-validity is half-open: validUntil === now is expired. Legacy missing or malformed
// timestamps remain unbounded, matching direct hub memory reads.
export function isTemporallySearchable(record: { validAt?: string; invalidAt?: string; validUntil?: string }, now: Date): boolean {
  const nowMs = now.getTime();
  const validAtMs = parseTimestamp(record.validAt);
  if (validAtMs !== undefined && validAtMs > nowMs) return false;
  const invalidAtMs = parseTimestamp(record.invalidAt);
  if (invalidAtMs !== undefined && invalidAtMs <= nowMs) return false;
  const validUntilMs = parseTimestamp(record.validUntil);
  return validUntilMs === undefined || validUntilMs > nowMs;
}

// Version history is explicitly readable through versioning APIs. Default context must not
// resurrect an expired memory from an older snapshot or its current resource row.
export function isMemoryVersionTemporallySearchable(
  version: Pick<ResourceVersionRecord, "resourceKind" | "snapshot">,
  now: Date,
  memory?: MemoryRecord
): boolean {
  if (version.resourceKind !== "memory") return true;
  if (memory && !isTemporallySearchable(memory, now)) return false;
  const snapshot = version.snapshot;
  return isTemporallySearchable({
    validAt: typeof snapshot.validAt === "string" ? snapshot.validAt : undefined,
    invalidAt: typeof snapshot.invalidAt === "string" ? snapshot.invalidAt : undefined,
    validUntil: typeof snapshot.validUntil === "string" ? snapshot.validUntil : undefined
  }, now);
}

/** DEPRECATED single gate: it used to switch demotion AND annotation together, which made the
 * recorded conflict-family verdict unattributable. Kept as a compatibility alias so pinned bench
 * arms and workspace revisions that flip it keep their exact meaning. */
export const AUTHORITY_CONTEXT_ALIAS_KNOB = "retrieval.authorityContextEnabled";
/** Gates score demotion + re-sort of ranked records (and the exported item-list overload). */
export const AUTHORITY_DEMOTION_KNOB = "retrieval.authorityDemotionEnabled";
/** Gates authority annotation on bundle collections and on the retrieval evidence line. */
export const AUTHORITY_ANNOTATION_KNOB = "retrieval.authorityAnnotationEnabled";

export interface AuthorityGates {
  /** Demote superseded / low-confidence candidates before the budget walk. */
  demotion: boolean;
  /** Mark authority state on the presented evidence without removing anything. */
  annotation: boolean;
}

// Gate reads tolerate a PARTIAL tuning. `knobNumber` throws on a key the supplied map does not
// carry, and the whole point of this resolver is compatibility with tunings minted before the
// split — which cannot carry the successors — plus surfaces like the L2 prompt capsule that are
// handed hand-built knob maps. An absent gate key therefore reads its registry default rather than
// throwing; a tuning that carries only the deprecated alias still resolves to the alias's meaning.
function gateValue(key: string, tuning: HubTuning | undefined, defaults: HubTuning = DEFAULT_TUNING): number {
  if (!tuning?.knobs[key]) return knobNumber(key, defaults);
  return knobNumber(key, tuning);
}

// A resolved HubTuning carries no "was this overridden" provenance (applyTuningOverrides flattens
// the sparse override map onto the base registry), so "explicitly set" is read as "differs from
// the registry default". A successor that is on always wins, including when its registry default
// is non-zero. Otherwise an explicit off can veto an enabled default, while the deprecated alias
// remains the fallback for a successor left at its default.
function knobIsExplicit(
  key: string,
  tuning: HubTuning | undefined,
  defaults: HubTuning = DEFAULT_TUNING
): boolean {
  return gateValue(key, tuning, defaults) !== knobNumber(key, defaults);
}

export function resolveAuthorityGates(
  tuning?: HubTuning,
  defaults: HubTuning = DEFAULT_TUNING
): AuthorityGates {
  const alias = gateValue(AUTHORITY_CONTEXT_ALIAS_KNOB, tuning, defaults) > 0;
  const demotionOn = gateValue(AUTHORITY_DEMOTION_KNOB, tuning, defaults) > 0;
  const annotationOn = gateValue(AUTHORITY_ANNOTATION_KNOB, tuning, defaults) > 0;
  return {
    demotion: demotionOn || (!knobIsExplicit(AUTHORITY_DEMOTION_KNOB, tuning, defaults) && alias),
    annotation: annotationOn || (!knobIsExplicit(AUTHORITY_ANNOTATION_KNOB, tuning, defaults) && alias)
  };
}

/** Does not resolve scope/audience: callers must supply eligible rows. Native ranking uses searchable records. */
export function collectLiveSupersededIds(dataset: Pick<HubDataset, "facts" | "memories">, now = new Date()): Set<string> {
  const retiredIds = new Set<string>();
  for (const record of [...dataset.facts, ...dataset.memories]) {
    if (record.id.startsWith(LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX) || !isTemporallySearchable(record, now)) continue;
    // A fact excluded from retrieval cannot still exercise authority over a confirmed one.
    if ("provenance" in record && record.provenance === "inferred") continue;
    for (const supersededId of record.supersedes ?? []) {
      if (typeof supersededId === "string" && supersededId.length > 0 && supersededId !== record.id) {
        retiredIds.add(supersededId);
      }
    }
  }
  return retiredIds;
}

function temporalCreatedAt(record: { validAt?: string }, fallback: string | undefined, now: Date): string | undefined {
  const validAtMs = parseTimestamp(record.validAt);
  if (validAtMs !== undefined && validAtMs <= now.getTime()) return record.validAt;
  return fallback;
}

function recordText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? {});
}

/** Pass-scoped cache for pure diagnostics redaction. Descriptor fingerprints detect mutations. */
export class SearchableRecordRedactionMemo {
  readonly values = new Map<string, string>();
  traversals = 0;
}

// Fingerprint only inert data, without reading properties or invoking serialization hooks.
// Tags preserve undefined members, and object entries retain their insertion order: both affect
// diagnostic bytes. Unsupported shapes bypass reuse and keep the redactor's rejection behavior.
function recordRedactionFingerprint(value: unknown, seen = new WeakSet<object>()): string | undefined {
  if (value === undefined) return '["undefined"]';
  if (value === null) return '["null"]';
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify([typeof value, value]);
  }
  if (typeof value !== "object" || isProxy(value) || seen.has(value)) return undefined;
  seen.add(value);
  try {
    const entries: Array<[string, string]> = [];
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable) continue;
      if (typeof key !== "string" || !("value" in descriptor)) return undefined;
      const child = recordRedactionFingerprint(descriptor.value, seen);
      if (child === undefined) return undefined;
      entries.push([key, child]);
    }
    if (Array.isArray(value)) {
      const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
      // Only dense ordinary arrays qualify. Sparse/extra-property arrays are handled by the
      // existing redactor, whose numeric sorting and malformed-array rules stay authoritative.
      if (entries.length !== length || entries.some(([key], index) => key !== String(index))) return undefined;
      return `["array",[${entries.map(([, child]) => child).join(",")}]]`;
    }
    return `["object",[${entries.map(([key, child]) => `[${JSON.stringify(key)},${child}]`).join(",")}]]`;
  } finally {
    seen.delete(value);
  }
}

function redactedRecordText(value: unknown, memo?: SearchableRecordRedactionMemo): string | undefined {
  if (value === undefined || value === null) return undefined;
  // Standalone readers do no fingerprinting. A failed fingerprint must never stop redaction.
  let key: string | undefined;
  if (memo) {
    try {
      const fingerprint = recordRedactionFingerprint(value);
      if (fingerprint !== undefined) key = sha256(fingerprint);
    } catch {
      // Deep or unusual input still follows the pre-existing diagnostics path.
    }
  }
  const cached = key === undefined ? undefined : memo?.values.get(key);
  if (cached !== undefined) return cached;
  if (memo) memo.traversals += 1;
  const redacted = redactDiagnosticsValue(value);
  const text = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  if (key !== undefined) memo?.values.set(key, text);
  return text;
}

function sourceKindForResourceVersion(resourceKind: VersionedResourceKind): RetrievalSourceKind {
  switch (resourceKind) {
    case "document":
    case "context-source":
      return "docs";
    case "fact":
    case "memory":
    case "memory-provider":
      return "memories";
    case "skill":
      return "skills";
    case "integration":
    case "mcp-connection":
    case "project-tool-binding":
    case "session-extension-activation":
    case "tool":
      return "tools";
    default:
      return "repo_code";
  }
}

function resourceVersionHasPrimaryRetrievalSurface(resourceKind: VersionedResourceKind): boolean {
  return resourceKind === "document" || resourceKind === "context-source";
}

function contextSourceHasSearchableEvidence(
  dataset: HubDataset,
  sourceId: UUID,
  workspaceId: UUID,
  projectId: UUID | undefined,
  revisionById: Map<string, HubDataset["documentRevisions"][number]>,
  chunksByDocument: Map<string, HubDataset["documentChunks"]>
): boolean {
  return dataset.documents.some((document) => {
    if (document.contextSourceId !== sourceId || document.status !== "active" || !isInScope(document, workspaceId, projectId)) return false;
    const revision = revisionById.get(document.currentRevisionId);
    if (!revision || revision.documentId !== document.id) return false;
    return (chunksByDocument.get(document.id) ?? []).some((chunk) =>
      chunk.revisionId === revision.id && chunk.content.trim().length > 0
    );
  });
}

function recordIsAudienceReadable(
  dataset: HubDataset,
  input: ContextBundleInput,
  record: SearchableRecord,
  viewer: ReturnType<typeof resolveResourceViewer>,
  creationTimeOf: ReturnType<typeof createResourceCreationTimeLookup>
): boolean {
  // Worklog is an explicitly workspace/project-scoped shared ledger (its list API has the same
  // scope rule and no per-entry audience marking). Keep that contract when it joins retrieval;
  // other untyped records remain actor-private below.
  if (record.metadata?.kind === "worklog-entry") return true;
  if (!record.resourceKind) {
    // Compaction artifacts, chats/hook-events, and non-shareable resource-versions carry no
    // shareable resourceKind and are actor-private by construction (their builders only admit
    // actor-owned rows). Enforce that ownership in the audience layer too, so it is self-
    // defending and cannot silently leak if an upstream scope filter is ever relaxed.
    return isActorOwnedRecord(input.actorId, record.ownerActorId);
  }
  const resourceId = record.resourceId ?? record.sourceId;
  // A record's own `createdAt` is its retrieval recency (the current revision, `updatedAt`, the
  // last index run), not the resource's creation. The marking-completeness backstop may only be
  // handed the underlying resource's immutable creation time, or nothing (which fails closed).
  return isAudienceReadable({
    dataset,
    viewer,
    resource: {
      id: record.id,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      scope: record.scope,
      createdAt: creationTimeOf(record.resourceKind, resourceId)
    },
    resourceKind: record.resourceKind,
    resourceId
  });
}

function isActorOwnedRecord(actorId: UUID | undefined, ownerActorId: UUID | undefined): boolean {
  return Boolean(actorId && ownerActorId && actorId === ownerActorId);
}

function toolIsSearchable(tool: HubDataset["tools"][number], surface: ContextBundleInput["surface"]): boolean {
  if ((tool.status ?? "active") !== "active") return false;
  return !tool.allowedSurfaces?.length || tool.allowedSurfaces.includes(surface);
}

/**
 * Thrown when a caller that CANNOT survive an empty record set asks for one without an actor.
 *
 * Every searchable record is gated on the viewer resolved from `input.actorId`
 * (`resolveResourceViewer` -> `recordIsAudienceReadable`), so an actor-less call resolves an
 * owner-less, role-less viewer and EVERY record fails the audience gate: `buildSearchableRecords`
 * returns an empty array and says nothing. Whether that silence is a bug depends entirely on who
 * asked, which is why the precondition lives at the call sites and not inside the shared builder:
 *
 *   - DESTRUCTIVE — `buildRetrievalEmbeddingBackfillCandidates` enumerates the candidate set that
 *     an `authoritativeSource` run then treats as the whole truth: every live embedding row it did
 *     not enumerate is GC'd as an orphan. A zero-candidate enumeration there deletes the index it
 *     was asked to repair, so that caller raises this error instead.
 *   - ALREADY LOUD — the read path cannot reach retrieval actor-less through
 *     `buildContextBundle`: it resolves an actor from `input.actorId` or the surface and throws
 *     `CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE` when neither yields one, then passes the resolved id
 *     to retrieval (context/bundle.ts).
 *   - DELIBERATE — `retrieveForContextWithMem0LiveSearch` serves a frame for an actor-less input on
 *     purpose and reports it as `skipped: missing-actor`; provider absence is a STATE there, not an
 *     error, and that arm must keep returning a RetrievalResult.
 *
 * So a blanket throw inside the builder would break a documented degradation contract to guard a
 * path that is already guarded. `ContextBundleInput.actorId` stays optional for the callers that
 * legitimately have none.
 */
export class SearchableRecordsActorRequiredError extends Error {
  readonly code = "searchable_records_actor_required";

  constructor(message: string) {
    super(message);
    this.name = "SearchableRecordsActorRequiredError";
  }
}

/**
 * The single message every actor-precondition guard raises, so a caller can pin it by regex without
 * copying prose. Callers name themselves in `caller` (see `SearchableRecordsActorRequiredError`).
 */
export function searchableRecordsActorRequiredMessage(caller: string): string {
  return `${caller} requires an actorId: every searchable record is audience-gated on the viewer resolved from it, so an actor-less call can only enumerate zero records.`;
}

export function buildSearchableRecords(
  dataset: HubDataset,
  input: ContextBundleInput,
  now = new Date(),
  retainedReceipts?: RetainedReceiptSlice,
  redactionMemo?: SearchableRecordRedactionMemo
): SearchableRecord[] {
  // No actor precondition here on purpose — see SearchableRecordsActorRequiredError. An actor-less
  // call yields zero audience-readable records, which is correct for the arm that asks for one
  // (mem0 live search's missing-actor skip) and is refused by the caller that cannot survive it
  // (the embedding-backfill candidate enumeration).
  const workspaceId = input.workspaceId;
  const projectId = input.projectId;
  const receiptSlice = retainedReceipts ?? retainedReceiptSlice(dataset, { workspaceId, projectId });
  const records: SearchableRecord[] = [];
  const annotateMemoryOrigin = resolveAuthorityGates(input.tuning).annotation;
  const memoryById = new Map(dataset.memories.map(memory => [memory.id, memory]));
  const redactRecordText = (value: unknown) => redactedRecordText(value, redactionMemo);

  // Index revisions by id and chunks by document once, so source-evidence checks and
  // the per-document loop are O(docs + revisions + chunks), not O(docs x chunks).
  const revisionById = new Map(dataset.documentRevisions.map((item) => [item.id, item]));
  const chunksByDocument = new Map<string, typeof dataset.documentChunks>();
  for (const chunk of dataset.documentChunks) {
    const list = chunksByDocument.get(chunk.documentId);
    if (list) list.push(chunk);
    else chunksByDocument.set(chunk.documentId, [chunk]);
  }

  for (const source of dataset.contextSources.filter((item) => item.enabled && isInScope(item, workspaceId, projectId))) {
    if (!contextSourceHasSearchableEvidence(dataset, source.id, workspaceId, projectId, revisionById, chunksByDocument)) continue;
    records.push({
      id: `retr_docs_${source.id}`,
      resourceKind: "context-source",
      resourceId: source.id,
      workspaceId: source.workspaceId,
      projectId: source.projectId,
      scope: source.scope,
      sourceKind: source.type === "git-repo" ? "repo_code" : "docs",
      sourceId: source.id,
      title: source.name,
      content: [source.name, source.alias, source.type, redactRecordText(source.metadata)].filter(Boolean).join("\n"),
      createdAt: source.lastIndexedAt,
      scopePath: `context-sources/${source.type}/${source.alias ?? source.id}`,
      semanticPath: source.alias ?? source.name,
      metadata: { sourceType: source.type }
    });
  }

  for (const document of dataset.documents.filter((item) => item.status === "active" && isInScope(item, workspaceId, projectId))) {
    const revision = revisionById.get(document.currentRevisionId);
    if (!revision || revision.documentId !== document.id) continue;
    const chunks = (chunksByDocument.get(document.id) ?? [])
      .filter((item) => item.revisionId === revision.id)
      .sort((left, right) => left.chunkIndex - right.chunkIndex);
    for (const chunk of chunks) {
      records.push({
        id: documentChunkRetrievalRecordId(chunk),
        resourceKind: "document",
        resourceId: document.id,
        workspaceId: document.workspaceId,
        projectId: document.projectId,
        scope: document.scope,
        sourceKind: document.kind === "code" ? "repo_code" : "docs",
        sourceId: chunk.id,
        title: `${document.title}#${chunk.chunkIndex + 1}`,
        content: chunk.content,
        createdAt: revision.createdAt,
        scopePath: chunk.scopePath,
        semanticPath: chunk.semanticPath,
        metadata: {
          ...(chunk.metadata ?? {}),
          resourceKind: "document",
          documentId: document.id,
          revisionId: revision.id,
          chunkId: chunk.id,
          stableEmbeddingKey: stableEmbeddingKeyForDocumentChunk(chunk),
          chunkIndex: chunk.chunkIndex,
          contextSourceId: document.contextSourceId,
          mimeType: document.mimeType,
          documentKind: document.kind,
          ...attachDocumentInjectionMetadata(dataset, document)
        }
      });
    }
  }

  for (const memory of dataset.memories.filter((item) => isInScope(item, workspaceId, projectId))) {
    if (!isTemporallySearchable(memory, now)) continue;
    // The baseline provider merge reserves this id prefix for advisory recall rows.
    // Recognize it here without depending on the separate memory-lineage implementation.
    const externalRecall = memory.id.startsWith(LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX);
    records.push({
      id: `retr_memory_${memory.id}`,
      resourceKind: "memory",
      resourceId: memory.id,
      workspaceId: memory.workspaceId,
      projectId: memory.projectId,
      scope: memory.scope,
      sourceKind: "memories",
      sourceId: memory.id,
      title: `${memory.namespace}: ${memory.subject}`,
      content: memory.content,
      createdAt: temporalCreatedAt(memory, memory.createdAt, now),
      scopePath: memory.namespace,
      semanticPath: memory.subject,
      metadata: {
        provider: "mem0-narrow-memory-only",
        ...(externalRecall ? { authority: "external-recall" } : {}),
        namespace: memory.namespace,
        subject: memory.subject,
        confidence: memory.confidence,
        // Recorded origin is evidence, not verified operator identity or permission.
        ...(annotateMemoryOrigin ? { source: memory.source } : {}),
        validAt: memory.validAt,
        invalidAt: memory.invalidAt,
        // Mutable provider observations cannot retire hub-admitted evidence.
        ...(!externalRecall && memory.supersedes?.length ? { supersedes: memory.supersedes } : {})
      }
    });
  }

  for (const fact of dataset.facts.filter((item) => isInScope(item, workspaceId, projectId))) {
    if (!isTemporallySearchable(fact, now)) continue;
    if ((fact.provenance ?? "confirmed") === "inferred") continue; // INV1: never federate a guess as truth
    records.push({
      id: `retr_fact_${fact.id}`,
      resourceKind: "fact",
      resourceId: fact.id,
      workspaceId: fact.workspaceId,
      projectId: fact.projectId,
      scope: fact.scope,
      sourceKind: "memories",
      sourceId: fact.id,
      title: `${fact.entityType}:${fact.entityId} ${fact.predicate}`,
      content: fact.value,
      createdAt: temporalCreatedAt(fact, fact.createdAt, now),
      scopePath: `facts/${fact.entityType}/${fact.entityId}`,
      semanticPath: fact.predicate,
      metadata: {
        confidence: fact.confidence,
        source: fact.source,
        provenance: fact.provenance ?? "confirmed",
        structuredPrimary: true,
        validAt: fact.validAt,
        invalidAt: fact.invalidAt,
        ...(fact.supersedes?.length ? { supersedes: fact.supersedes } : {})
      }
    });
  }

  for (const entry of (dataset.worklogEntries ?? []).filter((item) => isInScope(item, workspaceId, projectId))) {
    records.push({
      id: `retr_worklog_${entry.id}`,
      workspaceId: entry.workspaceId,
      projectId: entry.projectId,
      scope: entry.scope,
      sourceKind: "receipts",
      sourceId: entry.id,
      title: `${entry.kind}: ${entry.title}`,
      content: [entry.title, entry.summary, redactRecordText(entry.refs)].filter(Boolean).join("\n"),
      createdAt: entry.recordedAt,
      scopePath: `worklog/${entry.kind}`,
      semanticPath: entry.title,
      metadata: {
        kind: "worklog-entry",
        worklogKind: entry.kind,
        actorId: entry.actorId,
        surface: entry.surface,
        refs: entry.refs ? redactDiagnosticsValue(entry.refs) : undefined,
        structuredPrimary: true
      }
    });
  }

  for (const receipt of receiptSlice.receipts) {
    records.push({
      id: `retr_receipt_${receipt.id}`,
      resourceKind: "receipt",
      resourceId: receipt.id,
      workspaceId: receipt.workspaceId,
      projectId: receipt.projectId,
      scope: receipt.projectId ? "project" : "global",
      sourceKind: "receipts",
      sourceId: receipt.id,
      title: `${receipt.toolName} ${receipt.status}`,
      // P1.A4: safeSummary digests give the record recallable substance — an agent can now
      // retrieve "what did that call do", not just that it ran. Already secret-scrubbed at
      // write (buildReceiptSafeSummary) and re-scrubbed before embedding.
      content: [
        receipt.toolName,
        receipt.status,
        receipt.safeSummary?.decision,
        receipt.safeSummary?.argDigest,
        receipt.safeSummary?.resultDigest,
        receipt.inputHash,
        receipt.outputHash,
        receipt.receiptHash,
        redactRecordText(receipt.metadata)
      ].filter(Boolean).join("\n"),
      createdAt: receipt.completedAt ?? receipt.startedAt,
      scopePath: `receipts/${receipt.toolName}`,
      semanticPath: `${receipt.toolName}#${receipt.sequence ?? receipt.id}`,
      metadata: {
        sequence: receipt.sequence,
        riskLevel: receipt.riskLevel,
        receiptCoverage: receiptSlice.coverage,
        receiptEvidenceApproximate: !receiptSlice.coverage.complete
      }
    });
  }

  for (const artifact of (dataset.compactionArtifacts ?? []).filter((item) => isInScope(item, workspaceId, projectId) && isActorOwnedRecord(input.actorId, item.actorId))) {
    records.push({
      id: `retr_compaction_${artifact.id}`,
      ownerActorId: artifact.actorId,
      workspaceId: artifact.workspaceId,
      projectId: artifact.projectId,
      scope: artifact.scope,
      sourceKind: "receipts",
      sourceId: artifact.id,
      title: artifact.title,
      content: [
        artifact.kind,
        artifact.summary,
        recordText(artifact.safeContent),
        artifact.sourceReceiptIds.join(" "),
        artifact.contentHash
      ].filter(Boolean).join("\n"),
      createdAt: artifact.createdAt,
      scopePath: `compaction/${artifact.kind}`,
      semanticPath: `${artifact.kind}/${artifact.title}`,
      metadata: {
        structuredPrimary: true,
        sourceRunId: artifact.sourceRunId,
        sourceReceiptIds: artifact.sourceReceiptIds,
        receiptId: artifact.receiptId
      }
    });
  }

  for (const integration of dataset.integrations.filter((item) => isInScope(item, workspaceId, projectId))) {
    records.push({
      id: `retr_integration_${integration.id}`,
      resourceKind: "integration",
      resourceId: integration.id,
      workspaceId: integration.workspaceId,
      projectId: integration.projectId,
      scope: integration.scope,
      sourceKind: "tools",
      sourceId: integration.id,
      title: integration.displayName,
      content: [
        integration.provider,
        integration.appSlug,
        integration.displayName,
        integration.providerConnectionId,
        integration.status,
        redactRecordText(integration.metadata)
      ].filter(Boolean).join("\n"),
      scopePath: `integrations/${integration.provider}/${integration.appSlug}`,
      semanticPath: integration.displayName,
      metadata: { provider: integration.provider, appSlug: integration.appSlug, structuredPrimary: true }
    });
  }

  for (const connection of dataset.mcpConnections.filter((item) => item.enabled && isInScope(item, workspaceId, projectId))) {
    records.push({
      id: `retr_mcp_${connection.id}`,
      resourceKind: "mcp-connection",
      resourceId: connection.id,
      workspaceId: connection.workspaceId,
      projectId: connection.projectId,
      scope: connection.scope,
      sourceKind: "tools",
      sourceId: connection.id,
      title: connection.name,
      content: [connection.name, connection.transport].filter(Boolean).join("\n"),
      createdAt: connection.createdAt,
      scopePath: `mcp/${connection.transport}`,
      semanticPath: connection.name,
      metadata: { transport: connection.transport, structuredPrimary: true }
    });
  }

  for (const event of dataset.hookEvents.filter((item) => isInScope(item, workspaceId, projectId) && isActorOwnedRecord(input.actorId, item.actorId))) {
    records.push({
      id: `retr_chat_${event.id}`,
      ownerActorId: event.actorId,
      workspaceId: event.workspaceId,
      projectId: event.projectId,
      scope: event.scope,
      sourceKind: "chats",
      sourceId: event.id,
      title: `${event.eventName}${event.toolName ? ` ${event.toolName}` : ""}`,
      content: [event.reason, event.toolName, redactRecordText(event.metadata)].filter(Boolean).join("\n"),
      createdAt: event.createdAt,
      scopePath: `hooks/${event.surface}`,
      semanticPath: `${event.eventName}/${event.toolName ?? "session"}`,
      metadata: { surface: event.surface, decision: event.decision }
    });
  }

  for (const note of (dataset.scratchpadNotes ?? []).filter((item) =>
    (item.status === "open" || item.status === "triaged") &&
    isInScope(item, workspaceId, projectId) &&
    isActorOwnedRecord(input.actorId, item.createdBy)
  )) {
    records.push({
      id: `retr_chat_scratchpad_${note.id}`,
      ownerActorId: note.createdBy,
      workspaceId: note.workspaceId,
      projectId: note.projectId,
      scope: note.scope,
      sourceKind: "chats",
      sourceId: note.id,
      title: `Scratchpad ${note.kind}: ${note.title}`,
      content: [
        note.kind,
        note.status,
        note.area,
        note.severity,
        note.title,
        note.body,
        note.agentLabel,
        note.sourceReceiptIds.join(" "),
        redactRecordText(note.metadata)
      ].filter(Boolean).join("\n"),
      createdAt: note.updatedAt,
      scopePath: `scratchpad/${note.surface}/${note.kind}`,
      semanticPath: `${note.area ?? "general"}/${note.title}`,
      metadata: {
        kind: "scratchpad-note",
        noteKind: note.kind,
        status: note.status,
        surface: note.surface,
        runtimeFamily: note.runtimeFamily,
        area: note.area,
        severity: note.severity,
        receiptIds: note.sourceReceiptIds,
        structuredPrimary: true
      }
    });
  }

  for (const skill of dataset.skills.filter((item) =>
    isInScope(item, workspaceId, projectId) && item.status !== "deprecated" && item.status !== "archived"
  )) {
    records.push({
      id: `retr_skill_${skill.id}`,
      resourceKind: "skill",
      resourceId: skill.id,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      sourceKind: "skills",
      sourceId: skill.id,
      title: skill.name,
      content: [skill.description, skill.triggerReason, skill.draftContent, redactRecordText(skill.evidence)].filter(Boolean).join("\n"),
      createdAt: skill.updatedAt,
      scopePath: `skills/${skill.name}`,
      semanticPath: skill.triggerReason,
      metadata: { status: skill.status, structuredPrimary: true }
    });
  }

  // ISO-2: these records feed embedding rows every reader of the project matches against, so they
  // index the SEC-05A project-safe projection for everyone (owner included), never raw evidence.
  const skillForgeClusterById = new Map((dataset.skillForgeClusters ?? []).map((cluster) => [cluster.id, cluster]));
  for (const rawImprovement of (dataset.skillImprovements ?? []).filter((item) =>
    (item.status === "open" || item.status === "in-progress") && isInScope(item, workspaceId, projectId)
  )) {
    const improvement = projectSkillImprovementForViewer(
      rawImprovement,
      PROJECT_SAFE_SKILL_EVIDENCE_VIEWER,
      rawImprovement.clusterId ? skillForgeClusterById.get(rawImprovement.clusterId) : undefined
    );
    records.push({
      id: `retr_skill_improvement_${improvement.id}`,
      resourceKind: "skill",
      resourceId: improvement.skillId ?? improvement.clusterId ?? improvement.id,
      workspaceId: improvement.workspaceId,
      projectId: improvement.projectId,
      scope: improvement.scope,
      sourceKind: "skills",
      sourceId: improvement.id,
      title: `Skill improvement: ${improvement.skillName} (${improvement.status})`,
      content: [
        improvement.skillName,
        improvement.status,
        improvement.skillId,
        improvement.clusterId,
        improvement.recommendedAction,
        ...improvement.sources.flatMap((source) => [source.kind, source.detail, source.evidence]),
        improvement.dismissReason
      ].filter(Boolean).join("\n"),
      createdAt: improvement.updatedAt,
      scopePath: `skills/${improvement.skillName}/improvements`,
      semanticPath: `${improvement.skillName}/${improvement.status}`,
      metadata: {
        kind: "skill-improvement",
        skillId: improvement.skillId,
        clusterId: improvement.clusterId,
        clusterRevision: improvement.clusterRevision,
        recommendedAction: improvement.recommendedAction,
        status: improvement.status,
        sourceKinds: improvement.sources.map((source) => source.kind),
        structuredPrimary: true
      }
    });
  }

  for (const tool of dataset.tools.filter((item) => isInScope(item, workspaceId, projectId) && toolIsSearchable(item, input.surface))) {
    records.push({
      id: `retr_tool_${tool.id}`,
      resourceKind: "tool",
      resourceId: tool.id,
      workspaceId: tool.workspaceId,
      projectId: tool.projectId,
      scope: tool.scope,
      sourceKind: "tools",
      sourceId: tool.id,
      title: tool.name,
      content: [tool.name, tool.namespace, tool.providerToolSlug, tool.description, JSON.stringify(tool.inputSchema)].filter(Boolean).join("\n"),
      scopePath: `tools/${tool.namespace}`,
      semanticPath: tool.name,
      metadata: { riskLevel: tool.riskLevel, structuredPrimary: true }
    });
  }

  for (const version of dataset.resourceVersions.filter((item) =>
    isInScope(item, workspaceId, projectId) &&
    isMemoryVersionTemporallySearchable(item, now, memoryById.get(item.resourceId)) &&
    !resourceVersionHasPrimaryRetrievalSurface(item.resourceKind) &&
    (isShareableResourceKind(item.resourceKind) || isActorOwnedRecord(input.actorId, item.actorId))
  )) {
    records.push({
      id: `retr_repo_${version.id}`,
      resourceKind: isShareableResourceKind(version.resourceKind) ? version.resourceKind : undefined,
      resourceId: version.resourceId,
      ownerActorId: version.actorId,
      workspaceId: version.workspaceId,
      projectId: version.projectId,
      scope: version.scope,
      sourceKind: sourceKindForResourceVersion(version.resourceKind),
      sourceId: version.id,
      title: version.resourceName,
      content: [version.changeSummary, recordText(version.snapshot)].join("\n"),
      createdAt: version.createdAt,
      scopePath: `${version.resourceKind}/${version.resourceId}`,
      semanticPath: `${version.resourceName}/v${version.version}`,
      metadata: { resourceKind: version.resourceKind, version: version.version }
    });
  }

  // Resolve the viewer ONCE — it is invariant across records for a given
  // (workspace, actor, project) — instead of per record inside the filter.
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  const creationTimeOf = createResourceCreationTimeLookup(dataset);
  return records.filter((record) => recordIsAudienceReadable(dataset, input, record, viewer, creationTimeOf));
}
