import { DEFAULT_TUNING } from "./defaults.js";
import type { HubTuning, HubTuningKnob } from "./types.js";

/**
 * Deprecated-alias metadata and the intervention table that reads it.
 *
 * Why core and not packages/bench: the alias semantics are a property of the knob registry
 * (a registry entry names its own successors), and BOTH the offline readiness runner in
 * @serai/bench and the bench-cycle artifacts in apps/cli have to classify the same candidate
 * the same way. Putting the table in bench would force the CLI to depend on the bench package
 * for a pure registry question and would leave two places to disagree about what "changed"
 * means. (gptpro-0916 W-37-11 / W-37-5.)
 */

/**
 * A registry entry MAY declare that it is a compatibility alias standing in for one or more
 * successor knobs. `retrieval.authorityContextEnabled` is the first: it implies BOTH
 * `retrieval.authorityDemotionEnabled` and `retrieval.authorityAnnotationEnabled` whenever
 * neither successor is explicitly set (see knobs/retrieval.ts and
 * retrieval/records.ts#resolveAuthorityGates). It is declared as an optional structural
 * extension rather than a required field so no other knob has to carry an empty list.
 */
export type DeprecatedAliasKnob = HubTuningKnob<unknown> & { deprecatedAliasFor?: readonly string[] };

/** The successors an alias key stands for, restricted to successors the registry actually
 * carries. A tuning minted before the split names no successors, so the alias stays a real
 * dimension there instead of expanding into keys that do not exist. */
export function deprecatedAliasSuccessors(key: string, tuning: HubTuning = DEFAULT_TUNING): readonly string[] {
  const declared = (tuning.knobs[key] as DeprecatedAliasKnob | undefined)?.deprecatedAliasFor;
  if (!Array.isArray(declared)) return [];
  return declared.filter((successor) => Boolean(tuning.knobs[successor]));
}

/** True iff this key is a deprecated alias whose successors are available in the registry.
 * An unknown key is not an alias — callers hand this arbitrary candidate keys. */
export function isDeprecatedAliasKnob(key: string, tuning: HubTuning = DEFAULT_TUNING): boolean {
  return deprecatedAliasSuccessors(key, tuning).length > 0;
}

/** The keys that actually carry this key's meaning: its successors when it is a deprecated
 * alias, otherwise the key itself. Never returns an empty list. */
export function expandAliasKnob(key: string, tuning: HubTuning = DEFAULT_TUNING): readonly string[] {
  const successors = deprecatedAliasSuccessors(key, tuning);
  return successors.length > 0 ? successors : [key];
}

/**
 * The knob keys an AUTOMATIC candidate search may treat as independent dimensions: every
 * deprecated alias is replaced by its successors, so one intervention can never be searched
 * (and later counted) twice. Order of first appearance is preserved and duplicates collapse.
 *
 * This is deliberately NOT applied to hand-authored or historical arms: the alias remains a
 * fully valid override key, so the pinned bench arms that flip it keep their exact meaning.
 */
export function tuningSearchDomain(keys: readonly string[], tuning: HubTuning = DEFAULT_TUNING): string[] {
  const seen = new Set<string>();
  const domain: string[] = [];
  for (const key of keys) {
    for (const expanded of expandAliasKnob(key, tuning)) {
      if (seen.has(expanded)) continue;
      seen.add(expanded);
      domain.push(expanded);
    }
  }
  return domain;
}

/* ------------------------------------------------------------------ */
/* Intervention table (W-37-5)                                         */
/* ------------------------------------------------------------------ */

export type TuningIntervention = "CHANGED" | "NO_INTERVENTION";

export interface TuningInterventionRow {
  key: string;
  before: unknown;
  after: unknown;
  intervention: TuningIntervention;
}

export interface TuningInterventionTable {
  /** The keys as declared by the arm, before alias expansion. */
  declaredKeys: string[];
  /** One row per comparable dimension, alias-expanded and sorted by key. */
  rows: TuningInterventionRow[];
  changedKeys: string[];
  /**
   * NO_INTERVENTION when EVERY declared key resolves identically on both arms. Such an arm
   * changed nothing, so a zero delta says nothing about the subsystem's sensitivity — it must
   * not be reported as an ablation "with no effect".
   */
  result: TuningIntervention;
}

function comparableKnobValue(value: unknown, ancestors = new Set<object>()): unknown {
  // Keep the historical null/undefined and signed-zero equivalences, but encode types
  // structurally: string sentinels would collide with legitimate string knob values.
  if (value == null) return ["null"];
  switch (typeof value) {
    case "number": return ["number", String(value)];
    case "bigint": return ["bigint", String(value)];
    case "string": return ["string", value];
    case "boolean": return ["boolean", value];
    case "object": {
      if (ancestors.has(value)) throw new Error("Cyclic tuning value");
      const array = Array.isArray(value);
      const prototype = Object.getPrototypeOf(value);
      if (!array && prototype !== Object.prototype && prototype !== null) {
        throw new Error("Unsupported tuning value");
      }
      ancestors.add(value);
      try {
        return array
          ? ["array", Array.from(value, item => comparableKnobValue(item, ancestors))]
          : ["object", Object.entries(value)
              .filter(([, item]) => item !== undefined)
              .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
              .map(([key, item]) => [key, comparableKnobValue(item, ancestors)])];
      } finally {
        ancestors.delete(value);
      }
    }
    default: throw new Error("Unsupported tuning value");
  }
}

function sameKnobValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(comparableKnobValue(left)) === JSON.stringify(comparableKnobValue(right));
  } catch {
    // Unreadable or unsupported evidence cannot establish NO_INTERVENTION.
    return false;
  }
}

function knobValue(key: string, tuning: HubTuning, registry: HubTuning): unknown {
  const knob = tuning.knobs[key] ?? registry.knobs[key];
  if (!knob) throw new Error(`Unknown tuning knob: ${key}`);
  return knob.value;
}

/** successor key -> the alias keys that imply it. */
function aliasesBySuccessor(tuning: HubTuning): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const aliasKey of Object.keys(tuning.knobs)) {
    for (const successor of deprecatedAliasSuccessors(aliasKey, tuning)) {
      index.set(successor, [...(index.get(successor) ?? []), aliasKey]);
    }
  }
  return index;
}

/**
 * The value a consumer effectively sees for one knob, after deprecated aliases are applied.
 *
 * A resolved HubTuning carries no override provenance (applyTuningOverrides flattens the sparse
 * map onto the registry), so "explicitly set" is read as "differs from the registry default" —
 * the same rule retrieval/records.ts#resolveAuthorityGates uses. An explicit successor wins;
 * otherwise an explicitly set alias supplies its value; otherwise the knob's own value stands.
 */
export function resolvedKnobValue(
  key: string,
  tuning: HubTuning,
  registry: HubTuning = DEFAULT_TUNING,
  index: Map<string, string[]> = aliasesBySuccessor(tuning)
): unknown {
  const value = knobValue(key, tuning, registry);
  if (!sameKnobValue(value, registry.knobs[key]?.value)) return value;
  for (const aliasKey of index.get(key) ?? []) {
    const aliasValue = knobValue(aliasKey, tuning, registry);
    if (!sameKnobValue(aliasValue, registry.knobs[aliasKey]?.value)) return aliasValue;
  }
  return value;
}

/** The keys whose raw registry values differ between two tunings — the default declared set
 * when an arm does not carry an explicit knob list. */
export function tuningInterventionKeys(incumbent: HubTuning, candidate: HubTuning): string[] {
  const keys = new Set([...Object.keys(incumbent.knobs), ...Object.keys(candidate.knobs)]);
  return [...keys]
    .filter((key) => !sameKnobValue(incumbent.knobs[key]?.value, candidate.knobs[key]?.value))
    .sort();
}

/**
 * Per-key `{ before, after, intervention }` over a candidate's DECLARED knobs, resolved through
 * deprecated aliases first so one intervention is never counted twice (the alias contributes no
 * row of its own; its successors do).
 *
 * Assigning a default-zero knob to zero is NO_INTERVENTION, not "an ablation with no effect".
 */
export function classifyTuningInterventions(input: {
  incumbent: HubTuning;
  candidate: HubTuning;
  keys: readonly string[];
  registry?: HubTuning;
}): TuningInterventionTable {
  const registry = input.registry ?? DEFAULT_TUNING;
  if (!Array.isArray(input.keys)) throw new Error("Declared tuning keys must be an array.");
  const declaredKeys = input.keys.map((key) => {
    if (typeof key !== "string" || !key.trim()) throw new Error("Declared tuning keys must be non-empty strings.");
    return key;
  });
  const aliasIndex = aliasesBySuccessor(registry);
  const rows = tuningSearchDomain(declaredKeys, registry)
    .sort()
    .map((key) => {
      const before = resolvedKnobValue(key, input.incumbent, registry, aliasIndex);
      const after = resolvedKnobValue(key, input.candidate, registry, aliasIndex);
      return {
        key,
        before,
        after,
        intervention: (sameKnobValue(before, after) ? "NO_INTERVENTION" : "CHANGED") as TuningIntervention
      };
    });
  const changedKeys = rows.filter((row) => row.intervention === "CHANGED").map((row) => row.key);
  return {
    declaredKeys,
    rows,
    changedKeys,
    result: changedKeys.length > 0 ? "CHANGED" : "NO_INTERVENTION"
  };
}
