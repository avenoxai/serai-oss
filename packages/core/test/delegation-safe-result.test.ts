import { describe, expect, it } from "vitest";
import {
  DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES,
  projectDelegationSafeResult
} from "../src/delegation-watch.js";

const encoder = new TextEncoder();

function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function droppedFieldsOf(value: Record<string, unknown>): string[] {
  expect(Array.isArray(value.droppedFields)).toBe(true);
  return value.droppedFields as string[];
}

describe("projectDelegationSafeResult field-aware compaction", () => {
  // The existing non-serializable marker is 66 bytes. Its 64-byte case cannot
  // satisfy the byte invariant without changing the frozen projection contract.
  const boundaryCases = [64, 1_024, 16 * 1_024].flatMap((budget) => {
    const nested = {
      root: { next: { next: { next: { next: { next: { next: { leaf: "x".repeat(20_000) } } } } } } }
    };
    const items = Array.from({ length: 10_000 }, (_, index) => `item-${index}`);
    // Leave one byte for the high surrogate at the nominal cut. Keeping the
    // whole pair would exceed the string cap; keeping half would corrupt it.
    const prefixLength = budget === 64 ? 46 : budget === 1_024 ? 238 : 2_030;
    const originalStringBytes = prefixLength + 20_016;
    const cases: Array<{
      name: string;
      budget: number;
      input: Record<string, unknown>;
      expected: Record<string, unknown>;
    }> = [
      {
        name: "deep nesting beyond depth 6",
        budget,
        input: nested,
        expected: budget === 64 ? { truncated: true, originalBytes: 20_074 } : {
          root: { next: { next: { next: { next: { next: { truncated: true, omittedFields: 1 } } } } } },
          truncated: true,
          originalBytes: 20_074,
          droppedFields: ["root.next.next.next.next.next"]
        }
      },
      {
        name: "arrays over 16 items",
        budget,
        input: { items },
        expected: budget === 64 ? { truncated: true, originalBytes: 118_901 } : {
          items: [...items.slice(0, 16), { truncated: true, omittedItems: 9_984 }],
          truncated: true,
          originalBytes: 118_901,
          droppedFields: ["items"]
        }
      },
      {
        name: "a surrogate pair at the string cut point",
        budget,
        input: { value: `${"a".repeat(prefixLength)}🙂${"b".repeat(20_000)}` },
        expected: budget === 64 ? {
          truncated: true, originalBytes: originalStringBytes
        } : {
          value: `${"a".repeat(prefixLength)}…[+20004 bytes]`,
          truncated: true,
          originalBytes: originalStringBytes,
          droppedFields: ["value"]
        }
      },
      {
        name: "top-level key-name-only overflow",
        budget,
        input: { ["k".repeat(20_000)]: null },
        expected: { truncated: true, originalBytes: 20_009 }
      }
    ];
    if (budget >= 66) cases.push({
      name: "non-serializable BigInt input",
      budget,
      input: { value: 1n },
      expected: { truncated: true, reason: "safeResult was not JSON-serializable" }
    });
    return cases;
  });

  it.each(boundaryCases)("pins $name at a $budget-byte budget", ({ budget, input, expected }) => {
    const projected = projectDelegationSafeResult(input, budget);

    expect(projected).toEqual(expected);
    expect(serializedBytes(projected)).toBeLessThanOrEqual(budget);
  });

  it("passes empty and under-budget results through untouched and keeps the exact boundary", () => {
    const empty: Record<string, unknown> = {};
    expect(projectDelegationSafeResult(undefined)).toBeUndefined();
    expect(projectDelegationSafeResult(empty)).toBe(empty);

    const safeResult = {
      summary: "lane completed",
      reviewDecision: "approve",
      diagnostics: [{ status: "passed", command: "pnpm test", scope: "packages/core" }]
    };
    const serialized = JSON.stringify(safeResult);
    const exactBytes = encoder.encode(serialized).byteLength;

    const projected = projectDelegationSafeResult(safeResult, exactBytes);
    expect(projected).toBe(safeResult);
    expect(JSON.stringify(projected)).toBe(serialized);
    expect(projected).not.toHaveProperty("truncated");
  });

  it("keeps top-level fields, truncates fields independently, and reports every altered field", () => {
    const safeResult = {
      summary: "verification finished",
      body: "🙂".repeat(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES),
      trace: "t".repeat(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES * 2),
      reviewDecision: "approve",
      evidenceRefs: ["artifact://verification-log"]
    };
    const originalBytes = serializedBytes(safeResult);

    const projected = projectDelegationSafeResult(safeResult)!;
    const serialized = JSON.stringify(projected);

    expect(() => JSON.parse(serialized)).not.toThrow();
    expect(encoder.encode(serialized).byteLength)
      .toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
    expect(Object.keys(safeResult).every((key) => Object.hasOwn(projected, key)))
      .toBe(true);
    expect(projected).toMatchObject({
      truncated: true,
      originalBytes,
      summary: "verification finished",
      reviewDecision: "approve",
      evidenceRefs: ["artifact://verification-log"]
    });
    expect(projected.body).toMatch(/…\[\+\d+ bytes\]$/);
    expect(projected.trace).toMatch(/…\[\+\d+ bytes\]$/);
    expect(droppedFieldsOf(projected)).toEqual(expect.arrayContaining(["body", "trace"]));
  });

  it("caps huge arrays at their head and appends an omitted-item count marker", () => {
    const events = Array.from({ length: 10_000 }, (_, index) => `event-${index}`);
    const safeResult = { summary: "array result", events, tail: "still useful" };

    const projected = projectDelegationSafeResult(safeResult)!;
    const projectedEvents = projected.events as unknown[];

    expect(serializedBytes(projected)).toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
    expect(projectedEvents.slice(0, 16)).toEqual(events.slice(0, 16));
    expect(projectedEvents).toHaveLength(17);
    expect(projectedEvents[16]).toEqual({ truncated: true, omittedItems: 9_984 });
    expect(projected.tail).toBe("still useful");
    expect(droppedFieldsOf(projected)).toContain("events");
  });

  it("drops the largest compacted field first while retaining every top-level key", () => {
    const maxBytes = 1_200;
    const safeResult = {
      summary: "largest-first",
      largest: Array.from({ length: 100 }, () => "x".repeat(100)),
      medium: "m".repeat(1_000),
      small: "keep this"
    };

    const projected = projectDelegationSafeResult(safeResult, maxBytes)!;

    expect(serializedBytes(projected)).toBeLessThanOrEqual(maxBytes);
    expect(Object.keys(safeResult).every((key) => Object.hasOwn(projected, key)))
      .toBe(true);
    expect(projected.largest).toBeNull();
    expect(projected.medium).toMatch(/…\[\+\d+ bytes\]$/);
    expect(projected.small).toBe("keep this");
    expect(droppedFieldsOf(projected)).toEqual(expect.arrayContaining(["largest", "medium"]));
  });

  it("bounds deep nesting without losing the result's top-level shape", () => {
    let nested: Record<string, unknown> = {
      leaf: "z".repeat(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES * 2)
    };
    for (let depth = 0; depth < 12; depth += 1) {
      nested = { [`level${depth}`]: nested };
    }
    const safeResult = { summary: "deep result", nested, tail: "keep me" };

    const projected = projectDelegationSafeResult(safeResult)!;

    expect(serializedBytes(projected)).toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
    expect(projected).toMatchObject({ truncated: true, summary: "deep result", tail: "keep me" });
    expect(Object.keys(safeResult).every((key) => Object.hasOwn(projected, key))).toBe(true);
    expect(JSON.stringify(projected.nested)).toContain('"omittedFields":1');
    expect(droppedFieldsOf(projected).some((path) => path.startsWith("nested."))).toBe(true);
  });

  it("is deterministic for identical over-budget inputs and does not mutate them", () => {
    const safeResult = {
      summary: "deterministic",
      alpha: "a".repeat(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES),
      beta: "b".repeat(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES),
      items: Array.from({ length: 100 }, (_, index) => ({ index, label: `item-${index}` }))
    };
    const before = JSON.stringify(safeResult);

    const first = projectDelegationSafeResult(safeResult);
    const second = projectDelegationSafeResult(safeResult);

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(safeResult)).toBe(before);
  });

  it("returns a valid marker for malformed non-serializable results", () => {
    const cyclic: Record<string, unknown> = { summary: "cyclic" };
    cyclic.self = cyclic;

    const projected = projectDelegationSafeResult(cyclic);

    expect(projected).toEqual({
      truncated: true,
      reason: "safeResult was not JSON-serializable"
    });
    expect(() => JSON.stringify(projected)).not.toThrow();
  });
});
