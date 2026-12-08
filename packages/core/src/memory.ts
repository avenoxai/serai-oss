import { randomUUID } from "node:crypto";
import { redactSecretsForEmbedding } from "./encryption.js";
import {
  audienceExceedsCeiling,
  createResourceMarking,
  findResourceMarking,
  isAudienceMutable,
  isAudienceReadable,
  resolveResourceMarking,
  resolveResourceViewer
} from "./sharing.js";
import { sha256 } from "./ids.js";
import { knobNumber } from "./tuning/index.js";
import type {
  HubDataset,
  MemoryAudienceTarget,
  MemoryMutationCandidate,
  MemoryPriorRelation,
  MemoryReconciliationErrorCode,
  MemoryRecord,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  ResourceMarking,
  ResourceScope,
  ToolInvocationOutboxRecord,
  UUID
} from "./types.js";

export const maxMemoryContentCharacters = knobNumber("memory.maxContentCharacters");

/**
 * A-4 — discriminant for why content was rejected as durable memory. The agent decides what to
 * do next; the hub never auto-routes or auto-persists. Stable string union so callers can branch
 * on `error.code` instead of regex-matching `.message`.
 */
export type MemoryClassificationCode =
  | "memory_too_large"
  | "secret_like"
  | "transient"
  | "procedural";

/**
 * A-4 — typed error raised by {@link assertSafeMemoryContent}. Carries a machine-readable `code`
 * plus the safe-destination suggestion as STRUCTURED data (`destinations`) rather than only prose.
 * `.message` stays byte-for-byte compatible with the historical plain-Error strings so existing
 * callers that read `.message` (or test against it) keep working.
 */
export class MemoryClassificationError extends Error {
  readonly code: MemoryClassificationCode;
  /** Non-empty list of where this content should live instead (e.g. "vault reference"). */
  readonly destinations: string[];
  /** For secret_like: the detected secret types. For transient/procedural: the matched shape. */
  readonly detail?: string;

  constructor(
    code: MemoryClassificationCode,
    message: string,
    destinations: string[],
    detail?: string
  ) {
    super(message);
    this.name = "MemoryClassificationError";
    this.code = code;
    this.destinations = destinations;
    this.detail = detail;
  }
}

export interface MemoryDraftInput {
  workspaceId: UUID;
  projectId?: UUID;
  namespace: string;
  subject: string;
  content: string;
  source?: MemoryRecord["source"];
  confidence?: number;
  validAt?: string;
  validUntil?: string;
  revision?: number;
  sourceReceiptIds?: UUID[];
  aliases?: string[];
  stableEntityRef?: { kind: string; id: string };
  relation?: MemoryPriorRelation;
  rationale?: string;
  tombstone?: boolean;
}

export interface HubMemoryReadInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  namespace?: string;
  limit?: number;
  now?: Date;
}

export interface HubMemorySearchInput extends HubMemoryReadInput {
  query: string;
  semanticScore?: (input: { query: string; memory: MemoryRecord }) => number | undefined;
}

export interface HubMemoryProvenance {
  createdAt: string;
  actor?: UUID;
}

export interface HubMemoryListItem {
  id: UUID;
  namespace: string;
  subject: string;
  snippet: string;
  provenance: HubMemoryProvenance;
}

export interface HubMemorySearchHit extends HubMemoryListItem {
  score: number;
  match: "exact" | "keyword" | "semantic";
}

export interface MemoryDeletionInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  memoryId: UUID;
  reason?: string;
}

export function assertSafeMemoryContent(content: string, label = "Memory content"): void {
  if (content.length > maxMemoryContentCharacters) {
    throw new MemoryClassificationError(
      "memory_too_large",
      `${label} exceeds ${maxMemoryContentCharacters} characters; store a cited document or vault reference instead.`,
      ["cited document", "vault reference"]
    );
  }
  const redacted = redactSecretsForEmbedding(content);
  if (redacted.redacted) {
    throw new MemoryClassificationError(
      "secret_like",
      `${label} contains secret-looking material (${redacted.types.join(", ")}); store a vault reference instead.`,
      ["vault reference"],
      redacted.types.join(", ")
    );
  }
  const transient = classifyTransientMemoryShape(content);
  if (transient) {
    throw new MemoryClassificationError(
      transient.code,
      `${label} looks like ${transient.shape}; store it as scratchpad, workflow state, a receipt, a document, or a skill instead.`,
      ["scratchpad", "workflow state", "a receipt", "a document", "a skill"],
      transient.shape
    );
  }
}

interface TransientClassification {
  code: Extract<MemoryClassificationCode, "transient" | "procedural">;
  shape: string;
}

function classifyTransientMemoryShape(content: string): TransientClassification | undefined {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lower = content.toLowerCase();

  if (looksLikeTransientTodo(lines, lower)) return { code: "transient", shape: "a transient todo/action list" };
  if (looksLikeLogDump(lines)) return { code: "transient", shape: "a transient log dump" };
  if (looksLikeProcedure(lines)) return { code: "procedural", shape: "procedural or runbook content" };
  return undefined;
}

function looksLikeTransientTodo(lines: string[], lower: string): boolean {
  if (lines.length === 0) return false;
  const hasTodoHeading = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:todo|todos|fixme|next steps?|action items?)\s*:/i.test(lower);
  const todoLines = lines.filter((line) =>
    /^(?:[-*]\s*)?(?:\[[ x]\]\s*)?(?:todo|fixme|next|follow[- ]?up|action item)\b[:\-\s]/i.test(line) ||
    /^(?:[-*]\s*)?\[[ x]\]\s+\S/.test(line)
  ).length;
  const taskListLines = lines.filter((line) =>
    /^(?:[-*]|\d+[.)])\s+(?:todo|fix|follow up|recheck|rerun|investigate|verify|ship|deploy|update|clean up)\b/i.test(line)
  ).length;
  return (hasTodoHeading && (todoLines + taskListLines) >= 1) || todoLines >= 2 || taskListLines >= 3;
}

function looksLikeLogDump(lines: string[]): boolean {
  if (lines.length < 3) return false;
  const logLines = lines.filter((line) =>
    /^(?:\d{4}-\d{2}-\d{2}[t\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\s+)?(?:\[[a-z]+\]\s*)?(?:trace|debug|info|warn|warning|error|fatal)\b[:\s]/i.test(line) ||
    /^\[[^\]]*(?:trace|debug|info|warn|warning|error|fatal)[^\]]*\]\s+/i.test(line) ||
    /\b(?:level|severity)=(?:trace|debug|info|warn|warning|error|fatal)\b/i.test(line)
  ).length;
  return logLines >= 3 && logLines / lines.length >= 0.5;
}

function looksLikeProcedure(lines: string[]): boolean {
  if (lines.length < 3) return false;
  const hasProcedureCue = lines.some((line) =>
    /^(?:#{1,6}\s*)?(?:.*\b(?:runbook|procedure|playbook|sop|operating procedure)\b|steps?\s*:|how to\b)/i.test(line)
  );
  const stepLines = lines.filter((line) =>
    /^(?:[-*]|\d+[.)])\s+(?:run|execute|open|click|type|copy|paste|set|create|add|update|delete|restart|deploy|verify|check|call|invoke|ssh|curl|pnpm|npm|git|docker)\b/i.test(line)
  ).length;
  const numberedLines = lines.filter((line) => /^\d+[.)]\s+\S/.test(line)).length;
  return (hasProcedureCue && stepLines >= 2) || (hasProcedureCue && numberedLines >= 3) || stepLines >= 4;
}

export function createMemoryRecord(input: MemoryDraftInput): MemoryRecord {
  assertSafeMemoryContent([input.namespace, input.subject, input.content].join("\n"), "Memory payload");
  const scope: ResourceScope = input.projectId ? "project" : "global";

  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    namespace: input.namespace,
    subject: input.subject,
    content: input.content,
    source: input.source ?? "agent",
    confidence: input.confidence ?? knobNumber("memory.defaultConfidence"),
    validAt: input.validAt,
    validUntil: input.validUntil,
    revision: input.revision ?? 1,
    sourceReceiptIds: input.sourceReceiptIds,
    aliases: input.aliases,
    stableEntityRef: input.stableEntityRef,
    relation: input.relation,
    rationale: input.rationale,
    tombstone: input.tombstone,
    createdAt: new Date().toISOString()
  };
}

/**
 * P5.R4 — the live (un-superseded) memories for a (namespace, subject) within a scope. A
 * record is "live" when it has no invalidAt stamp. Pure read over the dataset snapshot.
 */
export function findLiveMemoriesByNamespaceSubject(
  dataset: HubDataset,
  namespace: string,
  subject: string,
  workspaceId: UUID,
  projectId?: UUID
): MemoryRecord[] {
  return (dataset.memories ?? []).filter(
    (memory) =>
      memory.workspaceId === workspaceId &&
      (memory.projectId ?? undefined) === (projectId ?? undefined) &&
      memory.namespace === namespace &&
      memory.subject === subject &&
      !memory.invalidAt
  );
}

/**
 * P5.R4 — apply supersession for a memory about to be appended. Any live prior record for the
 * same (namespace, subject) in scope is stamped invalidAt = the new memory's createdAt, the new
 * memory links them via `supersedes`, and recall then surfaces only the current one. PURE over
 * the dataset (no store, no clock — the timestamp rides the memory). Excludes the memory itself
 * by id so re-appending a record on a ledger replay re-derives the same state deterministically.
 * Returns the ids it retired.
 */
export function applyMemorySupersession(dataset: HubDataset, memory: MemoryRecord): UUID[] {
  const priors = findLiveMemoriesByNamespaceSubject(
    dataset,
    memory.namespace,
    memory.subject,
    memory.workspaceId,
    memory.projectId
  ).filter((prior) => prior.id !== memory.id);
  if (priors.length === 0) return [];

  for (const prior of priors) {
    prior.invalidAt = memory.createdAt;
    prior.revision = (prior.revision ?? 1) + 1;
  }
  const priorIds = priors.map((prior) => prior.id);
  memory.supersedes = priorIds;
  return priorIds;
}

function memoryIsInScope(memory: MemoryRecord, workspaceId: UUID, projectId?: UUID): boolean {
  if (memory.workspaceId !== workspaceId) return false;
  if (memory.scope === "global") return true;
  return Boolean(projectId && memory.projectId === projectId);
}

function memoryIsLive(memory: MemoryRecord, now: Date): boolean {
  const nowMs = now.getTime();
  const validAtMs = memory.validAt ? Date.parse(memory.validAt) : Number.NaN;
  if (Number.isFinite(validAtMs) && validAtMs > nowMs) return false;
  const invalidAtMs = memory.invalidAt ? Date.parse(memory.invalidAt) : Number.NaN;
  if (Number.isFinite(invalidAtMs) && invalidAtMs <= nowMs) return false;
  const validUntilMs = memory.validUntil ? Date.parse(memory.validUntil) : Number.NaN;
  return !Number.isFinite(validUntilMs) || validUntilMs > nowMs;
}

function visibleLiveMemories(dataset: HubDataset, input: HubMemoryReadInput): MemoryRecord[] {
  const now = input.now ?? new Date();
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return dataset.memories.filter((memory) =>
    memoryIsInScope(memory, input.workspaceId, input.projectId) &&
    memoryIsLive(memory, now) &&
    (!input.namespace || memory.namespace === input.namespace) &&
    isAudienceReadable({
      dataset,
      viewer,
      resource: memory,
      resourceKind: "memory",
      resourceId: memory.id,
      now
    })
  );
}

function normalizedMemoryTokens(value: string): string[] {
  return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
}

function compactMemoryText(value: string): string {
  return normalizedMemoryTokens(value).join(" ");
}

function memorySnippet(memory: MemoryRecord): string {
  const compacted = memory.content.replace(/\s+/g, " ").trim();
  return compacted.length <= 240 ? compacted : `${compacted.slice(0, 237)}...`;
}

function memoryProvenance(dataset: HubDataset, memory: MemoryRecord): HubMemoryProvenance {
  const marking = findResourceMarking(dataset.resourceMarkings, "memory", memory.id, {
    workspaceId: memory.workspaceId,
    projectId: memory.projectId
  });
  return {
    createdAt: memory.createdAt,
    actor: marking?.createdBy ?? marking?.seatOwnerId
  };
}

function memoryListItem(dataset: HubDataset, memory: MemoryRecord): HubMemoryListItem {
  return {
    id: memory.id,
    namespace: memory.namespace,
    subject: memory.subject,
    snippet: memorySnippet(memory),
    provenance: memoryProvenance(dataset, memory)
  };
}

function boundedMemoryLimit(value: number | undefined): number {
  if (value === undefined) return 20;
  if (!Number.isInteger(value) || value < 1) throw new Error("Memory limit must be a positive integer.");
  return Math.min(value, 100);
}

/**
 * List live, audience-readable HUB memories. This deliberately reads dataset.memories rather than
 * the external mem0 provider and sorts newest-first so a fresh write is immediately observable.
 */
export function listHubMemories(dataset: HubDataset, input: HubMemoryReadInput): HubMemoryListItem[] {
  return visibleLiveMemories(dataset, input)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || left.id.localeCompare(right.id))
    .slice(0, boundedMemoryLimit(input.limit))
    .map((memory) => memoryListItem(dataset, memory));
}

/**
 * Search live HUB memories with an immediate exact/keyword leg and an optional real semantic leg.
 * The semantic callback is the embedding seam: callers with a vector cache/provider inject cosine
 * similarity, while fresh records remain findable synchronously even before an embedding exists.
 */
export function searchHubMemories(dataset: HubDataset, input: HubMemorySearchInput): HubMemorySearchHit[] {
  const query = input.query.trim();
  if (!query) throw new Error("Memory search query must not be empty.");
  const queryTokens = [...new Set(normalizedMemoryTokens(query))];
  const normalizedQuery = compactMemoryText(query);

  return visibleLiveMemories(dataset, input)
    .flatMap((memory): HubMemorySearchHit[] => {
      const haystackText = `${memory.subject}\n${memory.content}`;
      const normalizedHaystack = compactMemoryText(haystackText);
      const haystackTokens = new Set(normalizedMemoryTokens(haystackText));
      const keywordScore = queryTokens.length === 0
        ? 0
        : queryTokens.filter((token) => haystackTokens.has(token)).length / queryTokens.length;
      const exact = normalizedQuery.length > 0 && normalizedHaystack.includes(normalizedQuery);
      const semantic = input.semanticScore?.({ query, memory });
      const semanticScore = semantic !== undefined && Number.isFinite(semantic)
        ? Math.max(0, Math.min(1, semantic))
        : 0;
      const score = exact ? 1 : Math.max(keywordScore, semanticScore);
      if (score <= 0) return [];
      const match: HubMemorySearchHit["match"] = exact
        ? "exact"
        : semanticScore > keywordScore
          ? "semantic"
          : "keyword";
      return [{
        ...memoryListItem(dataset, memory),
        score: Number(score.toFixed(6)),
        match
      }];
    })
    .sort((left, right) =>
      right.score - left.score ||
      Date.parse(right.provenance.createdAt) - Date.parse(left.provenance.createdAt) ||
      left.id.localeCompare(right.id)
    )
    .slice(0, boundedMemoryLimit(input.limit));
}

/**
 * Build an already-invalid replacement record. Appending it through HubStore.appendMemory reuses
 * P5.R4: the target is stamped invalidAt and the tombstone receives supersedes=[target.id]. The
 * tombstone itself is never live, so delete needs no schema or physical row removal.
 */
export function createMemoryDeletionTombstone(dataset: HubDataset, input: MemoryDeletionInput): MemoryRecord {
  const target = dataset.memories.find((memory) =>
    memory.id === input.memoryId && memoryIsInScope(memory, input.workspaceId, input.projectId)
  );
  if (!target) throw new Error(`Memory ${input.memoryId} was not found in the hub store.`);
  if (target.invalidAt && Date.parse(target.invalidAt) <= Date.now()) {
    throw new Error(`Memory ${input.memoryId} is already deleted.`);
  }
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  if (!isAudienceMutable({
    dataset,
    viewer,
    resource: target,
    resourceKind: "memory",
    resourceId: target.id
  })) {
    throw new Error(`Memory ${input.memoryId} is not writable by the current actor.`);
  }
  const tombstone = createMemoryRecord({
    workspaceId: target.workspaceId,
    projectId: target.projectId,
    namespace: target.namespace,
    subject: target.subject,
    content: `Memory ${target.id} deleted.${input.reason ? ` Reason: ${input.reason}` : ""}`,
    source: "agent",
    confidence: target.confidence
  });
  tombstone.invalidAt = tombstone.createdAt;
  return tombstone;
}

export class MemoryReconciliationError extends Error {
  constructor(
    readonly code: MemoryReconciliationErrorCode,
    message: string
  ) {
    super(message);
    this.name = "MemoryReconciliationError";
  }
}

const MEMORY_OPERATIONS = new Set(["ADD", "UPDATE", "DELETE", "NOOP"]);
const MEMORY_RELATIONS = new Set(["equivalent", "supersedes", "contradictory", "unrelated", "uncertain"]);
const RETIRING_RELATIONS = new Set<MemoryPriorRelation>(["equivalent", "supersedes"]);
const MAX_MEMORY_PRIORS = 32;
const MAX_MEMORY_EVIDENCE = 32;
const MAX_MEMORY_ALIASES = 32;
const MAX_MEMORY_RATIONALE = 2_000;

function exactProject(left: UUID | undefined, right: UUID | undefined): boolean {
  return (left ?? undefined) === (right ?? undefined);
}

function requireIso(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new MemoryReconciliationError("invalid_proposal", `${label} must be an ISO timestamp.`);
  }
  return parsed;
}

function worldIntervalsOverlap(left: MemoryRecord, right: MemoryMutationCandidate): boolean {
  const leftStart = requireIso(left.validAt, "Prior validAt") ?? Number.NEGATIVE_INFINITY;
  const leftEnd = requireIso(left.validUntil, "Prior validUntil") ?? Number.POSITIVE_INFINITY;
  const rightStart = requireIso(right.validity?.validAt, "Candidate validAt") ?? Number.NEGATIVE_INFINITY;
  const rightEnd = requireIso(right.validity?.validUntil, "Candidate validUntil") ?? Number.POSITIVE_INFINITY;
  return leftStart < rightEnd && rightStart < leftEnd;
}

function validateAudienceTarget(target: MemoryAudienceTarget, binding: ReconcileMemoryTrustedBinding): void {
  if (target.audience === "seat-private" && !target.seatOwnerId) {
    throw new MemoryReconciliationError("invalid_proposal", "seat-private memory audience requires seatOwnerId.");
  }
  if (target.audience === "seat-crew" && !target.crewId) {
    throw new MemoryReconciliationError("invalid_proposal", "seat-crew memory audience requires crewId.");
  }
  if (target.audience === "project-shared" && !binding.projectId) {
    throw new MemoryReconciliationError("invalid_proposal", "project-shared memory audience requires project scope.");
  }
  if (audienceExceedsCeiling(target.audience, target.maxAudience)) {
    throw new MemoryReconciliationError("audience_intersection_empty", "Requested memory audience exceeds its ceiling.");
  }
}

function targetMarking(
  target: MemoryAudienceTarget,
  binding: ReconcileMemoryTrustedBinding,
  ownerId: UUID,
  resourceId: UUID,
  now: string
): ResourceMarking {
  validateAudienceTarget(target, binding);
  return createResourceMarking({
    workspaceId: binding.workspaceId,
    projectId: binding.projectId,
    resourceKind: "memory",
    resourceId,
    audience: target.audience,
    maxAudience: target.maxAudience,
    seatOwnerId: target.seatOwnerId,
    crewId: target.crewId,
    createdBy: ownerId,
    now
  });
}

function markingContains(
  dataset: HubDataset,
  source: ResourceMarking,
  target: ResourceMarking
): boolean {
  if (source.workspaceId !== target.workspaceId) return false;
  if (source.maxAudience && audienceExceedsCeiling(target.audience, source.maxAudience)) return false;
  switch (source.audience) {
    case "workspace-shared":
      return true;
    case "project-shared":
      return Boolean(source.projectId && target.projectId && source.projectId === target.projectId);
    case "seat-crew":
      if (target.audience === "seat-crew") return Boolean(source.crewId && source.crewId === target.crewId);
      if (target.audience !== "seat-private" || !source.crewId || !target.seatOwnerId) return false;
      return dataset.resourceCrewMembers.some((member) =>
        member.workspaceId === source.workspaceId &&
        member.crewId === source.crewId &&
        member.ownerId === target.seatOwnerId
      );
    case "seat-private":
      return target.audience === "seat-private" &&
        Boolean(source.seatOwnerId && source.seatOwnerId === target.seatOwnerId);
  }
}

function proposalResultFromSaga(
  saga: ToolInvocationOutboxRecord,
  proposalHash: string
): ReconcileMemoryResult | undefined {
  if (!saga.resultEnvelope) return undefined;
  if (saga.resultEnvelope.proposalHash !== proposalHash) {
    throw new MemoryReconciliationError("idempotency_conflict", "The memory idempotency key is bound to a different proposal.");
  }
  const result = saga.resultEnvelope.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new MemoryReconciliationError("identity_mismatch", "The memory saga result envelope is malformed.");
  }
  return { ...(result as ReconcileMemoryResult), idempotent: true };
}

/**
 * The required inputs a proposal does not carry at all, as the messages the sequential checks in
 * validateProposalShape would raise for each, in that same order. A present-but-malformed input
 * (over-long rationale, duplicate ids, a candidate on NOOP) is deliberately not listed here.
 */
function missingProposalInputs(proposal: ReconcileMemoryProposal): string[] {
  const missing: string[] = [];
  if (typeof proposal.rationale !== "string" || !proposal.rationale.trim()) {
    missing.push(`Memory rationale must be 1-${MAX_MEMORY_RATIONALE} characters.`);
  }
  const priorsPresent = Array.isArray(proposal.priors);
  if (!priorsPresent) missing.push(`Memory priors must contain at most ${MAX_MEMORY_PRIORS} rows.`);
  if (!Array.isArray(proposal.sourceReceiptIds) || proposal.sourceReceiptIds.length < 1) {
    missing.push(`Memory evidence must contain 1-${MAX_MEMORY_EVIDENCE} receipt ids.`);
  }
  if ((proposal.operation === "ADD" || proposal.operation === "UPDATE") && !proposal.candidate) {
    missing.push(`${proposal.operation} candidate shape is invalid.`);
  }
  if ((proposal.operation === "UPDATE" || proposal.operation === "DELETE") &&
      priorsPresent && proposal.priors.length === 0) {
    missing.push(`${proposal.operation} requires at least one prior.`);
  }
  return missing;
}

function validateProposalShape(proposal: ReconcileMemoryProposal): void {
  if (!MEMORY_OPERATIONS.has(proposal.operation)) {
    throw new MemoryReconciliationError("invalid_proposal", "Unknown memory mutation operation.");
  }
  // Several missing inputs are refused together so the caller repairs the proposal in one
  // round-trip. Zero or one falls through to the sequential checks below, unchanged.
  const missing = missingProposalInputs(proposal);
  if (missing.length > 1) throw new MemoryReconciliationError("invalid_proposal", missing.join(" "));
  if (!proposal.rationale?.trim() || proposal.rationale.length > MAX_MEMORY_RATIONALE) {
    throw new MemoryReconciliationError("invalid_proposal", `Memory rationale must be 1-${MAX_MEMORY_RATIONALE} characters.`);
  }
  if (!Array.isArray(proposal.priors) || proposal.priors.length > MAX_MEMORY_PRIORS) {
    throw new MemoryReconciliationError("invalid_proposal", `Memory priors must contain at most ${MAX_MEMORY_PRIORS} rows.`);
  }
  if (!Array.isArray(proposal.sourceReceiptIds) || proposal.sourceReceiptIds.length < 1 ||
      proposal.sourceReceiptIds.length > MAX_MEMORY_EVIDENCE) {
    throw new MemoryReconciliationError("invalid_proposal", `Memory evidence must contain 1-${MAX_MEMORY_EVIDENCE} receipt ids.`);
  }
  if (new Set(proposal.priors.map((prior) => prior.id)).size !== proposal.priors.length ||
      new Set(proposal.sourceReceiptIds).size !== proposal.sourceReceiptIds.length) {
    throw new MemoryReconciliationError("invalid_proposal", "Memory prior and evidence ids must be unique.");
  }
  for (const prior of proposal.priors) {
    if (!prior.id || !Number.isInteger(prior.expectedRevision) || prior.expectedRevision < 1 ||
        !MEMORY_RELATIONS.has(prior.relation)) {
      throw new MemoryReconciliationError("invalid_proposal", "Memory prior expectations are malformed.");
    }
  }
  const needsCandidate = proposal.operation === "ADD" || proposal.operation === "UPDATE";
  if (needsCandidate !== Boolean(proposal.candidate)) {
    throw new MemoryReconciliationError("invalid_proposal", `${proposal.operation} candidate shape is invalid.`);
  }
  if (proposal.operation === "UPDATE" && proposal.priors.length === 0) {
    throw new MemoryReconciliationError("invalid_proposal", "UPDATE requires at least one prior.");
  }
  if (proposal.operation === "DELETE" && proposal.priors.length === 0) {
    throw new MemoryReconciliationError("invalid_proposal", "DELETE requires at least one prior.");
  }
  if (proposal.operation === "ADD" && proposal.priors.some((prior) => RETIRING_RELATIONS.has(prior.relation))) {
    throw new MemoryReconciliationError("invalid_proposal", "ADD cannot claim an equivalent or superseding prior.");
  }
  if ((proposal.operation === "UPDATE" || proposal.operation === "DELETE") &&
      proposal.priors.some((prior) => !RETIRING_RELATIONS.has(prior.relation))) {
    throw new MemoryReconciliationError("invalid_proposal", `${proposal.operation} priors must be equivalent or supersedes.`);
  }
  if (proposal.operation === "DELETE" &&
      proposal.priors.some((prior) => prior.relation !== "supersedes")) {
    throw new MemoryReconciliationError("invalid_proposal", "DELETE priors must use supersedes.");
  }
  if (proposal.candidate) {
    if (!Number.isFinite(proposal.candidate.confidence) ||
        proposal.candidate.confidence < 0 || proposal.candidate.confidence > 1) {
      throw new MemoryReconciliationError("invalid_proposal", "Memory confidence must be between 0 and 1.");
    }
    if ((proposal.candidate.aliases?.length ?? 0) > MAX_MEMORY_ALIASES ||
        new Set(proposal.candidate.aliases ?? []).size !== (proposal.candidate.aliases?.length ?? 0)) {
      throw new MemoryReconciliationError("invalid_proposal", `Memory aliases must be unique and contain at most ${MAX_MEMORY_ALIASES} entries.`);
    }
    const start = requireIso(proposal.candidate.validity?.validAt, "Candidate validAt");
    const end = requireIso(proposal.candidate.validity?.validUntil, "Candidate validUntil");
    if (start !== undefined && end !== undefined && start >= end) {
      throw new MemoryReconciliationError("temporal_mismatch", "Memory validAt must precede validUntil.");
    }
    try {
      assertSafeMemoryContent(
        [proposal.candidate.namespace, proposal.candidate.subject, proposal.candidate.content].join("\n"),
        "Memory reconciliation payload"
      );
    } catch (error) {
      if (error instanceof MemoryClassificationError) {
        throw new MemoryReconciliationError("unsafe_content", error.message);
      }
      throw error;
    }
  }
}

export function validateMemoryProposalForPersistence(value: unknown): ReconcileMemoryProposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MemoryReconciliationError("invalid_proposal", "Memory reconciliation proposal must be an object.");
  }
  const proposal = value as ReconcileMemoryProposal;
  validateProposalShape(proposal);
  return structuredClone(proposal);
}

export function reconcileMemoryOnDataset(
  dataset: HubDataset,
  proposal: ReconcileMemoryProposal,
  binding: ReconcileMemoryTrustedBinding
): ReconcileMemoryResult {
  validateProposalShape(proposal);
  const proposalHash = sha256(proposal);
  const saga = (dataset.toolInvocationOutbox ?? []).find((item) => item.id === binding.sagaId);
  if (!saga ||
      saga.id !== binding.invocationId ||
      saga.workspaceId !== binding.workspaceId ||
      !exactProject(saga.projectId, binding.projectId) ||
      saga.actorId !== binding.actorId ||
      !exactProject(saga.sessionId, binding.sessionId) ||
      saga.toolName !== "hub.record_memory" ||
      saga.finalReceiptId !== binding.finalReceiptId ||
      saga.inputHash !== binding.inputHash ||
      saga.providerIdempotencyKey !== binding.idempotencyKey) {
    throw new MemoryReconciliationError("identity_mismatch", "Memory proposal does not match its trusted invocation saga.");
  }
  if (!saga.inputPayload || sha256(saga.inputPayload) !== proposalHash || binding.inputHash !== proposalHash) {
    throw new MemoryReconciliationError("identity_mismatch", "Memory proposal meaning does not match the persisted invocation payload.");
  }
  const replay = proposalResultFromSaga(saga, proposalHash);
  if (replay) return replay;
  if (saga.state !== "pending_effect") {
    throw new MemoryReconciliationError("identity_mismatch", `Memory saga is not pending: ${saga.state}.`);
  }

  const actor = dataset.actors.find((item) =>
    item.id === binding.actorId && item.workspaceId === binding.workspaceId
  );
  const viewer = resolveResourceViewer(dataset, binding.workspaceId, binding.actorId, {
    projectId: binding.projectId
  });
  if (!actor || !viewer.ownerId || !viewer.role ||
      (actor.projectId && actor.projectId !== binding.projectId) ||
      (!binding.projectId && Boolean(actor.projectId))) {
    throw new MemoryReconciliationError("identity_mismatch", "Memory actor is not authorized for the trusted scope.");
  }

  const receipts = proposal.sourceReceiptIds.map((id) => {
    const receipt = dataset.receipts.find((item) => item.id === id);
    if (!receipt) throw new MemoryReconciliationError("source_receipt_not_found", `Source receipt ${id} was not found.`);
    if (receipt.workspaceId !== binding.workspaceId ||
        (binding.projectId ? Boolean(receipt.projectId && receipt.projectId !== binding.projectId) : Boolean(receipt.projectId))) {
      throw new MemoryReconciliationError("source_receipt_scope_mismatch", `Source receipt ${id} is outside the memory scope.`);
    }
    if (receipt.status === "blocked" || receipt.status === "failed") {
      throw new MemoryReconciliationError("source_receipt_not_eligible", `Source receipt ${id} is not eligible evidence.`);
    }
    const resource = {
      id: receipt.id,
      workspaceId: receipt.workspaceId,
      projectId: receipt.projectId,
      scope: receipt.projectId ? "project" as const : "global" as const,
      createdAt: receipt.startedAt
    };
    if (!isAudienceReadable({
      dataset,
      viewer,
      resource,
      resourceKind: "receipt",
      resourceId: receipt.id
    })) {
      throw new MemoryReconciliationError("source_receipt_not_readable", `Source receipt ${id} is not readable by the actor.`);
    }
    return { receipt, marking: resolveResourceMarking(dataset, resource, "receipt", receipt.id) };
  });

  const priors = [...proposal.priors]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((expected) => {
      const memory = dataset.memories.find((item) => item.id === expected.id);
      if (!memory) throw new MemoryReconciliationError("prior_not_found", `Memory prior ${expected.id} was not found.`);
      if (memory.workspaceId !== binding.workspaceId || !exactProject(memory.projectId, binding.projectId)) {
        throw new MemoryReconciliationError("prior_scope_mismatch", `Memory prior ${expected.id} is outside the mutation scope.`);
      }
      const marking = findResourceMarking(dataset.resourceMarkings, "memory", memory.id, {
        workspaceId: binding.workspaceId,
        projectId: binding.projectId
      });
      if (!marking) throw new MemoryReconciliationError("prior_audience_unknown", `Memory prior ${expected.id} has no explicit audience.`);
      if (!isAudienceReadable({ dataset, viewer, resource: memory, resourceKind: "memory", resourceId: memory.id })) {
        throw new MemoryReconciliationError("prior_not_readable", `Memory prior ${expected.id} is not readable by the actor.`);
      }
      if (!isAudienceMutable({ dataset, viewer, resource: memory, resourceKind: "memory", resourceId: memory.id })) {
        throw new MemoryReconciliationError("prior_not_mutable", `Memory prior ${expected.id} is not mutable by the actor.`);
      }
      return { expected, memory, marking };
    });

  const inherited = priors[0]?.marking;
  const audience = proposal.candidate?.audience ?? (inherited ? {
    audience: inherited.audience,
    seatOwnerId: inherited.seatOwnerId,
    crewId: inherited.crewId,
    maxAudience: inherited.maxAudience
  } : {
    audience: "seat-private" as const,
    seatOwnerId: viewer.ownerId
  });
  const prospectiveMarking = targetMarking(
    audience,
    binding,
    viewer.ownerId,
    binding.sagaId,
    new Date().toISOString()
  );
  for (const source of [...priors.map((item) => item.marking), ...receipts.map((item) => item.marking)]) {
    if (!markingContains(dataset, source, prospectiveMarking)) {
      throw new MemoryReconciliationError("audience_intersection_empty", "Requested memory audience exceeds prior or evidence visibility.");
    }
  }

  const conflicts = priors
    .filter(({ expected, memory }) => (memory.revision ?? 1) !== expected.expectedRevision || Boolean(memory.invalidAt))
    .map(({ expected, memory }) => ({
      id: memory.id,
      expectedRevision: expected.expectedRevision,
      actualRevision: memory.revision ?? 1
    }));
  if (conflicts.length > 0) {
    const result: ReconcileMemoryResult = {
      status: "stale",
      code: "stale_revision",
      conflicts,
      sagaId: saga.id,
      idempotent: false
    };
    saga.state = "no_effect_observed";
    saga.resultEnvelope = { proposalHash, disposition: "stale", result };
    saga.updatedAt = new Date().toISOString();
    return result;
  }

  if (proposal.operation === "UPDATE" && proposal.candidate &&
      priors.some(({ memory }) => !worldIntervalsOverlap(memory, proposal.candidate!))) {
    throw new MemoryReconciliationError("temporal_mismatch", "A retiring memory prior has a disjoint world-validity interval.");
  }

  if (proposal.operation === "NOOP") {
    const result: ReconcileMemoryResult = {
      status: "noop",
      operation: "NOOP",
      observed: [...proposal.priors],
      sagaId: saga.id,
      idempotent: false
    };
    saga.state = "no_effect_observed";
    saga.resultEnvelope = { proposalHash, disposition: "accepted_noop", result };
    saga.updatedAt = new Date().toISOString();
    return result;
  }

  const now = new Date().toISOString();
  const newId = randomUUID();
  const marking = targetMarking(audience, binding, viewer.ownerId, newId, now);

  const candidate = proposal.candidate;
  const memory = candidate
    ? createMemoryRecord({
        workspaceId: binding.workspaceId,
        projectId: binding.projectId,
        namespace: candidate.namespace,
        subject: candidate.subject,
        content: candidate.content,
        source: candidate.source,
        confidence: candidate.confidence,
        validAt: candidate.validity?.validAt,
        validUntil: candidate.validity?.validUntil,
        revision: 1,
        sourceReceiptIds: [...proposal.sourceReceiptIds],
        aliases: candidate.aliases,
        stableEntityRef: candidate.stableEntityRef,
        relation: proposal.priors[0]?.relation,
        rationale: proposal.rationale
      })
    : createMemoryRecord({
        workspaceId: binding.workspaceId,
        projectId: binding.projectId,
        namespace: priors[0]!.memory.namespace,
        subject: priors[0]!.memory.subject,
        content: `Memory ${priors.map((item) => item.memory.id).join(", ")} deleted.`,
        source: "agent",
        confidence: priors[0]!.memory.confidence,
        revision: 1,
        sourceReceiptIds: [...proposal.sourceReceiptIds],
        relation: "supersedes",
        rationale: proposal.rationale,
        tombstone: true
      });
  memory.id = newId;
  // ADD priors are comparison evidence, not replacement authority.
  const retired = proposal.operation === "ADD" ? [] : priors.map(({ memory: prior }) => {
    prior.invalidAt = now;
    prior.revision = (prior.revision ?? 1) + 1;
    return { id: prior.id, revision: prior.revision };
  });
  if (retired.length > 0) memory.supersedes = retired.map((item) => item.id);
  if (proposal.operation === "DELETE") memory.invalidAt = now;

  dataset.memories.push(memory);
  dataset.resourceMarkings.push(marking);
  const result: ReconcileMemoryResult = {
    status: "applied",
    operation: proposal.operation,
    memory,
    retired,
    marking,
    sagaId: saga.id,
    idempotent: false
  };
  saga.state = "effect_observed";
  saga.outputHash = sha256(result);
  saga.resultEnvelope = { proposalHash, disposition: "effect_applied", result };
  saga.updatedAt = now;
  return result;
}
