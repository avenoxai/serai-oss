import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashReceipt } from "../src/receipt.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store/in-memory.js";
import { hasJsonStableShape } from "../src/store/internal.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { MirrorSnapshotStore, persistMirrorSnapshot } from "../src/store/mirror.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { ToolCallReceipt } from "../src/types.js";
import {
  RECEIPT_SHAPES,
  expectReceiptChain,
  generatedReceiptShapes,
  jsonForm,
  shapedReceipt,
  unsignedReceipt,
  type ReceiptShape,
  type ReceiptShapeMode
} from "./helpers/receipt-shapes.js";

// The in-memory store is the base every other local store folds its ledger through, and the warm
// mirror a hook reads and writes IS one. A durable store keeps a receipt as JSON text and signs
// that form; this store has to sign the same form, or one receipt carries two hashes depending on
// which store a process happened to be handed. For a value a JSON round trip does not change that
// is nothing new, and the first test holds it to the hash the store produced before.

const SHAPES: readonly ReceiptShape[] = [...RECEIPT_SHAPES, ...generatedReceiptShapes(400)];
const SCOPE = { workspaceId: "ws-shape", projectId: "proj-shape" };

function base(index: number, keyed = false) {
  return {
    id: `shape-${index}`,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: "actor-shape",
    sessionId: "session-shape",
    toolName: "hub.receipt_shape_probe",
    riskLevel: "write" as const,
    status: "executed" as const,
    input: { index },
    ...(keyed ? { idempotencyKey: `shape-key-${index}` } : {})
  };
}

/**
 * The append this store performed before it signed the JSON form: chain the receipt behind the
 * previous one and hash the object exactly as handed in. Kept verbatim as the differential oracle.
 */
function legacyAppend(ledger: ToolCallReceipt[], receipt: ToolCallReceipt): ToolCallReceipt {
  const prior = ledger.at(-1);
  const chained = { ...receipt, previousReceiptHash: prior?.receiptHash, sequence: (prior?.sequence ?? 0) + 1 };
  const { receiptHash: _receiptHash, ...hashable } = chained;
  const sequenced = { ...chained, receiptHash: hashReceipt(hashable) };
  ledger.push(sequenced);
  return sequenced;
}

class Stamp {
  constructor(readonly at: string) {}
}

/** Values whose JSON text is not their in-memory shape. Each entry is a fresh `metadata`. */
const UNSTABLE: ReadonlyArray<[label: string, metadata: () => Record<string, unknown>, stored: unknown]> = [
  ["a Date", () => ({ at: new Date("2026-01-02T03:04:05.678Z") }), { at: "2026-01-02T03:04:05.678Z" }],
  ["an invalid Date", () => ({ at: new Date(Number.NaN) }), { at: null }],
  [
    "a Date nested in objects and arrays",
    () => ({ outer: { list: [1, [new Date("2026-01-02T03:04:05.678Z")]] } }),
    { outer: { list: [1, ["2026-01-02T03:04:05.678Z"]] } }
  ],
  ["an own toJSON", () => ({ custom: { hidden: 1, toJSON: () => ({ rendered: true }) } }), { custom: { rendered: true } }],
  ["a toJSON that renders nothing", () => ({ kept: 1, gone: { toJSON: () => undefined } }), { kept: 1 }],
  [
    "an inherited toJSON",
    () => ({ custom: Object.create({ toJSON: () => "inherited" }) as unknown }),
    { custom: "inherited" }
  ],
  [
    "boxed primitives",
    () => ({ number: new Number(7), text: new String("seven"), flag: new Boolean(false) }),
    { number: 7, text: "seven", flag: false }
  ],
  ["a class instance", () => ({ stamp: new Stamp("noon") }), { stamp: { at: "noon" } }],
  ["a Map and a Set", () => ({ map: new Map([["a", 1]]), set: new Set([1]) }), { map: {}, set: {} }],
  ["a typed array", () => ({ bytes: new Uint8Array([1, 2]) }), { bytes: { 0: 1, 1: 2 } }],
  ["a URL", () => ({ link: new URL("https://example.test/a?b=1") }), { link: "https://example.test/a?b=1" }],
  // JSON.stringify consults toJSON on a function too, and the canonical hash renders what the
  // hook returns as-is: members out of key order, or a Date, hash differently once stored.
  [
    "a function whose toJSON renders an unsorted record",
    () => ({ call: Object.assign(() => 1, { toJSON: () => ({ b: 1, a: 2 }) }) }),
    { call: { b: 1, a: 2 } }
  ],
  [
    "a function whose toJSON renders a Date, inside an array",
    () => ({ list: [Object.assign(() => 1, { toJSON: () => ({ z: 1, at: new Date("2026-01-02T03:04:05.678Z") }) })] }),
    { list: [{ z: 1, at: "2026-01-02T03:04:05.678Z" }] }
  ],
  ["a record from another realm", () => ({ foreign: runInNewContext("({ b: 1, a: [1, { c: 2 }] })") as unknown }), { foreign: { b: 1, a: [1, { c: 2 }] } }],
  // An accessor is read once for the stored text; reading it again for the hash could see
  // another value, so it is snapshotted even when it happens to render the same plain value.
  ["a getter that renders one plain value", () => ({ get computed() { return { b: 1, a: [undefined] }; } }), { computed: { b: 1, a: [null] } }],
  [
    "a getter on a prototype-less record",
    () => ({ inner: Object.create(null, { computed: { get: () => 7, enumerable: true } }) as unknown }),
    { inner: { computed: 7 } }
  ],
  [
    "an array element that is an accessor",
    () => ({ list: Object.defineProperty([1, 2], "1", { get: () => "two", enumerable: true }) }),
    { list: [1, "two"] }
  ]
];

const withNamedMember: unknown[] & { extra?: string } = [1, 2];
withNamedMember.extra = "ignored by JSON text and by the canonical hash";

describe("hasJsonStableShape", () => {
  it.each(SHAPES.map((shape) => [shape.label, shape] as const))("accepts %s", (_label, shape) => {
    expect(hasJsonStableShape(shape.metadata)).toBe(true);
    expect(hasJsonStableShape(shape.safeSummary)).toBe(true);
  });

  it.each(UNSTABLE.map(([label, metadata]) => [label, metadata] as const))("refuses %s", (_label, metadata) => {
    expect(hasJsonStableShape(metadata())).toBe(false);
  });

  it.each([
    ["a function member", { call: () => 1 }],
    ["a symbol member", { mark: Symbol("mark") }],
    ["a prototype-less record", Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 })],
    ["a toJSON that is not callable", { toJSON: "text", nested: { toJSON: 1 } }],
    ["a function with a toJSON that is not callable", { call: Object.assign(() => 1, { toJSON: "text" }) }],
    ["a symbol key", { kept: 1, [Symbol("key")]: new Date(0) }],
    ["a member that is not enumerable", Object.defineProperty({ kept: 1 }, "hidden", { value: new Date(0), enumerable: false })],
    ["an array with a named member", { list: withNamedMember }],
    ["an own __proto__ key", JSON.parse('{"__proto__":{"b":1,"a":2},"kept":1}') as Record<string, unknown>]
  ])("accepts %s, which JSON text and the canonical hash already treat alike", (_label, value) => {
    expect(hasJsonStableShape(value)).toBe(true);
    const receipt = shapedReceipt(base(0), { label: "probe", metadata: value }, "raw");
    expect(hashReceipt(unsignedReceipt(receipt))).toBe(hashReceipt(unsignedReceipt(jsonForm(receipt))));
  });

  it("refuses a BigInt once BigInt.prototype carries a toJSON, and signs its JSON form", () => {
    const prototype = BigInt.prototype as unknown as { toJSON?: () => unknown };
    prototype.toJSON = function toJSON(this: bigint) { return { text: String(this), big: true }; };
    try {
      const metadata = { big: 12n };
      expect(hasJsonStableShape(metadata)).toBe(false);
      const receipt = shapedReceipt(base(0), { label: "bigint", metadata }, "raw");
      const written = new InMemoryHubStore(createEmptyDataset()).appendReceipt(receipt);
      expect(written.metadata).toStrictEqual({ big: { text: "12", big: true } });
      expect(written.receiptHash).toBe(hashReceipt(unsignedReceipt(jsonForm(written))));
    } finally {
      delete prototype.toJSON;
    }
    expect(hasJsonStableShape({ big: 12n })).toBe(true);
  });

  it("walks an enumerable member someone put on Object.prototype, which can only force a round trip", () => {
    const prototype = Object.prototype as unknown as Record<string, unknown>;
    Object.defineProperty(prototype, "seraiShapeProbe", { value: new Date(0), enumerable: true, configurable: true, writable: true });
    try {
      expect(hasJsonStableShape({ kept: 1 })).toBe(false);
      expect(jsonForm({ kept: 1 })).toStrictEqual({ kept: 1 });
    } finally {
      delete prototype.seraiShapeProbe;
    }
    expect(hasJsonStableShape({ kept: 1 })).toBe(true);
  });

  it("refuses an inherited accessor without invoking it, on a record and at an array hole", () => {
    let reads = 0;
    const getter = { get: () => { reads += 1; return 1; }, enumerable: true, configurable: true };
    const objectPrototype = Object.prototype as unknown as Record<string, unknown>;
    const arrayPrototype = Array.prototype as unknown as Record<string, unknown>;
    const holed: unknown[] = [1, 2];
    delete holed[1];
    // The verdicts are asserted after the prototypes are restored: nothing else runs under them.
    let record: boolean;
    let list: boolean;
    Object.defineProperty(objectPrototype, "seraiAccessorProbe", getter);
    try {
      record = hasJsonStableShape({ kept: 1 });
    } finally {
      delete objectPrototype.seraiAccessorProbe;
    }
    Object.defineProperty(arrayPrototype, "1", getter);
    try {
      list = hasJsonStableShape({ list: holed });
    } finally {
      delete arrayPrototype["1"];
    }
    expect([record, list, reads]).toStrictEqual([false, false, 0]);
    expect(hasJsonStableShape({ kept: 1 })).toBe(true);
  });

  it("rejects a cycle in both shape detection and canonical hashing", () => {
    const cycle: Record<string, unknown> = { kept: 1 };
    cycle.self = cycle;
    expect(() => hasJsonStableShape(cycle)).toThrow(RangeError);
    // The canonical serializer detects ancestor cycles explicitly; the shape probe remains recursive.
    const hashCycle = () => hashReceipt(unsignedReceipt(shapedReceipt(base(0), { label: "cycle", metadata: cycle }, "raw")));
    expect(hashCycle).toThrow(TypeError);
    expect(hashCycle).toThrow("Converting circular structure to JSON");
  });

  it("refuses a root that carries its own toJSON", () => {
    expect(hasJsonStableShape({ a: 1, toJSON: () => ({}) })).toBe(false);
  });

  it("snapshots a changing getter once before signing the receipt", () => {
    let reads = 0;
    const metadata = {
      get computed() {
        reads += 1;
        return { read: reads };
      }
    };
    expect(hasJsonStableShape(metadata)).toBe(false);
    expect(reads).toBe(0);

    const receipt = shapedReceipt(base(0), { label: "changing getter", metadata }, "raw");
    const written = new InMemoryHubStore(createEmptyDataset()).appendReceipt(receipt);

    expect(reads).toBe(1);
    expect(written.metadata).toStrictEqual({ computed: { read: 1 } });
    expect(written.receiptHash).toBe(hashReceipt(unsignedReceipt(written)));
    // The held copy no longer carries the accessor: a later read cannot drift from the hash.
    expect(hasJsonStableShape(written.metadata)).toBe(true);
    expect(reads).toBe(1);
  });

  it("does not invoke a setter-only member, which JSON text renders as absent", () => {
    const metadata = Object.defineProperty({ kept: 1 }, "sink", { set() { throw new Error("never written"); }, enumerable: true });
    expect(hasJsonStableShape(metadata)).toBe(false);
    expect(jsonForm(metadata)).toStrictEqual({ kept: 1 });
  });
});

describe("InMemoryHubStore receipt shapes", () => {
  let directory: string;
  const sqliteStores: SqliteHubStore[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-memory-shape-")));
  });

  afterEach(() => {
    for (const store of sqliteStores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function mirror(): MirrorSnapshotStore {
    const mirrorDir = join(directory, "mirror");
    persistMirrorSnapshot(mirrorDir, createEmptyDataset(), SCOPE);
    return new MirrorSnapshotStore(createEmptyDataset(), mirrorDir);
  }

  function sqlite(): SqliteHubStore {
    const store = new SqliteHubStore(createEmptyDataset(), join(directory, "hub.sqlite"));
    sqliteStores.push(store);
    return store;
  }

  it.each<[ReceiptShapeMode, boolean]>([
    ["minted", false],
    ["minted", true],
    ["raw", false],
    ["raw", true]
  ])("signs every JSON-stable %s shape exactly as before (caller idempotency key: %s)", (mode, keyed) => {
    const appended = SHAPES.map((shape, index) => shapedReceipt(base(index, keyed), shape, mode));
    const store = new InMemoryHubStore(createEmptyDataset());
    const written = appended.map((receipt) => store.appendReceipt(receipt));
    const ledger: ToolCallReceipt[] = [];
    const expected = appended.map((receipt) => legacyAppend(ledger, receipt));

    expectReceiptChain(written);
    expect(written.map((receipt) => receipt.receiptHash)).toEqual(expected.map((receipt) => receipt.receiptHash));
    written.forEach((receipt, index) => {
      // Not merely an equal hash: the held receipt is the same object graph as before, down to
      // members that are present but undefined and the caller's own metadata object.
      expect(receipt, SHAPES[index]!.label).toStrictEqual(expected[index]);
      expect(receipt.metadata, SHAPES[index]!.label).toBe(appended[index]!.metadata);
      expect(receipt.safeSummary, SHAPES[index]!.label).toBe(appended[index]!.safeSummary);
    });
    expect(store.snapshot().receipts.map((receipt) => receipt.receiptHash))
      .toEqual(expected.map((receipt) => receipt.receiptHash));
  });

  it("signs every JSON-stable shape exactly as before on the warm mirror", () => {
    const appended = SHAPES.map((shape, index) => shapedReceipt(base(index), shape, "raw"));
    const store = mirror();
    const written = appended.map((receipt) => store.appendReceipt(receipt));
    const ledger: ToolCallReceipt[] = [];
    expect(written.map((receipt) => receipt.receiptHash))
      .toEqual(appended.map((receipt) => legacyAppend(ledger, receipt).receiptHash));
  });

  it.each(UNSTABLE)("signs the JSON form of %s, the same on every local store", (_label, metadata, stored) => {
    const receipts = [
      shapedReceipt(base(0), { label: "unstable", metadata: metadata() }, "raw"),
      shapedReceipt(base(1), { label: "after", metadata: undefined }, "raw"),
      shapedReceipt(base(2), { label: "unstable summary", metadata: {}, safeSummary: metadata() }, "raw")
    ];
    const stores = {
      memory: new InMemoryHubStore(createEmptyDataset()),
      mirror: mirror(),
      jsonl: new JsonlHubStore(createEmptyDataset(), join(directory, "hub.jsonl")),
      sqlite: sqlite()
    };
    const written = Object.fromEntries(Object.entries(stores).map(([name, store]) =>
      [name, receipts.map((receipt) => store.appendReceipt(receipt))]
    )) as Record<keyof typeof stores, ToolCallReceipt[]>;

    for (const [name, ledger] of Object.entries(written)) {
      expectReceiptChain(ledger);
      expect(ledger[0]!.metadata, name).toStrictEqual(stored);
      expect(ledger[2]!.safeSummary, name).toStrictEqual(stored);
      expect(ledger.map((receipt) => receipt.receiptHash), `${name} disagrees with the journal store`)
        .toEqual(written.jsonl.map((receipt) => receipt.receiptHash));
      // What the store handed back is what a reload hands back: nothing is lost in JSON text.
      expect(jsonForm(ledger), name).toEqual(ledger);
      for (const receipt of ledger) {
        expect(hasJsonStableShape(receipt.metadata), name).toBe(true);
        expect(hasJsonStableShape(receipt.safeSummary), name).toBe(true);
      }
    }
    expect(stores.memory.snapshot().receipts.map((receipt) => receipt.receiptHash))
      .toEqual(written.jsonl.map((receipt) => receipt.receiptHash));
    expect(stores.mirror.snapshot().receipts.map((receipt) => receipt.receiptHash))
      .toEqual(written.jsonl.map((receipt) => receipt.receiptHash));
    // The caller's own object is left as it was handed in.
    expect(hasJsonStableShape(receipts[0]!.metadata)).toBe(false);
  });

  it.each([false, true])("returns the held receipt when such a receipt is appended again (keyed: %s)", (keyed) => {
    const receipt = shapedReceipt(
      base(0, keyed),
      { label: "date", metadata: { at: new Date("2026-01-02T03:04:05.678Z") } },
      "raw"
    );
    for (const store of [new InMemoryHubStore(createEmptyDataset()), mirror()]) {
      const first = store.appendReceipt(receipt);
      expect(store.appendReceipt(receipt)).toBe(first);
      expect(store.appendReceipt(first)).toBe(first);
      expect(store.snapshot().receipts).toHaveLength(1);
    }
  });

  it("still refuses a value JSON text cannot carry", () => {
    const receipt = shapedReceipt(base(0), { label: "bigint", metadata: { big: 1n } }, "raw");
    const store = new InMemoryHubStore(createEmptyDataset());
    expect(() => store.appendReceipt(receipt)).toThrow(/BigInt/u);
    expect(() => store.appendReceipt({ ...receipt, metadata: { at: new Date(0), big: 1n } })).toThrow(/BigInt/u);
    expect(store.snapshot().receipts).toEqual([]);
  });
});
