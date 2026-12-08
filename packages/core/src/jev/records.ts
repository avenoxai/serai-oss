import { randomUUID } from "node:crypto";
import { canonicalJson, canonicalTimestamp, freezeJson, scorerHash } from "./canonical.js";
import { exactKeys, isRecord, JEV_MODEL_ID, validateNumericAnswers, type JevFailureReason, type JevResult, type NumericAnswers } from "./protocol.js";

export type JevMode = "shadow" | "acting";
export interface JevScope { readonly workspaceId: string; readonly projectId?: string; readonly actorId: string }
export interface JevDraw {
  readonly schema: "jev-draw.v1";
  /** A random draw identity; NEVER an input-derived id or a deduplication cache key. */
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly actorId: string;
  readonly eventId: string;
  readonly arm: "jev";
  readonly incumbentArm: string;
  readonly mode: JevMode;
  readonly model: typeof JEV_MODEL_ID;
  readonly inputHash: string;
  readonly incumbentHash: string;
  readonly contributorIds: readonly string[];
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly answers: NumericAnswers | null;
  readonly usage: JevResult["usage"] | null;
  readonly fallbackReason: JevFailureReason | null;
  readonly retryAfterMs: number | null;
}
export interface StoredJevDraw { readonly draw: JevDraw; readonly hash: string }
const REASONS: readonly JevFailureReason[] = ["invalid-request", "malformed-answer", "model-mismatch", "timeout", "credentials-unavailable", "transport-error", "http-error", "rate-limited", "overloaded", "capacity", "consent-unavailable", "no-shareable-state", "audit-unavailable", "interrupted", "daily-budget-exhausted", "daily-budget-unverifiable"];
const DRAW_KEYS = ["schema", "id", "workspaceId", "projectId", "actorId", "eventId", "arm", "incumbentArm", "mode", "model", "inputHash", "incumbentHash", "contributorIds", "startedAt", "finishedAt", "answers", "usage", "fallbackReason", "retryAfterMs"];
export function assertJevScope(scope: JevScope): void {
  if (![scope.workspaceId, scope.actorId].every((s) => typeof s === "string" && s.length > 0 && s.length <= 128) || (scope.projectId !== undefined && (typeof scope.projectId !== "string" || !scope.projectId || scope.projectId.length > 128))) throw new TypeError("A scorer draw needs an explicit workspace and actor scope.");
}
function normalizedDraw(value: unknown): JevDraw {
  if (!isRecord(value) || !exactKeys(value, DRAW_KEYS)) throw new TypeError("Invalid scorer draw.");
  assertJevScope({ workspaceId: value.workspaceId as string, actorId: value.actorId as string, ...(value.projectId !== null ? { projectId: value.projectId as string } : {}) });
  if (value.schema !== "jev-draw.v1" || value.arm !== "jev" || value.model !== JEV_MODEL_ID || !["shadow", "acting"].includes(value.mode as string) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.id as string) || !/^[0-9a-f]{64}$/.test(value.inputHash as string)) throw new TypeError("Invalid scorer draw identity.");
  if (typeof value.incumbentHash !== "string" || !/^[0-9a-f]{64}$/.test(value.incumbentHash)) throw new TypeError("Invalid incumbent hash.");
  if (typeof value.eventId !== "string" || !value.eventId || value.eventId.length > 128 || typeof value.incumbentArm !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(value.incumbentArm)) throw new TypeError("Invalid scorer arm or event.");
  if (!Array.isArray(value.contributorIds) || value.contributorIds.length > 32 || new Set(value.contributorIds).size !== value.contributorIds.length || value.contributorIds.some((id) => typeof id !== "string" || !/^[a-z][a-z0-9.-]{0,63}$/.test(id))) throw new TypeError("Invalid scorer contributors.");
  if (value.fallbackReason !== null && !REASONS.includes(value.fallbackReason as JevFailureReason)) throw new TypeError("Invalid scorer fallback.");
  if (value.retryAfterMs !== null && (typeof value.retryAfterMs !== "number" || !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs < 0 || value.retryAfterMs > 3_600_000)) throw new TypeError("Invalid scorer cooldown.");
  if (value.fallbackReason === null) {
    const answers = validateNumericAnswers(value.answers);
    if (Object.keys(answers).length !== value.contributorIds.length || value.contributorIds.some((_, i) => !(Object.hasOwn(answers, `q${i}`)))) throw new TypeError("Scorer answer coverage mismatch.");
    if (!isRecord(value.usage) || !exactKeys(value.usage, ["inputTokens", "outputTokens"]) || Object.values(value.usage).some((n) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) throw new TypeError("Invalid scorer usage.");
  } else if (value.answers !== null || value.usage !== null) throw new TypeError("A fallback cannot carry an answer.");
  const startedAt = canonicalTimestamp(value.startedAt as string);
  const finishedAt = canonicalTimestamp(value.finishedAt as string);
  if (Date.parse(finishedAt) < Date.parse(startedAt)) throw new TypeError("Invalid scorer interval.");
  return { ...value, startedAt, finishedAt } as unknown as JevDraw;
}
export function storeJevDraw(draw: JevDraw): StoredJevDraw {
  // Detach from mutable caller objects and ensure this is JSON before hashing.
  const normalized = normalizedDraw(JSON.parse(canonicalJson(draw)) as unknown);
  return freezeJson({ draw: normalized, hash: scorerHash(normalized) });
}
export function newJevDraw(input: Omit<JevDraw, "id" | "schema" | "arm" | "model">): StoredJevDraw {
  return storeJevDraw({ ...input, id: randomUUID(), schema: "jev-draw.v1", arm: "jev", model: JEV_MODEL_ID });
}
/**
 * Which stored draw a replay may read: scope, event and incumbent arm. The incumbent's content
 * hash is deliberately NOT part of it. A draw records `incumbentHash` as provenance (what the
 * incumbent was when the draw was taken); asserting it on replay made every stored answer
 * unreachable as soon as the incumbent moved, which for a recency digest is the next receipt.
 */
export interface JevDrawIdentity extends JevScope { readonly eventId: string; readonly incumbentArm: string }
export function replayJevDraw(value: unknown, identity: JevDrawIdentity): StoredJevDraw {
  assertJevScope(identity);
  if (!isRecord(value) || !exactKeys(value, ["draw", "hash"]) || typeof value.hash !== "string") throw new TypeError("Invalid stored scorer answer.");
  const normalized = storeJevDraw(value.draw as JevDraw);
  if (normalized.hash !== value.hash) throw new TypeError("Scorer answer integrity mismatch.");
  const draw = normalized.draw;
  if (draw.workspaceId !== identity.workspaceId || draw.projectId !== (identity.projectId ?? null) || draw.actorId !== identity.actorId || draw.eventId !== identity.eventId || draw.incumbentArm !== identity.incumbentArm) throw new TypeError("Scorer replay scope mismatch.");
  return normalized;
}
