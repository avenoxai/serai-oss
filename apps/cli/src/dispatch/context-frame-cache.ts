import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  AgentSurface,
  ContextFrameV1,
  ContextBundleInput,
  ContextSourceDigest,
  SoulInjectionLifecycle
} from "@serai/core";
import { redactSecretsForEmbedding, sha256, withPathLock } from "@serai/core";
import { findProjectConfigPath } from "../agent-config.js";

interface ContextFrameContractCacheFile {
  version: 1;
  entries: Record<string, { contractHash: string; agentFirstContractHash?: string; updatedAt: string }>;
  // Legacy historical frames can be inspected but are never runtime read authority.
  // Snapshot hashes do not prove current content, actor membership or resource visibility.
  recipes?: Record<string, ContextReadRecipe>;
  frames?: Record<string, { frame: ContextFrameV1; storedAt: string; scope?: ContextFrameContractCacheInput }>;
}

export interface ContextFrameContractCacheInput {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
  lifecycle: SoulInjectionLifecycle;
  sessionId?: string;
}

// Keep the hydration cache small and short-lived: it exists to make the teaser→hydration
// hop within one session near-free, not to become a durable context store on disk.
export const CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES = 128;
export const CONTEXT_FRAME_CONTRACT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const CONTEXT_FRAME_CACHE_MAX_BYTES = 512 * 1024;
const HYDRATED_FRAME_CACHE_MAX_ENTRIES = 4;
const HYDRATED_FRAME_CACHE_TTL_MS = 30 * 60 * 1000;

function contextFrameContractCacheDisabled(configured = process.env.SERAI_CONTEXT_CACHE_PATH): boolean {
  return Boolean(configured && ["0", "false", "off", "disabled"].includes(configured.toLowerCase()));
}

function resolveContextFrameContractCachePaths(): { preferred?: string; legacy?: string } {
  const configured = process.env.SERAI_CONTEXT_CACHE_PATH;
  if (contextFrameContractCacheDisabled(configured)) return {};
  if (configured) return { preferred: resolve(configured) };
  const projectConfigPath = findProjectConfigPath(process.cwd());
  if (projectConfigPath) {
    const seraiDir = dirname(projectConfigPath);
    return {
      preferred: join(seraiDir, "cache", "context-frame-cache.json"),
      legacy: join(seraiDir, "context-frame-cache.json")
    };
  }
  return {
    preferred: join(homedir(), ".serai", "cache", "context-frame-cache.json"),
    legacy: join(homedir(), ".serai", "context-frame-cache.json")
  };
}

export function contextFrameContractCachePath(): string | undefined {
  return resolveContextFrameContractCachePaths().preferred;
}

function contextFrameContractCacheKey(input: ContextFrameContractCacheInput): string {
  return [
    input.workspaceId,
    input.projectId ?? "global",
    input.actorId ?? "actor_unknown",
    input.surface,
    input.lifecycle,
    // Session-scope the key: the contract is suppressed only on a WARM repeat within the same
    // session, never machine-wide. A fresh session is a cache miss and receives the full body.
    input.sessionId ?? "session_none"
  ].join("|");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContextFrameContractCacheInput(value: unknown): value is ContextFrameContractCacheInput {
  if (!isRecord(value)) return false;
  return typeof value.workspaceId === "string" &&
    typeof value.surface === "string" &&
    typeof value.lifecycle === "string" &&
    (value.projectId === undefined || typeof value.projectId === "string") &&
    (value.actorId === undefined || typeof value.actorId === "string") &&
    (value.sessionId === undefined || typeof value.sessionId === "string");
}

/**
 * Cached frames cross process/version boundaries, so their compile-time type is not evidence.
 * Validate the required v1 spine before a handler can publish it as a cache hit. In particular,
 * `skillHints` was restored as a required compatibility projection; older upstream writers that
 * omitted it must miss and rebuild instead of leaking a schema-invalid v1 response for 30 minutes.
 */
function isCurrentContextFrameV1(value: unknown): value is ContextFrameV1 {
  if (!isRecord(value) || value.version !== "context-frame.v1") return false;
  const scope = value.scope;
  const contract = value.contract;
  const state = value.state;
  const retrieval = value.retrieval;
  const goal = value.goal;
  const intent = value.intent;
  const memoryProvider = value.memoryProvider;
  const diagnostics = value.diagnostics;
  const retrievalSummary = isRecord(state) ? state.retrievalSummary : undefined;
  const receiptCoverage = isRecord(retrievalSummary) ? retrievalSummary.receiptCoverage : undefined;
  return (
    isRecord(scope) && typeof scope.workspaceId === "string" && typeof scope.surface === "string" &&
    (scope.projectId === undefined || typeof scope.projectId === "string") &&
    (scope.actorId === undefined || typeof scope.actorId === "string") &&
    (scope.lifecycle === undefined || typeof scope.lifecycle === "string") &&
    typeof value.contextSnapshotId === "string" && typeof value.contractHash === "string" &&
    typeof value.stateHash === "string" &&
    isRecord(contract) && typeof contract.hash === "string" && isRecord(contract.summary) &&
    ["included", "known", "changed"].includes(String(contract.status)) &&
    isRecord(state) && typeof state.hash === "string" && typeof state.asOf === "string" &&
    isRecord(state.counts) && isRecord(state.collectionHeads) && isRecord(state.staleFlags) &&
    isRecord(retrievalSummary) && isRecord(receiptCoverage) && typeof receiptCoverage.complete === "boolean" &&
    isRecord(retrieval) && Array.isArray(retrieval.items) && Array.isArray(retrieval.citations) &&
    isRecord(goal) && typeof goal.active === "boolean" && Array.isArray(goal.anchorsPreview) &&
    isRecord(goal.sourceWeightSummary) &&
    isRecord(intent) && typeof intent.active === "boolean" && Array.isArray(intent.tokensPreview) &&
    typeof intent.redacted === "boolean" && Array.isArray(intent.appliedTo) &&
    isRecord(memoryProvider) && typeof memoryProvider.provider === "string" &&
    typeof memoryProvider.mode === "string" && isRecord(memoryProvider.capabilities) &&
    typeof memoryProvider.offloadRequired === "boolean" &&
    Array.isArray(value.toolHints) && Array.isArray(value.skillHints) &&
    Array.isArray(value.untrustedEvidence) &&
    isRecord(diagnostics) && typeof diagnostics.bodyBytes === "number" &&
    typeof diagnostics.bodyTokens === "number" && Array.isArray(diagnostics.truncatedCollections) &&
    isRecord(diagnostics.retrievalQuality)
  );
}

function normalizeHydratedFrameEntry(
  value: unknown
): { frame: ContextFrameV1; storedAt: string; scope?: ContextFrameContractCacheInput } | undefined {
  if (!isRecord(value) || typeof value.storedAt !== "string" || !isCurrentContextFrameV1(value.frame)) {
    return undefined;
  }
  if (value.scope !== undefined && !isContextFrameContractCacheInput(value.scope)) return undefined;
  return {
    frame: value.frame,
    storedAt: value.storedAt,
    ...(value.scope !== undefined ? { scope: value.scope } : {})
  };
}

function parseContextFrameContractCache(raw: string): ContextFrameContractCacheFile {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: 1, entries: {} };
  if ((parsed as { version?: unknown }).version !== 1) return { version: 1, entries: {} };
  const entries = (parsed as { entries?: unknown }).entries;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return { version: 1, entries: {} };
  const recipes = (parsed as { recipes?: unknown }).recipes;
  const normalizedRecipes = isRecord(recipes) ? Object.fromEntries(Object.entries(recipes)
    .filter(([key, value]) => key.length <= 128 && isContextReadRecipe(value))) : undefined;
  const frames = (parsed as { frames?: unknown }).frames;
  const normalizedFrames = isRecord(frames)
    ? Object.fromEntries(Object.entries(frames).flatMap(([key, value]) => {
        const entry = normalizeHydratedFrameEntry(value);
        return entry ? [[key, entry]] : [];
      }))
    : undefined;
  return {
    version: 1,
    entries: Object.fromEntries(Object.entries(entries).filter(([key, value]) =>
      key.length <= 2048 && isRecord(value) && typeof value.contractHash === "string" &&
      value.contractHash.length <= 256 && typeof value.updatedAt === "string" &&
      (value.agentFirstContractHash === undefined || (typeof value.agentFirstContractHash === "string" && value.agentFirstContractHash.length <= 256)))) as ContextFrameContractCacheFile["entries"],
    recipes: normalizedRecipes as ContextFrameContractCacheFile["recipes"],
    frames: normalizedFrames && Object.keys(normalizedFrames).length > 0 ? normalizedFrames : undefined
  };
}

function cacheTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function pruneContextFrameContractCache(
  cache: ContextFrameContractCacheFile,
  nowMs = Date.now()
): { cache: ContextFrameContractCacheFile; changed: boolean } {
  let changed = false;
  const entries = Object.entries(cache.entries)
    .filter(([, entry]) => {
      const ageMs = nowMs - cacheTimestamp(entry.updatedAt);
      const keep = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= CONTEXT_FRAME_CONTRACT_CACHE_TTL_MS;
      if (!keep) changed = true;
      return keep;
    })
    .sort((left, right) => cacheTimestamp(right[1].updatedAt) - cacheTimestamp(left[1].updatedAt));
  if (entries.length > CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES) changed = true;

  const frames = Object.entries(cache.frames ?? {})
    .filter(([, entry]) => {
      const ageMs = nowMs - cacheTimestamp(entry.storedAt);
      const keep = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= HYDRATED_FRAME_CACHE_TTL_MS;
      if (!keep) changed = true;
      return keep;
    })
    .sort((left, right) => cacheTimestamp(right[1].storedAt) - cacheTimestamp(left[1].storedAt))
    .slice(0, HYDRATED_FRAME_CACHE_MAX_ENTRIES);
  if (Object.keys(cache.frames ?? {}).length !== frames.length) changed = true;

  const pruned: ContextFrameContractCacheFile = {
    version: 1,
    entries: Object.fromEntries(entries.slice(0, CONTEXT_FRAME_CONTRACT_CACHE_MAX_ENTRIES))
  };
  if (frames.length > 0) pruned.frames = Object.fromEntries(frames);
  const recipes = Object.entries(cache.recipes ?? {}).filter(([, recipe]) => {
    const age = nowMs - cacheTimestamp(recipe.storedAt);
    return age >= 0 && age <= CONTEXT_READ_RECIPE_TTL_MS;
  }).sort((a, b) => cacheTimestamp(b[1].storedAt) - cacheTimestamp(a[1].storedAt)).slice(0, 32);
  if (recipes.length !== Object.keys(cache.recipes ?? {}).length) changed = true;
  if (recipes.length) pruned.recipes = Object.fromEntries(recipes);

  const oldestFrameKey = (): string | undefined =>
    Object.entries(pruned.frames ?? {})
      .sort((left, right) => cacheTimestamp(left[1].storedAt) - cacheTimestamp(right[1].storedAt))[0]?.[0];
  const oldestEntryKey = (): string | undefined =>
    Object.entries(pruned.entries)
      .sort((left, right) => cacheTimestamp(left[1].updatedAt) - cacheTimestamp(right[1].updatedAt))[0]?.[0];

  while (Buffer.byteLength(`${JSON.stringify(pruned, null, 2)}\n`, "utf8") > CONTEXT_FRAME_CACHE_MAX_BYTES) {
    const frameKey = oldestFrameKey();
    if (frameKey && pruned.frames) {
      delete pruned.frames[frameKey];
      if (Object.keys(pruned.frames).length === 0) delete pruned.frames;
      changed = true;
      continue;
    }
    const recipeKey = Object.keys(pruned.recipes ?? {}).at(-1);
    if (recipeKey && pruned.recipes) {
      delete pruned.recipes[recipeKey];
      changed = true;
      continue;
    }
    const entryKey = oldestEntryKey();
    if (entryKey) {
      delete pruned.entries[entryKey];
      changed = true;
      continue;
    }
    break;
  }

  return { cache: pruned, changed };
}

function writeContextFrameContractCache(path: string, cache: ContextFrameContractCacheFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Private, exclusive temporary file + rename: no partially written JSON, permission
  // window, or following a pre-existing cache-file symlink on the write path.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withCacheLock<T>(path: string, operation: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withPathLock(path, operation, { timeoutMs: 1000, staleMs: 30_000 });
}

function readContextFrameContractCache(lockHeld = false): ContextFrameContractCacheFile {
  const paths = resolveContextFrameContractCachePaths();
  const candidates = [paths.preferred, paths.legacy].filter((path): path is string => Boolean(path));
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return { version: 1, entries: {} };
  try {
    if (statSync(path).size > CONTEXT_FRAME_CACHE_MAX_BYTES) return { version: 1, entries: {} };
    const parsed = parseContextFrameContractCache(readFileSync(path, "utf8"));
    const pruned = pruneContextFrameContractCache(parsed);
    if (pruned.changed && path === paths.preferred) {
      if (!lockHeld) {
        // Re-read under the same lock as writers; never overwrite newer entries with
        // the snapshot observed before acquiring the lock.
        try { return withCacheLock(path, () => readContextFrameContractCache(true)); }
        catch { return pruned.cache; }
      }
      writeContextFrameContractCache(path, pruned.cache);
    }
    return pruned.cache;
  } catch {
    return { version: 1, entries: {} };
  }
}

export function cachedContextFrameContractHash(input: ContextFrameContractCacheInput): string | undefined {
  return readContextFrameContractCache().entries[contextFrameContractCacheKey(input)]?.contractHash;
}

export function cachedAgentFirstContractHash(input: ContextFrameContractCacheInput): string | undefined {
  return readContextFrameContractCache().entries[contextFrameContractCacheKey(input)]?.agentFirstContractHash;
}

export function rememberContextFrameContractHash(
  input: ContextFrameContractCacheInput,
  contractHash: string,
  // ctx·A5 dual-hash: session-start persists the Agent-First hash beside the frame hash so a warm
  // call can suppress both bodies. Omitted by frame-only callers (context-frame); a prior value is
  // preserved rather than clobbered.
  agentFirstContractHash?: string
): void {
  const path = contextFrameContractCachePath();
  if (!path) return;
  try {
    withCacheLock(path, () => {
    const cache = readContextFrameContractCache(true);
    const key = contextFrameContractCacheKey(input);
    const nextAgentFirst = agentFirstContractHash ?? cache.entries[key]?.agentFirstContractHash;
    cache.entries[key] = {
      contractHash,
      ...(nextAgentFirst ? { agentFirstContractHash: nextAgentFirst } : {}),
      updatedAt: new Date().toISOString()
    };
    writeContextFrameContractCache(path, pruneContextFrameContractCache(cache).cache);
    });
  } catch {
    // Cache failure must never make context hydration fail.
  }
}

// Historical cache compatibility. Runtime continuation replays only read metadata and
// compiles current scoped truth; callers must not publish these bytes as a current read.
export function rememberHydratedContextFrame(
  contextSnapshotId: string,
  frame: ContextFrameV1,
  scope?: ContextFrameContractCacheInput
): void {
  const path = contextFrameContractCachePath();
  if (!path) return;
  try {
    withCacheLock(path, () => {
    const cache = readContextFrameContractCache(true);
    const frames = cache.frames ?? {};
    frames[contextSnapshotId] = { frame, storedAt: new Date().toISOString(), ...(scope ? { scope } : {}) };
    cache.frames = frames;
    writeContextFrameContractCache(path, pruneContextFrameContractCache(cache).cache);
    });
  } catch {
    // Cache failure must never make session bootstrap fail.
  }
}

function hydratedFrameScopeMatches(
  cached: ContextFrameContractCacheInput | undefined,
  requested: ContextFrameContractCacheInput | undefined
): boolean {
  if (!requested) return true;
  if (!cached) return false;
  return cached.workspaceId === requested.workspaceId &&
    (cached.projectId ?? undefined) === (requested.projectId ?? undefined) &&
    (cached.actorId ?? undefined) === (requested.actorId ?? undefined) &&
    cached.surface === requested.surface &&
    cached.lifecycle === requested.lifecycle &&
    (cached.sessionId ?? undefined) === (requested.sessionId ?? undefined);
}

export function cachedHydratedContextFrame(
  contextSnapshotId: string,
  scope?: ContextFrameContractCacheInput
): { frame: ContextFrameV1; storedAt: string } | undefined {
  const entry = normalizeHydratedFrameEntry(readContextFrameContractCache().frames?.[contextSnapshotId]);
  if (!entry) return undefined;
  if (entry.frame.contextSnapshotId !== contextSnapshotId) return undefined;
  if (!hydratedFrameScopeMatches(entry.scope, scope)) return undefined;
  const age = Date.now() - new Date(entry.storedAt).getTime();
  if (!Number.isFinite(age) || age < 0 || age > HYDRATED_FRAME_CACHE_TTL_MS) return undefined;
  return entry;
}


// Transient operation metadata, never a local copy of durable knowledge. Keep this index
// separate from contract suppression and optional hydrated frames.
export const CONTEXT_READ_RECIPE_MAX_BYTES = 16 * 1024;
export const CONTEXT_READ_RECIPE_TTL_MS = 30 * 60 * 1000;
export const CONTEXT_READ_RECIPE_FLAGS = [
  "task", "taskHint", "query", "intent", "goal", "purpose", "budget", "budgetMode",
  "maxItems", "maxTokens", "perSourceSoftCap", "limit", "collectionLimits",
  "memoryMode", "noExternalMemory", "event"
] as const;
type RecipeFlags = Record<string, string | number | boolean>;
export interface ContextReadRecipe {
  version: 2;
  snapshotId: string;
  scope: ContextFrameContractCacheInput;
  flags: RecipeFlags;
  tuningHash: string;
  lensHash?: string;
  sourceIds: string[];
  sourcesTruncated: boolean;
  sourceDigests?: ContextSourceDigest[];
  sourceContentsTruncated?: boolean;
  storedAt: string;
  ambiguous?: boolean;
}
function safeRecipeValue(value: unknown): boolean {
  if (typeof value === "string") return Buffer.byteLength(value) <= 4096 && !redactSecretsForEmbedding(value).redacted;
  return typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1_000_000);
}
function safeRecipeFlag(key: string, value: unknown): boolean {
  if (!CONTEXT_READ_RECIPE_FLAGS.includes(key as typeof CONTEXT_READ_RECIPE_FLAGS[number]) || !safeRecipeValue(value)) return false;
  if (key === "noExternalMemory") return typeof value === "boolean";
  if (["limit", "maxItems", "maxTokens"].includes(key)) return typeof value === "number" && Number.isInteger(value);
  if (typeof value !== "string") return false;
  if (key === "perSourceSoftCap") return Number.isFinite(Number(value)) && Number(value) >= 0.1 && Number(value) <= 1;
  if (key === "purpose") return ["boot", "reanchor", "gate", "delegate", "liveness"].includes(value);
  if (key === "memoryMode") return ["mem0", "wiki", "hybrid"].includes(value);
  if (key === "budget") return ["low", "medium", "high", "custom"].includes(value);
  if (key === "budgetMode") return ["wire", "content"].includes(value);
  return true;
}
function isContextReadRecipe(value: unknown): value is ContextReadRecipe {
  if (!isRecord(value) || Object.keys(value).some(key => !["version", "snapshotId", "scope", "flags", "tuningHash", "lensHash", "sourceIds", "sourcesTruncated", "sourceDigests", "sourceContentsTruncated", "storedAt", "ambiguous"].includes(key)) ||
    value.version !== 2 || !isContextFrameContractCacheInput(value.scope) ||
    Object.keys(value.scope).some(key => !["workspaceId", "projectId", "actorId", "surface", "lifecycle", "sessionId"].includes(key)) ||
    !value.scope.actorId || !value.scope.sessionId || !isRecord(value.flags) ||
    typeof value.snapshotId !== "string" || value.snapshotId.length > 128 ||
    typeof value.tuningHash !== "string" || !/^[a-f0-9]{64}$/.test(value.tuningHash) ||
    (value.lensHash !== undefined && (typeof value.lensHash !== "string" || !/^[a-f0-9]{64}$/.test(value.lensHash))) ||
    typeof value.storedAt !== "string" || typeof value.sourcesTruncated !== "boolean" ||
    (value.ambiguous !== undefined && typeof value.ambiguous !== "boolean") ||
    !Array.isArray(value.sourceIds) || value.sourceIds.length > 128 ||
    !value.sourceIds.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)) ||
    (value.sourceContentsTruncated !== undefined && typeof value.sourceContentsTruncated !== "boolean") ||
    (value.sourceDigests !== undefined && (!Array.isArray(value.sourceDigests) || value.sourceDigests.length > 64 ||
      !value.sourceDigests.every(source => isRecord(source) && Object.keys(source).length === 2 &&
        typeof source.sourceId === "string" && /^[a-f0-9]{64}$/.test(source.sourceId) &&
        typeof source.contentHash === "string" && /^[a-f0-9]{64}$/.test(source.contentHash)))) ||
    !Object.values(value.scope).every(field => field === undefined || safeRecipeValue(field)) ||
    !Object.entries(value.flags).every(([key, field]) => safeRecipeFlag(key, field))) return false;
  return Buffer.byteLength(JSON.stringify(value)) <= CONTEXT_READ_RECIPE_MAX_BYTES;
}
function recipeKey(snapshotId: string, scope: ContextFrameContractCacheInput): string {
  // Structured hashing avoids delimiter collisions in user supplied correlation ids.
  return sha256({ snapshotId, scope });
}
/** Canonicalize only the effective retrieval input, including meaningful absence. */
export function contextReadRecipeFlags(input: ContextBundleInput & { externalMemory?: boolean }): RecipeFlags {
  const budget = typeof input.budget === "string" ? { tier: input.budget } : input.budget;
  const candidate = {
    task: input.task, taskHint: input.taskHint,
    intent: input.sessionIntent === null ? "" : input.sessionIntent,
    goal: input.goalId === null ? "null" : input.goalId,
    purpose: input.framePurpose, event: input.eventName,
    budget: budget?.tier, budgetMode: budget?.budgetMode,
    maxItems: budget?.maxItems, maxTokens: budget?.maxTokens,
    perSourceSoftCap: budget?.perSourceSoftCap === undefined ? undefined : String(budget.perSourceSoftCap),
    limit: input.limit,
    collectionLimits: input.collectionLimits ? Object.entries(input.collectionLimits).sort(([a], [b]) => a.localeCompare(b)).map(([name, limit]) => `${name}=${limit}`).join(",") : undefined,
    memoryMode: input.memoryMode,
    noExternalMemory: input.externalMemory === undefined ? undefined : !input.externalMemory
  };
  return Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== undefined)) as RecipeFlags;
}

/** Stable across query text, ranking position and item/citation wrapper regeneration. */
export function contextReadRecipeSourceIds(items: ReadonlyArray<{ sourceKind: string; sourceId: string }>): string[] {
  return [...new Set(items.map(item => sha256({ sourceKind: item.sourceKind, sourceId: item.sourceId })))].sort();
}

export function rememberContextReadRecipe(
  snapshotId: string, scope: ContextFrameContractCacheInput, flags: RecipeFlags,
  tuning: unknown, sourceIds: string[], lensHash?: string, sourceDigests?: ContextSourceDigest[]
): { status: "stored" | "unavailable"; reason?: string } {
  const path = contextFrameContractCachePath();
  if (!path) return { status: "unavailable", reason: "cache-disabled" };
  if (!scope.actorId || !scope.sessionId) return { status: "unavailable", reason: "session-scope-required" };
  // Decline, do not redact and silently change retrieval meaning.
  if (Object.values(flags).some(value => typeof value === "string" && redactSecretsForEmbedding(value).redacted)) {
    return { status: "unavailable", reason: "secret-shaped-input" };
  }
  const recipe: ContextReadRecipe = {
    version: 2, snapshotId, scope, flags, tuningHash: sha256(tuning), ...(lensHash ? { lensHash } : {}),
    sourceIds: sourceIds.slice(0, 128), sourcesTruncated: sourceIds.length > 128,
    ...(sourceDigests ? { sourceDigests: sourceDigests.slice(0, 64), sourceContentsTruncated: sourceDigests.length > 64 } : {}),
    storedAt: new Date().toISOString()
  };
  if (!isContextReadRecipe(recipe)) return { status: "unavailable", reason: "recipe-bounds" };
  try {
    return withCacheLock(path, () => {
    const cache = readContextFrameContractCache(true);
    const key = recipeKey(snapshotId, scope);
    const prior = cache.recipes?.[key];
    // Bundle ids include task and intent, but not every read option. Never let an id
    // collision silently select whichever read recipe was written last.
    if (prior && (prior.ambiguous || sha256(prior.flags) !== sha256(flags) || prior.tuningHash !== recipe.tuningHash)) recipe.ambiguous = true;
    cache.recipes = { ...cache.recipes, [key]: recipe };
    writeContextFrameContractCache(path, pruneContextFrameContractCache(cache).cache);
    return recipe.ambiguous ? { status: "unavailable" as const, reason: "ambiguous-read-recipe" } : { status: "stored" as const };
    });
  } catch {
    return { status: "unavailable", reason: "cache-write-failed" };
  }
}
export function cachedContextReadRecipe(snapshotId: string, scope: ContextFrameContractCacheInput): ContextReadRecipe | undefined {
  if (!scope.actorId || !scope.sessionId || snapshotId.length > 128) return undefined;
  const recipe = readContextFrameContractCache().recipes?.[recipeKey(snapshotId, scope)];
  if (!recipe || !isContextReadRecipe(recipe) || !hydratedFrameScopeMatches(recipe.scope, scope) || recipe.snapshotId !== snapshotId) return undefined;
  if (recipe.ambiguous) throw new Error("context-frame snapshot read recipe is ambiguous; create a new frame with explicit retrieval inputs.");
  return recipe;
}
