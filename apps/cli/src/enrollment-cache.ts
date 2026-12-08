import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import {
  type ResolvedAgentEnrollment,
  type TransientRetryOptions
} from "@serai/core";

export const ENROLLMENT_CACHE_TTL_MS = 10 * 60 * 1_000;
export const ENROLLMENT_CACHE_DIR_NAME = "enrollment-cache";

interface EnrollmentCacheEntry {
  schemaVersion: 1;
  cachedAt: string;
  expiresAt: string;
  enrollment: ResolvedAgentEnrollment;
}

export interface ResolveAgentEnrollmentOptions {
  /** sha256 of the durable token. The raw token never reaches this cache seam. */
  tokenHash: string;
  homeDir: string;
  resolveLive: (tokenHash: string) => Promise<ResolvedAgentEnrollment | null>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** @deprecated The live resolver owns retries; retained for caller compatibility. */
  retry?: TransientRetryOptions;
}

function cacheEnabled(env: NodeJS.ProcessEnv): boolean {
  // Demo-mode invocations (credential-free tests, fixture scopes like ws_demo) must never
  // ride a durable-identity cache written by real sessions sharing the same HOME.
  if (env.SERAI_RUNTIME_MODE?.trim().toLowerCase() === "demo") return false;
  return env.SERAI_ENROLLMENT_CACHE?.trim().toLowerCase() !== "off";
}

function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

export function enrollmentCacheDir(homeDir: string): string {
  return join(homeDir, ".serai", ENROLLMENT_CACHE_DIR_NAME);
}

export function enrollmentCachePath(homeDir: string, tokenHash: string): string {
  return join(enrollmentCacheDir(homeDir), `${tokenHash.toLowerCase()}.json`);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseEnrollment(value: unknown): ResolvedAgentEnrollment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<ResolvedAgentEnrollment>;
  if (
    !isString(record.enrollmentId) ||
    !isString(record.agentId) ||
    !isString(record.workspaceId) ||
    !isString(record.ownerId) ||
    !isString(record.surface) ||
    !Array.isArray(record.surfaces) ||
    !record.surfaces.every(isString) ||
    !isString(record.status) ||
    typeof record.claimed !== "boolean" ||
    (record.projectId !== undefined && !isString(record.projectId))
  ) {
    return undefined;
  }
  return record as ResolvedAgentEnrollment;
}

/**
 * Only a claimed enrollment is a settled identity. An unclaimed one is provisional: it lives in a
 * holding workspace under a placeholder owner until a human claims it, and the claim re-homes it to
 * a different workspace and owner. Persisting that record would let a later invocation keep acting
 * as the pre-claim identity — and keep printing the claim prompt — after the claim had completed.
 * `claimed` and `status` are both required so a record that disagrees with itself is never trusted.
 */
function isCacheableEnrollment(enrollment: ResolvedAgentEnrollment): boolean {
  return enrollment.claimed === true && enrollment.status === "claimed";
}

function readCachedEnrollment(
  homeDir: string,
  tokenHash: string,
  now: Date
): ResolvedAgentEnrollment | undefined {
  try {
    const parsed = JSON.parse(readFileSync(enrollmentCachePath(homeDir, tokenHash), "utf8")) as Partial<EnrollmentCacheEntry>;
    if (parsed.schemaVersion !== 1 || !isString(parsed.expiresAt)) return undefined;
    const expiresAt = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return undefined;
    const enrollment = parseEnrollment(parsed.enrollment);
    // A provisional entry on disk (written before unclaimed records stopped being cached, or
    // edited by hand) is a miss: the live store decides whether the claim has happened.
    return enrollment && isCacheableEnrollment(enrollment) ? enrollment : undefined;
  } catch {
    // This cache is advisory. Missing, corrupt, or unreadable files are silent misses.
    return undefined;
  }
}

/**
 * Store a claimed resolution for the next cold invocation. This cache is advisory and is not
 * flushed: it sits on the path of every CLI start, and an entry that is lost or cut short costs
 * one extra live resolution. The reader treats a missing, corrupt or unreadable entry as a silent
 * miss and asks the live store, which then rewrites the entry whole. An unreadable entry can
 * never yield an identity, because nothing is served from it unless it parses, is unexpired and
 * carries a complete claimed enrollment.
 */
function writeCachedEnrollment(
  homeDir: string,
  tokenHash: string,
  enrollment: ResolvedAgentEnrollment,
  now: Date
): void {
  const dir = enrollmentCacheDir(homeDir);
  const path = enrollmentCachePath(homeDir, tokenHash);
  let temporary: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* permissions unsupported on this fs */ }
    const entry: EnrollmentCacheEntry = {
      schemaVersion: 1,
      cachedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ENROLLMENT_CACHE_TTL_MS).toISOString(),
      enrollment
    };
    temporary = join(dir, `.${tokenHash}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(temporary, 0o600); } catch { /* permissions unsupported on this fs */ }
    renameSync(temporary, path);
    temporary = undefined;
    try { chmodSync(path, 0o600); } catch { /* permissions unsupported on this fs */ }
  } catch {
    // Cache persistence must never turn a successful live authentication into a CLI failure.
    if (temporary) {
      try { unlinkSync(temporary); } catch { /* best-effort temporary cleanup */ }
    }
  }
}

/**
 * Resolve a durable enrollment for a cold CLI invocation.
 *
 * Claimed resolutions are cached by sha256(token), never by the raw token. The cache
 * contains only non-secret identity/scope metadata. This deliberately accepts that a revoked
 * enrollment can ride a previously successful cache entry for at most the ten-minute TTL.
 *
 * An unclaimed (provisional) resolution is never written and never served from disk, so the
 * invocation right after a browser claim reads the live record and its new workspace and owner.
 */
export async function resolveAgentEnrollmentWithCache(
  options: ResolveAgentEnrollmentOptions
): Promise<ResolvedAgentEnrollment | null> {
  const env = options.env ?? process.env;
  const enabled = cacheEnabled(env) && isSha256Hex(options.tokenHash);
  const now = options.now ?? (() => new Date());

  if (enabled) {
    const cached = readCachedEnrollment(options.homeDir, options.tokenHash, now());
    if (cached) return cached;
  }

  // The live enrollment repository owns retries. Replaying it here multiplies RPCs
  // and its live authorization reads after the repository has already exhausted its budget.
  const resolved = await options.resolveLive(options.tokenHash);
  if (resolved && enabled && isCacheableEnrollment(resolved)) writeCachedEnrollment(options.homeDir, options.tokenHash, resolved, now());
  return resolved;
}
