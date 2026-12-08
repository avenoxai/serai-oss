// Scope-free hashing and identifier primitives.
//
// `isUuid` and `deterministicUuid` are pure string functions: a regex test and a sha256 →
// RFC-4122-shaped fold. They lived in `supabase/row-mappers.ts` because the Supabase row builders
// were their first caller, but nothing about them is Supabase-specific — and that home made every
// caller (the scheduler, the scratchpad, self-service, tool-catalog reconcile) link the row-mapper
// module, and through it the rest of the Supabase runtime, for two helpers that never touch a
// database. `supabase/row-mappers.ts` re-exports both, so its own callers are unchanged.
// `stableJson` and `sha256` also live here so receipt hashing and tuning snapshot identity share
// one dependency-light implementation without linking receipt redaction into tuning validation.
import { createHash } from "node:crypto";
import type { UUID } from "./types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Canonical JSON: object members sorted by key (UTF-16 code units, the default `sort()` order),
 * `undefined`/function/symbol members dropped from objects and rendered `null` inside arrays, and
 * every primitive and key exactly as `JSON.stringify` renders it. Logical keys, receipt hashes and
 * deterministic ids are derived from these bytes and persisted, so the output is a compatibility
 * surface: `test/stable-json.test.ts` pins it byte-for-byte against the previous implementation.
 *
 * Each child is serialized exactly once. The previous shape probed every object member in a
 * `.filter` and serialized it again in the `.map`, so a value nested d objects deep was serialized
 * 2^d times (syncbloat-0923). Members are still visited in `Object.keys` order before sorting, so a
 * throwing member (a BigInt, a cycle) raises the same error first.
 */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return serializeStableJsonObject(value, new WeakSet<object>());
}

function serializeStableJsonValue(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return serializeStableJsonObject(value, ancestors);
}

function serializeStableJsonObject(value: object, ancestors: WeakSet<object>): string {
  if (ancestors.has(value)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = new Array<string>(value.length);
      for (let index = 0; index < value.length; index += 1) {
        items[index] = serializeStableJsonValue(value[index], ancestors) ?? "null";
      }
      return `[${items.join(",")}]`;
    }

    const record = value as Record<string, unknown>;
    const members: Array<[key: string, json: string]> = [];
    for (const key of Object.keys(record)) {
      const json = serializeStableJsonValue(record[key], ancestors) as string | undefined;
      if (json !== undefined) members.push([key, json]);
    }
    members.sort(compareMemberKeys);
    const parts = new Array<string>(members.length);
    for (let index = 0; index < members.length; index += 1) {
      const [key, json] = members[index]!;
      parts[index] = `${JSON.stringify(key)}:${json}`;
    }
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

// Object keys are unique, so this total order equals the default `Array.prototype.sort()`
// comparison (both compare UTF-16 code unit sequences).
function compareMemberKeys(left: [string, string], right: [string, string]): number {
  return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
}

export function sha256(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function isUuid(value: string | undefined): value is string {
  return Boolean(value && UUID_PATTERN.test(value));
}

/**
 * Fold an arbitrary seed into a stable v4-shaped UUID. Same seed ⇒ same id, forever: callers rely
 * on it to give a natural key (a slug, a scoped tuple) a UUID column value without a lookup, so the
 * derivation is a compatibility surface — never change the hash, the slice offsets, or the variant
 * nibble arithmetic.
 */
export function deterministicUuid(seed: string): UUID {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
