/**
 * One memoized schema-capability probe per Supabase client.
 *
 * The hub authors forward-only migrations and the operator applies them by hand on a separate lane,
 * so code routinely ships BEFORE its schema. Three per-call feature detectors already existed for
 * that (`repositories/skills.ts` observation provenance, `supabase-store.ts` missing table, missing
 * operations-layer schema) and none of them remembers its answer: every write re-attempts the wide
 * shape, eats the same error, and retries. Five migrations at once would make that the normal path.
 *
 * This module separates object presence, operation probing and enforcement evidence.
 *
 * Rules it encodes:
 *  - **One degradation per capability per client.** The first wide write that fails with a classified
 *    schema error marks the capability `absent`. Optional fields use their legacy shape; requested
 *    guarantees refuse an absent capability instead of dropping the request.
 *  - **Explicit, never retry-driven.** `packages/core/src/store/transient-retry.ts:13` classes
 *    `column .+ does not exist` as PERMANENT on purpose. A missing migration is not a blip, and a
 *    retry loop would turn a deterministic degradation into N identical failures.
 *  - **Narrow attribution.** An error only degrades a capability when it also NAMES that capability
 *    (a column, constraint, function-parameter or enum-value token). A generic 42703 from an
 *    unrelated column must keep propagating, exactly like the prior-art predicates.
 *  - **Unknown is unknown.** `isSchemaCapabilityPresent` requires an observation. Optional payload
 *    enrichments use the explicitly permissive `shouldAttemptSchemaCapability` instead.
 *  - **Presence is not enforcement.** A successful call proves that shape was accepted. Even a
 *    CAS rejection only describes one RPC. Neither certifies the current function body/catalog.
 *  - **Evidence is client-scoped.** An old schema on one connection cannot degrade a different
 *    database, and a Supabase observation never describes a local writer.
 */

import type {
  CapabilityPresence,
  CompatibilityEvidence,
  SchemaCapabilityCompatibility,
  StoreSchemaCompatibilityReport
} from "../contracts/backend-capabilities.js";
import { RESOURCE_VERSION_CAS_CAPABILITY } from "../store/schema-compatibility.js";

/** Everything this module knows how to feature-detect. */
export interface SchemaCapabilityDefinition {
  /** The migration file that makes the capability present. */
  readonly migration: string;
  /** What the wide shape gains. */
  readonly purpose: string;
  /**
   * Tokens that attribute an error to THIS capability. ANY match is enough: a PostgREST missing
   * column names the column, a check violation names the constraint, an RPC signature miss names
   * the function and the new parameter, a rejected enum literal names the type and the value.
   */
  readonly tokens: readonly string[];
  /**
   * Tokens that must ALL appear. Use this when no single token is specific enough — a bare table
   * name would attribute every missing-schema failure on that table to one column.
   */
  readonly allTokens?: readonly string[];
  /** SQLSTATEs that mean "unapplied" for this capability beyond the shared missing-schema set. */
  readonly absentCodes?: readonly string[];
  /** Message shape that means "unapplied" for this capability beyond the shared one. */
  readonly absentMessage?: RegExp;
}

export const SCHEMA_CAPABILITIES = {
  "skill_sync_state.enrollment_id": {
    migration: "20260912000100_skill_sync_state_per_install.sql",
    purpose: "Per-install ledger base: the ledger row names the enrollment that owns it.",
    tokens: ["enrollment_id", "skill_sync_state_install_root_slug_idx"]
  },
  "skill_sync_state.retired-local": {
    migration: "20260912000100_skill_sync_state_per_install.sql",
    purpose: "A locally deleted skill is recorded as retired instead of being re-materialized.",
    tokens: ["skill_sync_state_status_check", "retired-local"],
    absentCodes: ["23514"],
    absentMessage: /violates check constraint/i
  },
  "skill_sync_state.content_sha_v2": {
    migration: "20260912000200_skill_sync_state_content_sha_v2.sql",
    purpose: "Forward digest plus the three-way merge base (base_revision, base_sha, root).",
    tokens: ["content_sha_v2", "base_revision", "base_sha"]
  },
  "skill_support_files.content": {
    migration: "20260912000300_skill_support_files_content.sql",
    purpose: "Support files may carry their bytes instead of only a path reference.",
    // Neither token is specific enough alone: `content`, `content_sha` and `content_hash` live on
    // half the schema, and a bare table name would attribute ANY missing-schema failure on
    // skill_support_files to the content column. Both must appear — which is what PostgREST and
    // Postgres both produce ("the 'content' column of 'skill_support_files'",
    // 'column "content" of relation "skill_support_files"').
    tokens: ["skill_support_files"],
    allTokens: ["skill_support_files", "content"]
  },
  "append_resource_version_atomic.p_expected_parent_version": {
    migration: "20260912000400_atomic_resource_version_cas.sql",
    purpose: "Compare-and-set against the lineage head before a version is allocated.",
    tokens: ["p_expected_parent_version", "append_resource_version_atomic"]
  },
  "skill_attribution_evidence_class.hint_offer": {
    migration: "20260912000500_skill_attribution_evidence_hint_offer.sql",
    purpose: "Offers stop being stamped with a load-shaped evidence class.",
    tokens: ["hint_offer", "skill_attribution_evidence_class"]
  },
  "context_exposures.used_at": {
    migration: "20260921000200_context_exposure_citation_use.sql",
    purpose: "Citation use is recorded on its own column instead of consuming the write-once outcome slot.",
    // `used_at` alone is far too generic to attribute an error with, and a bare table name would
    // charge EVERY missing-schema failure on context_exposures to this one column. Both must
    // appear — which is what PostgREST and Postgres both produce ("Could not find the 'used_at'
    // column of 'context_exposures'", `column "used_at" of relation "context_exposures"`).
    tokens: ["context_exposures"],
    allTokens: ["context_exposures", "used_at"]
  }
} as const satisfies Record<string, SchemaCapabilityDefinition>;

export type SchemaCapabilityName = keyof typeof SCHEMA_CAPABILITIES;
export type SchemaCapabilityState = CapabilityPresence;

/**
 * SQLSTATEs and PostgREST codes that may indicate missing forward schema. The capability-specific
 * classifier below also checks the named capability; generic hydration must inspect ambiguous
 * SQLSTATE messages before it treats a query failure as migration lag.
 */
const MISSING_SCHEMA_CODES: ReadonlySet<string> = new Set([
  "42703",
  "42883",
  "42P01",
  "22P02",
  "PGRST202",
  "PGRST204",
  "PGRST205"
]);

const MISSING_SCHEMA_MESSAGE =
  /does not exist|could not find|schema cache|undefined column|undefined function|invalid input value for enum/i;

/** Missing forward-only schema is permanent, but optional hydration can carry its old snapshot. */
export function isMissingSchemaError(error: unknown): boolean {
  const code = errorCode(error);
  const message = errorMessage(error);
  if (code === "22P02") return /invalid input value for enum/i.test(message);
  if (code === "42883") return /(?:function|procedure)\s+.+\s+does not exist/i.test(message);
  if (code !== undefined) return MISSING_SCHEMA_CODES.has(code);
  // Select wrappers can lose the PostgREST code. Require schema language rather than the
  // broad capability probe's "does not exist" phrase, which may describe an ordinary row.
  return /(?:relation|column|function|table|view|type)\s+.+\s+does not exist|could not find .+ in the schema cache|undefined (?:column|function)|invalid input value for enum/i
    .test(message);
}

interface CapabilityObservation {
  state: Exclude<SchemaCapabilityState, "unknown">;
  casRejectionObserved?: boolean;
}

const defaultScope = {};
let observations = new WeakMap<object, Map<SchemaCapabilityName, CapabilityObservation>>();

function capabilityStates(scope: object = defaultScope): Map<SchemaCapabilityName, CapabilityObservation> {
  let states = observations.get(scope);
  if (!states) {
    states = new Map();
    observations.set(scope, states);
  }
  return states;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const value = (error as { message?: unknown }).message;
    if (typeof value === "string") return value;
  }
  return String(error);
}

/**
 * Does this error say "capability `name` is not in the live schema"?
 *
 * Deliberately conjunctive: the error must both name the capability and carry a missing-schema
 * signal. `ctx.upsert` rewraps PostgREST errors as `new Error("<table> upsert failed: <message>")`
 * and loses the code, so the message path is not a fallback — it is the common path.
 */
export function isSchemaCapabilityAbsentError(name: SchemaCapabilityName, error: unknown): boolean {
  const definition: SchemaCapabilityDefinition = SCHEMA_CAPABILITIES[name];
  const message = errorMessage(error);
  const code = errorCode(error);
  if (name === RESOURCE_VERSION_CAS_CAPABILITY) {
    // A missing helper/column inside the installed RPC does not prove the requested signature
    // absent. Permission failures must propagate without poisoning the client-lifetime cache.
    if (code !== undefined && code !== "PGRST202" && code !== "42883") return false;
    return /\bfunction\s+(?:["']?public["']?\.)?["']?append_resource_version_atomic["']?(?=[\s(]|$)/i.test(message)
      && /does not exist|could not find|undefined function/i.test(message);
  }
  if (!definition.tokens.some((token) => message.includes(token))) return false;
  if (definition.allTokens && !definition.allTokens.every((token) => message.includes(token))) return false;
  if (code && (MISSING_SCHEMA_CODES.has(code) || definition.absentCodes?.includes(code))) return true;
  if (MISSING_SCHEMA_MESSAGE.test(message)) return true;
  return definition.absentMessage?.test(message) ?? false;
}

/** The observed presence for this client; an unobserved capability is explicitly unknown. */
export function schemaCapabilityState(name: SchemaCapabilityName, scope?: object): SchemaCapabilityState {
  return capabilityStates(scope).get(name)?.state ?? "unknown";
}

/** Presence requires an observation; this never means enforcement. */
export function isSchemaCapabilityPresent(name: SchemaCapabilityName, scope?: object): boolean {
  return schemaCapabilityState(name, scope) === "present";
}

/** Optional enrichments may try an unknown shape and classify a missing-migration response. */
export function shouldAttemptSchemaCapability(name: SchemaCapabilityName, scope?: object): boolean {
  return schemaCapabilityState(name, scope) !== "absent";
}

export function markSchemaCapability(name: SchemaCapabilityName, state: SchemaCapabilityState, scope?: object): void {
  const states = capabilityStates(scope);
  if (state === "unknown") {
    states.delete(name);
  } else {
    states.set(name, {
      state,
      ...(state === "present" && states.get(name)?.casRejectionObserved ? { casRejectionObserved: true } : {})
    });
  }
}

/** A typed stale-head rejection is operation evidence, never a current-catalog attestation. */
export function noteResourceVersionCasRejection(scope?: object): void {
  capabilityStates(scope).set(RESOURCE_VERSION_CAS_CAPABILITY, { state: "present", casRejectionObserved: true });
}

export function schemaCapabilityCompatibility(name: SchemaCapabilityName, scope?: object): SchemaCapabilityCompatibility {
  const observation = capabilityStates(scope).get(name);
  const presence = observation?.state ?? "unknown";
  const evidence: CompatibilityEvidence[] = [{
    class: "supabase-object-presence",
    state: presence === "unknown" ? "unknown" : "observed",
    scope: "client-lifetime",
    detail: presence === "unknown"
      ? "No capability-specific schema observation on this client."
      : presence === "present"
        ? "The capability's shape was accepted; this does not verify the effective SQL definition."
        : "A capability-specific missing-schema response was observed; restart after operator migration to probe again."
  }, {
    class: "supabase-enforcement",
    state: "unknown",
    scope: "current-catalog",
    detail: "Runtime shape probes do not attest function bodies, constraints, grants or RLS."
  }];
  if (observation?.casRejectionObserved) evidence.push({
    class: "supabase-enforcement",
    state: "observed",
    scope: "one-rpc-rejection",
    detail: "A CAS RPC returned its typed stale-parent rejection; only that operation was observed."
  });
  return {
    presence,
    enforcement: presence === "absent" ? "not-enforced" : "unknown",
    evidence,
    migration: SCHEMA_CAPABILITIES[name].migration
  };
}

/** No queries: only this client's previously observed schema state is reported. */
export function supabaseSchemaCompatibility(scope?: object): StoreSchemaCompatibilityReport {
  const schemaCapabilities = Object.fromEntries(
    (Object.keys(SCHEMA_CAPABILITIES) as SchemaCapabilityName[]).map((name) => [name, schemaCapabilityCompatibility(name, scope)])
  );
  return {
    schemaVersion: 1,
    backendKind: "supabase",
    resourceVersionCas: schemaCapabilityCompatibility(RESOURCE_VERSION_CAS_CAPABILITY, scope),
    schemaCapabilities,
    evidence: []
  };
}

/**
 * Forget every client's observations. Intended for test isolation; runtime clients retain an
 * absence until the operator migrates and the client is replaced or the process restarts.
 */
export function resetSchemaCapabilities(): void {
  observations = new WeakMap();
}

export interface SchemaCapabilityAttempt<T> {
  /** The write that needs the capability. */
  wide: () => Promise<T>;
  /** The equivalent write that does not. */
  legacy: () => Promise<T>;
}

/**
 * Run `attempt.wide()` when the capability may exist, fall back to `attempt.legacy()` exactly once
 * when the live schema proves it does not, and remember the answer for this client's lifetime.
 *
 * Any error that is not a classified missing-schema error for THIS capability propagates untouched.
 */
export async function detectSchemaCapability<T>(
  name: SchemaCapabilityName,
  attempt: SchemaCapabilityAttempt<T>,
  scope?: object
): Promise<T> {
  if (!shouldAttemptSchemaCapability(name, scope)) return attempt.legacy();
  try {
    const value = await attempt.wide();
    markSchemaCapability(name, "present", scope);
    return value;
  } catch (error) {
    if (!isSchemaCapabilityAbsentError(name, error)) throw error;
    markSchemaCapability(name, "absent", scope);
    return attempt.legacy();
  }
}

/**
 * The same contract for a write that depends on SEVERAL capabilities at once — one
 * `skill_sync_state` row carries a new column, four more new columns, and a widened status CHECK,
 * and the live schema can hold any subset of them.
 *
 * `write` must build its payload from `shouldAttemptSchemaCapability`, so each retry narrows by exactly
 * the one capability the error named. At most one degradation per capability per call: a write that
 * keeps failing for the same reason raises instead of looping.
 */
export async function detectSchemaCapabilities<T>(
  names: readonly SchemaCapabilityName[],
  write: () => Promise<T>,
  scope?: object
): Promise<T> {
  const degraded = new Set<SchemaCapabilityName>();
  for (;;) {
    try {
      // Deliberately records no `present` verdict: one successful row proves nothing about a
      // capability the payload did not actually exercise. Unprobed capabilities stay unknown;
      // only `absent` is learned here.
      return await write();
    } catch (error) {
      const next = names.find(
        (name) =>
          !degraded.has(name)
          && shouldAttemptSchemaCapability(name, scope)
          && isSchemaCapabilityAbsentError(name, error)
      );
      if (!next) throw error;
      degraded.add(next);
      markSchemaCapability(next, "absent", scope);
    }
  }
}
