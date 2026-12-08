/**
 * Native Orvant adaptation: engine/orvant_op/mimar/izlenebilirlik.py:52
 * (iddialari_denetle), Copyright (c) 2026 Orvant contributors; MIT in NOTICE.
 * Owner-level reviewer independence (requireDistinctOwner): collaboration.py:85,172-195.
 * Explicit declarations replace Python AST and prose heuristics. No effects or authority grants.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

export interface AcceptanceCriterion { id: string; text: string; checkIds: string[] }
export interface AcceptanceContractSnapshot {
  schemaVersion: 1;
  workspaceId: string;
  projectId: string;
  taskId: string;
  taskGeneration: number;
  criteria: AcceptanceCriterion[];
  executorHeads: Record<string, string>;
  /**
   * Opt-in reviewer independence by OWNER (Orvant collaboration.py:194). Absent/false keeps the
   * actor-level rule only. When true the review counts only if the reviewer's owning user is
   * resolved and differs from every executor's resolved owner; an unknown owner fails closed.
   */
  requireDistinctOwner?: boolean;
}
export interface CriterionReview {
  criterionId: string;
  text: string;
  checkIds: string[];
  verdict: "pass" | "fail" | "unresolved";
  evidenceRefs: string[];
}
export interface AcceptanceReview {
  schemaVersion: 1;
  workspaceId: string;
  projectId: string;
  taskId: string;
  taskGeneration: number;
  contractHash: string;
  reviewerActorId: string;
  reviewedHeads: Record<string, string>;
  criteria: CriterionReview[];
}
/**
 * Caller-owned trust boundary: resolve enrollment, task actors and evidence under current
 * scope/audience rules before constructing this context. Caller strings are not attestations.
 */
export interface AcceptanceReviewContext {
  authenticatedReviewerActorId: string;
  executorActorIds: string[];
  evidence: Array<{ id: string; kind: "receipt" | "version" | "host-artifact"; workspaceId: string; projectId: string }>;
  /** Owning user of the authenticated reviewer, resolved by the caller under scope; omit when unknown. */
  reviewerOwnerId?: string;
  /** Executor actor id -> owning user id, resolved by the caller under scope; omit unknown executors. */
  executorOwnerIds?: Record<string, string>;
}
/** Minimal actor directory row; structural so this isolated subpath imports no dataset types. */
export interface AcceptanceActorOwnerRow { id: string; workspaceId: string; ownerId?: string | null }
export interface AcceptanceReviewVerdict {
  approved: boolean;
  /** Stable codes only, no caller prose, private criterion text or foreign resource ids. */
  issues: string[];
  missing: string[];
  unresolved: string[];
  failed: string[];
}

const id = z.string().min(1).max(128).refine((s) => s.trim().length > 0);
const text = z.string().min(1).max(4096).refine((s) => s.trim().length > 0);
const unique = (values: string[]) => new Set(values).size === values.length;
const checkIds = z.array(id).min(1).max(64).refine(unique);
const heads = z.record(id, z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/))
  .refine((h) => Object.keys(h).length > 0 && Object.keys(h).length <= 64);
const scope = { workspaceId: id, projectId: id, taskId: id, taskGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) };
const criterionSchema = z.object({ id, text, checkIds }).strict();
const contractSchema = z.object({
  schemaVersion: z.literal(1), ...scope,
  criteria: z.array(criterionSchema).min(1).max(256).refine((c) => unique(c.map((x) => x.id))),
  executorHeads: heads,
  requireDistinctOwner: z.boolean().optional()
}).strict();
const reviewSchema = z.object({
  schemaVersion: z.literal(1), ...scope,
  contractHash: z.string().regex(/^[a-f0-9]{64}$/), reviewerActorId: id, reviewedHeads: heads,
  criteria: z.array(z.object({
    criterionId: id, text, checkIds, verdict: z.enum(["pass", "fail", "unresolved"]),
    evidenceRefs: z.array(id).max(64)
  }).strict()).max(256)
}).strict();
const contextSchema = z.object({
  authenticatedReviewerActorId: id,
  executorActorIds: z.array(id).min(1).max(64).refine(unique),
  evidence: z.array(z.object({
    id, kind: z.enum(["receipt", "version", "host-artifact"]), workspaceId: id, projectId: id
  }).strict()).max(4096).refine((e) => unique(e.map((x) => x.id))),
  reviewerOwnerId: id.optional(),
  executorOwnerIds: z.record(id, id).refine((owners) => Object.keys(owners).length <= 64).optional()
}).strict();
const blank = (): AcceptanceReviewVerdict => ({ approved: false, issues: [], missing: [], unresolved: [], failed: [] });
const sorted = (values: string[]) => [...values].sort();
const equalIds = (a: string[], b: string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** SHA-256 over validated, exact text and canonical id/check/head order; never mutates input. */
export function hashAcceptanceContract(snapshot: AcceptanceContractSnapshot): string {
  const parsed = contractSchema.safeParse(snapshot);
  if (!parsed.success) throw new Error("Invalid acceptance contract");
  const c = parsed.data;
  const canonical = {
    schemaVersion: c.schemaVersion, workspaceId: c.workspaceId, projectId: c.projectId,
    taskId: c.taskId, taskGeneration: c.taskGeneration,
    criteria: [...c.criteria].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map((item) => ({ id: item.id, text: item.text, checkIds: sorted(item.checkIds) })),
    executorHeads: Object.keys(c.executorHeads).sort().map((taskId) => [taskId, c.executorHeads[taskId]]),
    // Bound only when opted in, so every pre-existing contract keeps its digest.
    ...(c.requireDistinctOwner === true ? { requireDistinctOwner: true } : {})
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Existing nightly coverage semantics, including legacy extra properties and exact reference
 * equality. Its host still owns overall executor evidence, immutable heads and lane success.
 */
export function validateCriterionReviews(
  criteria: readonly { id: string }[], reviews: unknown, anchoredEvidence: readonly string[]
): AcceptanceReviewVerdict {
  const result = blank();
  if (!Array.isArray(criteria) || criteria.length === 0 || criteria.length > 256 ||
    !criteria.every((criterion) => criterion && typeof criterion === "object" && id.safeParse(criterion.id).success) ||
    !unique(criteria.map((criterion) => criterion?.id))) {
    result.issues = ["malformed-contract"];
    return result;
  }
  const issues = new Set<string>();
  const expected = new Set(criteria.map((c) => c.id));
  const seen = new Set<string>();
  const anchored = new Set(Array.isArray(anchoredEvidence) ? anchoredEvidence : []);
  if (!Array.isArray(reviews)) issues.add("malformed-review");
  else {
    if (reviews.length !== criteria.length) issues.add("criterion-count-mismatch");
    for (const value of reviews) {
      if (!value || typeof value !== "object" || Array.isArray(value)) { issues.add("malformed-review"); continue; }
      const r = value as Record<string, unknown>;
      if (typeof r.criterionId !== "string" || !expected.has(r.criterionId)) { issues.add("unknown-criterion"); continue; }
      if (seen.has(r.criterionId)) { issues.add("duplicate-criterion"); continue; }
      seen.add(r.criterionId);
      if (r.verdict === "fail") { result.failed.push(r.criterionId); issues.add("failed-criterion"); }
      else if (r.verdict === "unresolved") { result.unresolved.push(r.criterionId); issues.add("unresolved-criterion"); }
      else if (r.verdict !== "pass") issues.add("malformed-review");
      if (!Array.isArray(r.evidenceRefs) || r.evidenceRefs.length === 0) issues.add("missing-evidence");
      else if (!r.evidenceRefs.every((ref) => typeof ref === "string" && ref.trim() && anchored.has(ref))) issues.add("unanchored-evidence");
    }
  }
  result.missing = sorted([...expected].filter((criterionId) => !seen.has(criterionId)));
  if (result.missing.length) issues.add("missing-criterion");
  result.failed.sort(); result.unresolved.sort();
  result.issues = sorted([...issues]); result.approved = issues.size === 0;
  return result;
}

/**
 * Resolve owning users from an actor directory the caller already read under scope. An actor
 * resolves only from exactly one row in this workspace carrying a non-blank owner; a missing,
 * foreign-workspace, ownerless or ambiguous actor is omitted, which `requireDistinctOwner`
 * then refuses. Owners never come from the review payload. Pure; reads nothing itself.
 */
export function resolveAcceptanceOwners(
  actors: readonly AcceptanceActorOwnerRow[], workspaceId: string, reviewerActorId: string, executorActorIds: readonly string[]
): Pick<AcceptanceReviewContext, "reviewerOwnerId" | "executorOwnerIds"> {
  const safeActors = Array.isArray(actors) ? actors : [];
  const safeExecutors = Array.isArray(executorActorIds) ? executorActorIds : [];
  const ownerOf = (actorId: string): string | undefined => {
    const rows = safeActors.filter((actor) => actor && typeof actor === "object" && actor.workspaceId === workspaceId && actor.id === actorId);
    const owner = rows.length === 1 ? rows[0]!.ownerId : undefined;
    return typeof owner === "string" && owner.trim() ? owner : undefined;
  };
  const reviewerOwnerId = ownerOf(reviewerActorId);
  const executorOwnerIds = Object.fromEntries(
    [...new Set(safeExecutors)].flatMap((actorId) => { const owner = ownerOf(actorId); return owner ? [[actorId, owner]] : []; })
  );
  return { ...(reviewerOwnerId ? { reviewerOwnerId } : {}), executorOwnerIds };
}

/** Pure validation over a caller-attested context; this cannot enroll, resolve or approve actors. */
export function validateAcceptanceReview(
  snapshot: AcceptanceContractSnapshot, review: unknown, context: AcceptanceReviewContext
): AcceptanceReviewVerdict {
  const c = contractSchema.safeParse(snapshot);
  const r = reviewSchema.safeParse(review);
  const ctx = contextSchema.safeParse(context);
  const malformed = blank();
  if (!c.success) malformed.issues.push("malformed-contract");
  if (!r.success) malformed.issues.push("malformed-review");
  if (!ctx.success) malformed.issues.push("malformed-context");
  if (!c.success || !r.success || !ctx.success) return malformed;
  const contract = c.data; const reviewed = r.data; const trusted = ctx.data;
  const evidence = trusted.evidence.filter((e) => e.workspaceId === contract.workspaceId && e.projectId === contract.projectId);
  const result = validateCriterionReviews(contract.criteria, reviewed.criteria, evidence.map((e) => e.id));
  const issues = new Set(result.issues);
  if (evidence.length !== trusted.evidence.length) issues.add("foreign-evidence");
  if (reviewed.workspaceId !== contract.workspaceId || reviewed.projectId !== contract.projectId) issues.add("scope-mismatch");
  if (reviewed.taskId !== contract.taskId) issues.add("task-mismatch");
  if (reviewed.taskGeneration !== contract.taskGeneration) issues.add("task-generation-mismatch");
  if (reviewed.contractHash !== hashAcceptanceContract(contract)) issues.add("contract-hash-mismatch");
  if (reviewed.reviewerActorId !== trusted.authenticatedReviewerActorId) issues.add("reviewer-identity-mismatch");
  if (trusted.executorActorIds.includes(trusted.authenticatedReviewerActorId)) issues.add("self-review");
  if (contract.requireDistinctOwner === true) {
    const reviewerOwner = trusted.reviewerOwnerId;
    const owners = trusted.executorOwnerIds ?? {};
    if (reviewerOwner === undefined) issues.add("reviewer-owner-unresolved");
    for (const actorId of trusted.executorActorIds) {
      if (!Object.hasOwn(owners, actorId)) issues.add("executor-owner-unresolved");
      else if (reviewerOwner !== undefined && owners[actorId] === reviewerOwner) issues.add("reviewer-shares-owner-with-executor");
    }
  }
  if (!equalIds(Object.keys(contract.executorHeads), Object.keys(reviewed.reviewedHeads)) ||
    Object.keys(contract.executorHeads).some((taskId) => contract.executorHeads[taskId] !== reviewed.reviewedHeads[taskId])) issues.add("executor-head-mismatch");
  const criteria = new Map(contract.criteria.map((criterion) => [criterion.id, criterion]));
  for (const item of reviewed.criteria) {
    const expected = criteria.get(item.criterionId);
    if (!expected) continue;
    if (item.text !== expected.text) issues.add("criterion-text-mismatch");
    if (!equalIds(item.checkIds, expected.checkIds)) issues.add("criterion-check-mismatch");
  }
  result.issues = sorted([...issues]); result.approved = issues.size === 0;
  return result;
}
