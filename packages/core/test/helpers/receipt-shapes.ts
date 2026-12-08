// Receipt shapes for store round-trip suites.
//
// `hashReceipt` is sha256 over a canonical JSON rendering of the receipt, and every durable store
// keeps a receipt as JSON text (a journal line, a `payload_json` column, a JSONB column, a
// snapshot file). The shapes below are the ones where "the value that was signed" and "the value
// that comes back" can differ: an omitted key against an empty object, `undefined` members,
// `undefined`/`null`/holes inside arrays, non-finite numbers, key order, number spelling.
import { expect } from "vitest";

import { createReceipt, hashReceipt } from "../../src/receipt.js";
import type { ToolCallReceipt } from "../../src/types.js";

export interface ReceiptShape {
  label: string;
  /** `undefined` means the `metadata` key is omitted from the receipt altogether. */
  metadata: Record<string, unknown> | undefined;
  /** `undefined` means the `safeSummary` key is omitted from the receipt altogether. */
  safeSummary?: Record<string, unknown>;
}

const sparse: unknown[] = [1, 2, 3];
delete sparse[1];

export const RECEIPT_SHAPES: readonly ReceiptShape[] = Object.freeze([
  { label: "metadata omitted", metadata: undefined },
  { label: "metadata empty", metadata: {} },
  { label: "metadata populated", metadata: { source: "fixture", count: 2, ok: true, none: null } },
  { label: "metadata whose only member is undefined", metadata: { gone: undefined } },
  {
    label: "nested objects with undefined members",
    metadata: { outer: { kept: "x", gone: undefined, inner: { gone: undefined } }, gone: undefined }
  },
  { label: "arrays with undefined and null", metadata: { list: [undefined, null, 1, [undefined], { gone: undefined }] } },
  { label: "sparse array", metadata: { list: sparse } },
  { label: "empty containers", metadata: { list: [], record: {}, nested: [[], {}] } },
  { label: "non-finite and signed-zero numbers", metadata: { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, zero: -0 } },
  {
    label: "number spellings",
    metadata: { big: 1e21, small: 1e-7, sum: 0.1 + 0.2, unsafe: 2 ** 53 + 2, whole: 1.0, negative: -12.5 }
  },
  { label: "key order", metadata: { b: 1, a: 2, 10: "ten", 2: "two", B: 3, "": 4, aa: { z: 1, y: 2 } } },
  { label: "strings that need escaping", metadata: { quote: "\"\\\n\t", separator: "  ", "kéy": "väl" } },
  { label: "safe summary empty, metadata omitted", metadata: undefined, safeSummary: {} },
  { label: "safe summary with undefined members", metadata: {}, safeSummary: { kept: 1, gone: undefined, list: [undefined] } }
]);

/** Deterministic PRNG (mulberry32) so generated shapes are identical on every run. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const LEAVES: readonly unknown[] = [
  undefined, null, true, false, 0, -0, 1, -1, 0.5, 1e21, 1e-9, Number.NaN, Number.NEGATIVE_INFINITY,
  "", "text", "é", "line\nbreak"
];
const KEYS: readonly string[] = ["a", "b", "aa", "B", "0", "10", "2", "", "kéy", "z"];

function generatedValue(random: () => number, depth: number): unknown {
  const roll = random();
  if (depth >= 3 || roll < 0.5) return LEAVES[Math.floor(random() * LEAVES.length)];
  if (roll < 0.75) {
    return Array.from({ length: Math.floor(random() * 4) }, () => generatedValue(random, depth + 1));
  }
  return generatedRecord(random, depth + 1);
}

function generatedRecord(random: () => number, depth: number): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  const size = Math.floor(random() * 5);
  for (let index = 0; index < size; index += 1) {
    record[KEYS[Math.floor(random() * KEYS.length)]!] = generatedValue(random, depth);
  }
  return record;
}

/** `count` seeded-random metadata shapes; roughly one in eight omits the key altogether. */
export function generatedReceiptShapes(count: number, seed = 0x5e7a1): ReceiptShape[] {
  const random = prng(seed);
  return Array.from({ length: count }, (_unused, index) => {
    const omit = random() < 0.125;
    const withSummary = random() < 0.25;
    return {
      label: `generated #${index}`,
      metadata: omit ? undefined : generatedRecord(random, 0),
      ...(withSummary ? { safeSummary: generatedRecord(random, 1) } : {})
    };
  });
}

export function unsignedReceipt(receipt: ToolCallReceipt): Omit<ToolCallReceipt, "receiptHash"> {
  const { receiptHash: _receiptHash, ...value } = receipt;
  return value;
}

/** What a JSON text round trip makes of a value: the only form a durable store can hand back. */
export function jsonForm<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The verifier every store and every downstream reader applies: recompute the hash over the
 * receipt as held and compare it with the hash it carries. Nothing here normalises the receipt.
 */
export function expectReceiptVerifies(receipt: ToolCallReceipt): void {
  expect(receipt.receiptHash, `receipt ${receipt.id} carries no hash`).toMatch(/^[0-9a-f]{64}$/u);
  expect(hashReceipt(unsignedReceipt(receipt)), `receipt ${receipt.id} fails its own hash`).toBe(receipt.receiptHash);
}

/** One ledger, in order: gap-free sequence from 1 and every link naming its predecessor's hash. */
export function expectReceiptChain(receipts: readonly ToolCallReceipt[]): void {
  receipts.forEach((receipt, index) => {
    expectReceiptVerifies(receipt);
    expect(receipt.sequence, `receipt ${receipt.id} sequence`).toBe(index + 1);
    expect(receipt.previousReceiptHash, `receipt ${receipt.id} chain link`).toBe(receipts[index - 1]?.receiptHash);
  });
}

export type ReceiptShapeMode = "minted" | "raw";

/**
 * A receipt carrying `shape`. `minted` goes through `createReceipt`, the way production callers
 * build one (it redacts and thereby normalises the values). `raw` sets the shape on an already
 * minted receipt, so the store's append is the first thing to see the values untouched.
 */
export function shapedReceipt(
  base: Parameters<typeof createReceipt>[0],
  shape: ReceiptShape,
  mode: ReceiptShapeMode
): ToolCallReceipt {
  const fields = {
    ...(shape.metadata === undefined ? {} : { metadata: shape.metadata }),
    ...(shape.safeSummary === undefined ? {} : { safeSummary: shape.safeSummary })
  };
  return mode === "minted"
    ? createReceipt({ ...base, ...fields })
    : { ...createReceipt(base), ...fields } as ToolCallReceipt;
}

/**
 * The signed shape survived: a key omitted from the appended receipt is still omitted (not `{}`,
 * not `null`), a present one is still present, and its content is the JSON form of what was
 * appended.
 */
export function expectReceiptShape(receipt: ToolCallReceipt, appended: ToolCallReceipt, label: string): void {
  for (const key of ["metadata", "safeSummary"] as const) {
    const written = appended[key];
    if (written === undefined) {
      expect(receipt[key], `${label}: ${key} must stay omitted`).toBeUndefined();
      expect(Object.keys(receipt), `${label}: ${key} must stay omitted`).not.toContain(key);
    } else {
      expect(receipt[key], `${label}: ${key} content`).toStrictEqual(jsonForm(written));
    }
  }
}
