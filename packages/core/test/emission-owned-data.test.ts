import { describe, expect, it } from "vitest";

import { buildContextOutputDraft } from "../src/bench-trace/measure.js";
import { captureOwnedEmissionData, finalizeEmission } from "../src/emission/finalizer.js";
import { captureOwnedStringSet } from "../src/emission/owned-data.js";
import type {
  EmissionContribution,
  EmissionProjectionDraft,
  EmissionRenderState,
  FinalizeEmissionInput
} from "../src/emission/types.js";

const FINAL_INPUT_ERROR = "Invalid final emission input";
const TRACE_INPUT_ERROR = "Invalid bench emission trace input";

interface Counter { reads: number; calls: number; traps: number }
interface Built { value: unknown; count: Counter; verifyAlias?: boolean }
interface Expected { accepted: boolean; encoded?: string; aliasClonedSeparately?: boolean }
interface MatrixCase {
  id: string;
  operation: "json" | "snapshot" | "set";
  build: () => Built;
  expected: Expected;
}

function counter(): Counter {
  return { reads: 0, calls: 0, traps: 0 };
}

function dataProperty(target: object, key: PropertyKey, value: unknown, enumerable = true): object {
  Object.defineProperty(target, key, { value, enumerable, configurable: true, writable: true });
  return target;
}

function accessorProperty(target: object, key: PropertyKey, count: Counter, enumerable = true): object {
  Object.defineProperty(target, key, {
    enumerable,
    configurable: true,
    get() {
      count.reads += 1;
      return "ACCESSOR_VALUE";
    }
  });
  return target;
}

function contribution(content: unknown, id = "owned-data", eligibilityKey = "session-start"): EmissionContribution {
  return {
    id,
    kind: "scope",
    channel: "hook.stdout",
    mandatory: true,
    priority: 1,
    producer: "owned-data-producer",
    source: { ref: `owned-data://${id}`, hash: "a".repeat(64) },
    cacheClass: "stable",
    contextEpoch: "epoch-1",
    eligibilityKey,
    dedupKey: `${id}-v1`,
    codec: "canonical-json.v1",
    content,
    variants: []
  };
}

function renderAll(state: EmissionRenderState): EmissionProjectionDraft[] {
  return state.obligations.map((obligation) => ({
    channel: obligation.channel,
    serialized: obligation.serialized,
    modelVisible: true,
    contributionId: obligation.contributionId,
    accountingClass: obligation.role === "selected.mandatory"
      ? "mandatory" as const
      : obligation.role === "selected.optional" ? "optional" as const : "recovery" as const,
    obligationKey: obligation.key,
    obligationRole: obligation.role,
    codec: obligation.codec,
    commitment: obligation.commitment
  }));
}

function finalizeJson(content: unknown) {
  return finalizeEmission({
    emissionId: "owned-data-matrix",
    profile: { id: "changed-prompt", maxRawTokens: 500 },
    contextEpoch: "epoch-1",
    expectedProducers: ["owned-data-producer"],
    hostProjection: "complete",
    contributions: [contribution(content)],
    render: renderAll
  });
}

function finalizeSet(eligibleKeys: unknown) {
  return finalizeEmission({
    emissionId: "owned-data-set",
    profile: { id: "changed-prompt", maxRawTokens: 500 },
    contextEpoch: "epoch-1",
    expectedProducers: ["owned-data-producer"],
    hostProjection: "complete",
    contributions: [contribution({ safe: true })],
    eligibleKeys: eligibleKeys as FinalizeEmissionInput["eligibleKeys"],
    render: renderAll
  });
}

const cases: MatrixCase[] = [];
function add(id: string, operation: MatrixCase["operation"], build: () => Built, expected: Expected): void {
  cases.push({ id, operation, build, expected });
}

for (const [id, value, encoded] of [
  ["json-null", null, "null"],
  ["json-false", false, "false"],
  ["json-zero", 0, "0"],
  ["json-negative-zero", -0, "0"],
  ["json-empty-string", "", "\"\""],
  ["json-empty-array", [], "[]"],
  ["json-empty-object", {}, "{}"],
  ["json-tag-literal", "<selected/>", "\"<selected/>\""],
  ["json-whitespace", " \n\t", "\" \\n\\t\""],
  ["json-nested-falsey", { a: [false, 0, "", null] }, "{\"a\":[false,0,\"\",null]}"],
  ["json-ordinal-key-sort", { z: 1, a: 2 }, "{\"a\":2,\"z\":1}"]
] as const) add(id, "json", () => ({ value, count: counter() }), { accepted: true, encoded });

add("json-null-prototype-object", "json", () => {
  const value = Object.create(null) as Record<string, unknown>;
  value.safe = false;
  return { value, count: counter() };
}, { accepted: true, encoded: "{\"safe\":false}" });

add("json-special-data-keys", "json", () => {
  const value = {};
  dataProperty(value, "__proto__", "proto-data");
  dataProperty(value, "constructor", 0);
  dataProperty(value, "map", "method-name-as-data");
  dataProperty(value, "prototype", false);
  dataProperty(value, "toJSON", "method-name-as-data");
  return { value, count: counter() };
}, {
  accepted: true,
  encoded: "{\"__proto__\":\"proto-data\",\"constructor\":0,\"map\":\"method-name-as-data\",\"prototype\":false,\"toJSON\":\"method-name-as-data\"}"
});

add("snapshot-undefined-optional", "snapshot", () => ({ value: { optional: undefined }, count: counter() }), { accepted: true });
add("snapshot-bigint", "snapshot", () => ({ value: 1n, count: counter() }), { accepted: true });
add("snapshot-nonfinite-number", "snapshot", () => ({ value: Number.POSITIVE_INFINITY, count: counter() }), { accepted: true });
add("snapshot-repeated-shared-alias", "snapshot", () => {
  const shared = { value: 1 };
  return { value: { left: shared, right: shared }, count: counter(), verifyAlias: true };
}, { accepted: true, aliasClonedSeparately: true });

for (const [id, value] of [
  ["json-undefined", undefined],
  ["json-bigint", 1n],
  ["json-nan", Number.NaN],
  ["json-positive-infinity", Number.POSITIVE_INFINITY],
  ["json-function", () => 1],
  ["json-symbol", Symbol("x")]
] as const) add(id, "json", () => ({ value, count: counter() }), { accepted: false });

add("json-array-enumerable-index-accessor", "json", () => {
  const count = counter();
  const value: unknown[] = [];
  accessorProperty(value, "0", count, true);
  value.length = 1;
  return { value, count };
}, { accepted: false });

add("json-array-nonenumerable-index-accessor", "json", () => {
  const count = counter();
  const value: unknown[] = [];
  accessorProperty(value, "0", count, false);
  value.length = 1;
  return { value, count };
}, { accepted: false });

add("json-array-nonenumerable-index-data", "json", () => {
  const value: unknown[] = [];
  dataProperty(value, "0", "hidden", false);
  value.length = 1;
  return { value, count: counter() };
}, { accepted: false });

add("json-array-inherited-numeric-accessor", "json", () => {
  const count = counter();
  const inherited = Object.create(Array.prototype) as object;
  accessorProperty(inherited, "0", count, true);
  const value: unknown[] = [];
  value.length = 1;
  Object.setPrototypeOf(value, inherited);
  return { value, count };
}, { accepted: false });

add("json-nested-array-accessor", "json", () => {
  const count = counter();
  const nested: unknown[] = [];
  accessorProperty(nested, "0", count, true);
  nested.length = 1;
  return { value: { nested }, count };
}, { accepted: false });

add("json-object-accessor", "json", () => {
  const count = counter();
  return { value: accessorProperty({}, "value", count), count };
}, { accepted: false });

add("json-nested-object-accessor", "json", () => {
  const count = counter();
  return { value: { nested: accessorProperty({}, "value", count) }, count };
}, { accepted: false });

add("json-object-nonenumerable-data", "json", () => ({
  value: dataProperty({}, "hidden", 1, false), count: counter()
}), { accepted: false });
add("json-sparse-array", "json", () => ({ value: new Array(1), count: counter() }), { accepted: false });
add("json-array-extra-string-key", "json", () => ({ value: Object.assign([1], { extra: 2 }), count: counter() }), { accepted: false });
add("json-array-symbol-key", "json", () => {
  const value = [1];
  dataProperty(value, Symbol("extra"), 2);
  return { value, count: counter() };
}, { accepted: false });
add("json-object-symbol-key", "json", () => {
  const value = { a: 1 };
  dataProperty(value, Symbol("extra"), 2);
  return { value, count: counter() };
}, { accepted: false });

for (const [id, key, accessor] of [
  ["json-array-own-map-method", "map", false],
  ["json-array-own-map-accessor", "map", true],
  ["json-array-own-tojson-method", "toJSON", false],
  ["json-array-own-tojson-accessor", "toJSON", true]
] as const) add(id, "json", () => {
  const count = counter();
  const value = [1];
  if (accessor) accessorProperty(value, key, count);
  else dataProperty(value, key, function ownedMethod() { count.calls += 1; return []; });
  return { value, count };
}, { accepted: false });

for (const [id, accessor] of [
  ["json-array-own-iterator-method", false],
  ["json-array-own-iterator-accessor", true]
] as const) add(id, "json", () => {
  const count = counter();
  const value = [1];
  if (accessor) accessorProperty(value, Symbol.iterator, count);
  else dataProperty(value, Symbol.iterator, function ownedIterator() { count.calls += 1; return [][Symbol.iterator](); });
  return { value, count };
}, { accepted: false });

for (const [id, key, accessor] of [
  ["json-object-map-method", "map", false],
  ["json-object-map-accessor", "map", true],
  ["json-object-tojson-method", "toJSON", false],
  ["json-object-tojson-accessor", "toJSON", true]
] as const) add(id, "json", () => {
  const count = counter();
  const value = {};
  if (accessor) accessorProperty(value, key, count);
  else dataProperty(value, key, function ownedMethod() { count.calls += 1; return {}; });
  return { value, count };
}, { accepted: false });

add("json-exotic-object-prototype", "json", () => {
  const count = counter();
  const prototype = accessorProperty({}, "inherited", count);
  return { value: Object.create(prototype), count };
}, { accepted: false });
add("json-exotic-array-prototype", "json", () => {
  const count = counter();
  const prototype = accessorProperty(Object.create(Array.prototype), "inherited", count);
  const value = [1];
  Object.setPrototypeOf(value, prototype);
  return { value, count };
}, { accepted: false });
for (const [id, value] of [
  ["json-date", new Date(0)],
  ["json-map", new Map([["a", 1]])],
  ["json-set", new Set([1])]
] as const) add(id, "json", () => ({ value, count: counter() }), { accepted: false });

add("json-object-cycle", "json", () => {
  const value: Record<string, unknown> = {};
  value.self = value;
  return { value, count: counter() };
}, { accepted: false });
add("json-array-cycle", "json", () => {
  const value: unknown[] = [];
  value.push(value);
  return { value, count: counter() };
}, { accepted: false });
add("json-nested-function", "json", () => ({ value: { nested: () => 1 }, count: counter() }), { accepted: false });
add("json-nested-symbol", "json", () => ({ value: { nested: Symbol("x") }, count: counter() }), { accepted: false });

for (const [id, target] of [
  ["json-object-proxy", { a: 1 }],
  ["json-array-proxy", [1]]
] as const) add(id, "json", () => {
  const count = counter();
  const value = new Proxy(target, {
    getPrototypeOf(inner) { count.traps += 1; return Reflect.getPrototypeOf(inner); },
    ownKeys(inner) { count.traps += 1; return Reflect.ownKeys(inner); },
    getOwnPropertyDescriptor(inner, key) { count.traps += 1; return Reflect.getOwnPropertyDescriptor(inner, key); },
    get(inner, key, receiver) { count.traps += 1; return Reflect.get(inner, key, receiver); }
  });
  return { value, count };
}, { accepted: false });

add("eligible-set-valid", "set", () => ({ value: new Set(["session-start", "prompt"]), count: counter() }), { accepted: true });
for (const [id, accessor] of [
  ["eligible-set-own-iterator-method", false],
  ["eligible-set-own-iterator-accessor", true]
] as const) add(id, "set", () => {
  const count = counter();
  const value = new Set(["session-start"]);
  if (accessor) accessorProperty(value, Symbol.iterator, count);
  else dataProperty(value, Symbol.iterator, function ownedIterator() { count.calls += 1; return ["other"].values(); });
  return { value, count };
}, { accepted: false });
add("eligible-set-subclass", "set", () => {
  class CustomSet extends Set<string> {}
  return { value: new CustomSet(["session-start"]), count: counter() };
}, { accepted: false });
add("eligible-set-proxy", "set", () => {
  const count = counter();
  const value = new Proxy(new Set(["session-start"]), {
    getPrototypeOf(inner) { count.traps += 1; return Reflect.getPrototypeOf(inner); },
    ownKeys(inner) { count.traps += 1; return Reflect.ownKeys(inner); },
    get(inner, key, receiver) { count.traps += 1; return Reflect.get(inner, key, receiver); }
  });
  return { value, count };
}, { accepted: false });

describe("T02 descriptor-safe owned-data 61-case matrix", () => {
  it("ports all 61 sealed cases", () => {
    expect(cases).toHaveLength(61);
  });

  for (const item of cases) {
    it(item.id, () => {
      const built = item.build();
      let accepted = false;
      let encoded: string | undefined;
      let message: string | undefined;
      let aliasClonedSeparately: boolean | undefined;
      try {
        if (item.operation === "json") {
          const result = finalizeJson(built.value);
          accepted = result.ok;
          if (result.ok) encoded = result.value.serializedModelVisible;
        } else if (item.operation === "set") {
          const result = finalizeSet(built.value);
          accepted = result.ok;
        } else {
          const captured = captureOwnedEmissionData(built.value) as Record<string, unknown>;
          accepted = true;
          if (built.verifyAlias) {
            aliasClonedSeparately = captured.left !== captured.right
              && Object.isFrozen(captured.left) && Object.isFrozen(captured.right);
          }
        }
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(accepted).toBe(item.expected.accepted);
      if (item.expected.encoded !== undefined) expect(encoded).toBe(item.expected.encoded);
      if (item.expected.aliasClonedSeparately !== undefined) {
        expect(aliasClonedSeparately).toBe(item.expected.aliasClonedSeparately);
      }
      expect(built.count).toEqual({ reads: 0, calls: 0, traps: 0 });
      if (!accepted) expect(message).toBe(FINAL_INPUT_ERROR);
    });
  }
});

describe("T02 owned-data caller seams", () => {
  it("captures ordinary Set entries in intrinsic iteration order", () => {
    expect(captureOwnedStringSet(new Set(["session-start", "prompt"]), FINAL_INPUT_ERROR))
      .toEqual(["session-start", "prompt"]);
  });

  it.each(["<selected/>", " \n\t"])("keeps nonempty text content literal: %j", (content) => {
    const textContribution = { ...contribution(content), codec: "text.utf8.v1" as const };
    const result = finalizeEmission({
      emissionId: "owned-data-text",
      profile: { id: "changed-prompt", maxRawTokens: 500 },
      contextEpoch: "epoch-1",
      expectedProducers: ["owned-data-producer"],
      contributions: [textContribution],
      render: renderAll
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.serializedModelVisible).toBe(content);
  });

  it("rejects top-level finalizer accessors before reading them", () => {
    let reads = 0;
    const input = Object.defineProperty({}, "emissionId", {
      enumerable: true,
      get() { reads += 1; return "owned-data"; }
    });
    expect(() => finalizeEmission(input as FinalizeEmissionInput)).toThrow(FINAL_INPUT_ERROR);
    expect(reads).toBe(0);
  });

  it("preserves nested typed keys through capture so validation rejects unknown fields", () => {
    const invalidContribution = { ...contribution({ safe: true }), unknownField: "must-not-disappear" };
    expect(() => finalizeEmission({
      emissionId: "owned-data-unknown-field",
      profile: { id: "changed-prompt", maxRawTokens: 500 },
      contextEpoch: "epoch-1",
      expectedProducers: ["owned-data-producer"],
      contributions: [invalidContribution],
      render: renderAll
    })).toThrow(FINAL_INPUT_ERROR);
  });

  it("rejects renderer-result methods without invoking them and keeps render-failed semantics", () => {
    let calls = 0;
    const result = finalizeEmission({
      emissionId: "owned-data-renderer",
      profile: { id: "changed-prompt", maxRawTokens: 500 },
      contextEpoch: "epoch-1",
      expectedProducers: ["owned-data-producer"],
      contributions: [contribution({ safe: true })],
      render(state) {
        const drafts = renderAll(state);
        dataProperty(drafts, "map", function unsafeMap() { calls += 1; return []; });
        return drafts;
      }
    });
    expect(result).toMatchObject({ ok: false, error: { code: "emission_profile_impossible", reason: "render-failed" } });
    expect(calls).toBe(0);
  });

  it("rejects unknown renderer draft fields instead of normalizing them away", () => {
    const result = finalizeEmission({
      emissionId: "owned-data-renderer-fields",
      profile: { id: "changed-prompt", maxRawTokens: 500 },
      contextEpoch: "epoch-1",
      expectedProducers: ["owned-data-producer"],
      contributions: [contribution({ safe: true })],
      render(state) {
        return renderAll(state).map((draft) => ({ ...draft, unknownField: "must-not-disappear" }));
      }
    });
    expect(result).toMatchObject({ ok: false, error: { code: "emission_profile_impossible", reason: "render-failed" } });
  });

  it("rejects trace projection methods and proxies without user code", () => {
    let calls = 0;
    const projection = [{ channel: "hook.stdout", serialized: "TRACE", modelVisible: true }];
    dataProperty(projection, "map", function unsafeMap() { calls += 1; return []; });
    expect(() => buildContextOutputDraft({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      projection
    })).toThrow(TRACE_INPUT_ERROR);
    expect(calls).toBe(0);

    expect(() => buildContextOutputDraft({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      projection: [{ channel: "hook.stdout", serialized: "TRACE", modelVisible: true, unknownField: "must-not-disappear" }]
    } as never)).toThrow(TRACE_INPUT_ERROR);

    let traps = 0;
    const proxy = new Proxy({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      serialized: "TRACE"
    }, {
      getPrototypeOf(target) { traps += 1; return Reflect.getPrototypeOf(target); },
      ownKeys(target) { traps += 1; return Reflect.ownKeys(target); }
    });
    expect(() => buildContextOutputDraft(proxy as never)).toThrow(TRACE_INPUT_ERROR);
    expect(traps).toBe(0);
  });
});
