import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { cloneDataset, cloneDatasetReusingRows, cloneDatasetWithRowSerializations } from "../src/store/internal.js";
import type { HubDataset } from "../src/types.js";

// cloneDatasetWithRowSerializations is the SQLite store's rollback copy. The store later treats
// a retained string as "the JSON of the rollback row" without serializing that row again, so the
// copy has to be exactly what cloneDataset produced and each retained string has to be exactly
// what serializing the copied row gives.

function arrayKeys(dataset: HubDataset): string[] {
  return Object.entries(dataset).filter(([, value]) => Array.isArray(value)).map(([key]) => key);
}

function asDataset(value: Record<string, unknown>): HubDataset {
  return value as unknown as HubDataset;
}

describe("cloneDatasetWithRowSerializations", () => {
  it("produces the same copy as cloneDataset for a populated dataset", () => {
    const source = createDemoDataset();
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    expect(JSON.stringify(dataset)).toBe(JSON.stringify(cloneDataset(source)));
    expect(Object.keys(dataset)).toEqual(Object.keys(cloneDataset(source)));
    expect([...rowSerializations.keys()].sort()).toEqual(arrayKeys(source).sort());
    // The fixture must actually exercise rows, or the loop below proves nothing.
    expect(source.receipts.length + source.memories.length).toBeGreaterThan(0);
  });

  it("retains, per row, the JSON of both the source row and the copied row", () => {
    const source = createDemoDataset();
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    for (const key of arrayKeys(source)) {
      const sourceRows = (source as unknown as Record<string, unknown[]>)[key] ?? [];
      const copiedRows = (dataset as unknown as Record<string, unknown[]>)[key] ?? [];
      expect(copiedRows).toHaveLength(sourceRows.length);
      const retained = rowSerializations.get(key) ?? [];
      expect(retained).toHaveLength(sourceRows.length);
      sourceRows.forEach((row, index) => {
        expect(retained[index]).toBe(JSON.stringify(row));
        expect(retained[index]).toBe(JSON.stringify(copiedRows[index]));
      });
    }
  });

  it("shares no row with the source, so a later edit reaches neither the copy nor its JSON", () => {
    const source = createDemoDataset();
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    const before = JSON.stringify(dataset);
    const retainedBefore = [...(rowSerializations.get("memories") ?? [])];
    expect(source.memories.length).toBeGreaterThan(0);
    source.memories.forEach((row, index) => {
      expect(dataset.memories[index]).not.toBe(row);
      row.content = "edited after capture";
      row.subject = "edited after capture";
    });
    source.memories.pop();
    expect(JSON.stringify(dataset)).toBe(before);
    expect(rowSerializations.get("memories")).toEqual(retainedBefore);
  });

  it("reuses an earlier detached capture while detecting same-position in-place changes", () => {
    const source = asDataset({ memories: [
      { id: "changed", nested: { value: "before" } },
      { id: "retained", nested: { value: "same" } }
    ] });
    const first = cloneDatasetWithRowSerializations(source);
    const firstJson = JSON.stringify(first.dataset);
    const rows = source.memories as unknown as { id: string; nested: { value: string } }[];
    rows[0]!.nested.value = "after";
    const next = cloneDatasetWithRowSerializations(source, first);
    expect(next.dataset).toEqual(cloneDataset(source));
    expect(next.dataset.memories[0]).not.toBe(first.dataset.memories[0]);
    expect(next.dataset.memories[1]).toBe(first.dataset.memories[1]);
    expect(next.dataset.memories).not.toBe(source.memories);
    expect(JSON.stringify(first.dataset)).toBe(firstJson);
    rows[0]!.nested.value = "edited after capture";
    rows[1]!.nested.value = "edited after capture";
    expect(next.dataset.memories).toEqual([
      { id: "changed", nested: { value: "after" } },
      { id: "retained", nested: { value: "same" } }
    ]);
  });

  it("still evaluates throwing JSON hooks before reusing any earlier capture", () => {
    const source = asDataset({ memories: [{ id: "a" }] });
    const first = cloneDatasetWithRowSerializations(source);
    Object.defineProperty(source, "toJSON", {
      configurable: true,
      value: () => { throw new Error("root capture refused"); }
    });
    expect(() => cloneDatasetWithRowSerializations(source, first)).toThrow("root capture refused");
    delete (source as unknown as { toJSON?: unknown }).toJSON;
    Object.assign(source.memories[0]!, { toJSON: () => { throw new Error("row capture refused"); } });
    expect(() => cloneDatasetWithRowSerializations(source, first)).toThrow("row capture refused");
  });

  it.each([
    ["an undefined property", { id: "a", gone: undefined }],
    ["a nested Date", { id: "b", at: new Date("2026-10-05T00:00:00.000Z") }],
    ["a row-level toJSON", { id: "c", toJSON: () => ({ id: "c", viaToJson: true }) }],
    ["integer-like keys out of order", { id: "d", map: { b: 1, 10: 2, 2: 3, a: 4 } }],
    ["values JSON turns into null", { id: "e", values: [Number.NaN, Infinity, undefined, () => 1] }],
    ["negative zero and nested arrays", { id: "f", values: [-0, [[], [{}]]] }]
  ])("matches cloneDataset and stays stable under re-serialization for a row with %s", (_label, row) => {
    const source = asDataset({ memories: [row], counters: { total: 1, skipped: undefined }, note: "top" });
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    expect(JSON.stringify(dataset)).toBe(JSON.stringify(cloneDataset(source)));
    expect(dataset).toEqual(cloneDataset(source));
    const retained = rowSerializations.get("memories") ?? [];
    expect(retained).toEqual([JSON.stringify(row)]);
    expect(JSON.stringify(dataset.memories[0])).toBe(retained[0]);
  });

  it("copies an element JSON cannot represent as null, as cloneDataset does", () => {
    const source = asDataset({ memories: [undefined, () => 1, null, { id: "kept" }] });
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    expect(dataset.memories).toEqual([null, null, null, { id: "kept" }]);
    expect(dataset).toEqual(cloneDataset(source));
    expect(rowSerializations.get("memories")).toEqual(["null", "null", "null", JSON.stringify({ id: "kept" })]);
  });

  it("omits a top-level value JSON cannot represent and keeps the other top-level kinds", () => {
    const source = asDataset({ memories: [], gone: undefined, fn: () => 1, nothing: null, count: 3, nested: { a: [1] } });
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(source);
    expect(dataset).toEqual({ memories: [], nothing: null, count: 3, nested: { a: [1] } });
    expect(dataset).toEqual(cloneDataset(source));
    expect((dataset as unknown as { nested: unknown }).nested).not.toBe((source as unknown as { nested: unknown }).nested);
    // Only array collections carry row serializations.
    expect([...rowSerializations.keys()]).toEqual(["memories"]);
  });

  it("handles a dataset with no collections", () => {
    const { dataset, rowSerializations } = cloneDatasetWithRowSerializations(asDataset({}));
    expect(dataset).toEqual({});
    expect(rowSerializations.size).toBe(0);
  });

  it("throws where cloneDataset throws: a circular row, a BigInt, and a throwing root toJSON", () => {
    const circular: Record<string, unknown> = { id: "loop" };
    circular.self = circular;
    for (const source of [
      asDataset({ memories: [circular] }),
      asDataset({ memories: [{ id: "big", value: BigInt(1) }] }),
      asDataset({ memories: [], counters: { value: BigInt(1) } })
    ]) {
      expect(() => cloneDataset(source)).toThrow(TypeError);
      expect(() => cloneDatasetWithRowSerializations(source)).toThrow(TypeError);
    }
    const hooked = asDataset({ memories: [], toJSON: () => { throw new Error("root toJSON refused"); } });
    expect(() => cloneDataset(hooked)).toThrow(/root toJSON refused/);
    expect(() => cloneDatasetWithRowSerializations(hooked)).toThrow(/root toJSON refused/);
  });
});

// cloneDatasetReusingRows is the SQLite store's commit copy: it takes unchanged rows from the
// rollback image instead of parsing them again. The image is detached from the live dataset by
// construction, and the copy must stay detached from the live dataset even if it were not.
describe("cloneDatasetReusingRows", () => {
  function rows(dataset: HubDataset): unknown[] {
    return dataset.memories as unknown as unknown[];
  }

  function reuse(source: HubDataset, reusable: HubDataset, retained: readonly unknown[] = rows(reusable)) {
    return cloneDatasetReusingRows(source, reusable, new Map([["memories", retained.map((row) => JSON.stringify(row) ?? "null")]]));
  }

  it("detaches a reused row when the reusable image aliases the source row", () => {
    const shared = { id: "aliased", nested: { value: "original" } };
    const source = asDataset({ memories: [shared] });
    const reusable = asDataset({ memories: [shared] });
    const result = reuse(source, reusable);

    expect(result.dataset.memories[0]).not.toBe(shared);
    shared.nested.value = "edited";
    expect(result.dataset.memories[0]).toEqual({ id: "aliased", nested: { value: "original" } });
    expect(result.rowSerializations.get("memories")).toEqual([JSON.stringify({ id: "aliased", nested: { value: "original" } })]);
  });

  it("copies only the aliased row and still takes the detached ones from the image", () => {
    const shared = { id: "shared" };
    const source = asDataset({ memories: [{ id: "first" }, shared, { id: "last" }] });
    const reusable = asDataset({ memories: [{ id: "first" }, shared, { id: "last" }] });
    const result = reuse(source, reusable);

    expect(rows(result.dataset)).toEqual(rows(source));
    expect(rows(result.dataset)[0]).toBe(rows(reusable)[0]);
    expect(rows(result.dataset)[2]).toBe(rows(reusable)[2]);
    expect(rows(result.dataset)[1]).not.toBe(shared);
    rows(result.dataset).forEach((row, index) => expect(row).not.toBe(rows(source)[index]));
    // The image itself is not modified: it still holds the row it was handed.
    expect(rows(reusable)[1]).toBe(shared);
  });

  it("never hands back the source's own row array, even when it has nothing to copy", () => {
    const sharedRows: unknown[] = [];
    const source = asDataset({ memories: sharedRows });
    const reusable = asDataset({ memories: sharedRows });
    const result = reuse(source, reusable);

    expect(rows(result.dataset)).not.toBe(sharedRows);
    sharedRows.push({ id: "appended later" });
    expect(rows(result.dataset)).toEqual([]);
  });

  it("detaches every row when the image and the source hold one array", () => {
    const sharedRows = [{ id: "a", tags: ["x"] }, { id: "b", tags: ["y"] }];
    const source = asDataset({ memories: sharedRows });
    const result = reuse(source, asDataset({ memories: sharedRows }));

    expect(rows(result.dataset)).not.toBe(sharedRows);
    sharedRows[0]!.tags.push("edited");
    sharedRows.pop();
    expect(rows(result.dataset)).toEqual([{ id: "a", tags: ["x"] }, { id: "b", tags: ["y"] }]);
  });

  it("keeps the whole image array, uncopied, when no row changed and none is shared", () => {
    const source = asDataset({ memories: [{ id: "a" }, { id: "b" }] });
    const reusable = asDataset({ memories: [{ id: "a" }, { id: "b" }] });

    expect(rows(reuse(source, reusable).dataset)).toBe(rows(reusable));
  });

  it("does not treat equal primitive rows as shared", () => {
    const source = asDataset({ memories: [null, 7, "text", true] });
    const reusable = asDataset({ memories: [null, 7, "text", true] });
    const result = reuse(source, reusable);

    // Nothing to detach, so nothing is copied: the image array comes back as it is.
    expect(rows(result.dataset)).toBe(rows(reusable));
    expect(result.rowSerializations.get("memories")).toEqual(["null", "7", "\"text\"", "true"]);
  });

  it("copies a changed row and leaves the image's row as it was", () => {
    const source = asDataset({ memories: [{ id: "a", content: "new" }, { id: "b" }] });
    const reusable = asDataset({ memories: [{ id: "a", content: "old" }, { id: "b" }] });
    const result = reuse(source, reusable);

    expect(rows(result.dataset)).toEqual([{ id: "a", content: "new" }, { id: "b" }]);
    expect(rows(result.dataset)[0]).not.toBe(rows(source)[0]);
    expect(rows(result.dataset)[1]).toBe(rows(reusable)[1]);
    expect(rows(reusable)[0]).toEqual({ id: "a", content: "old" });
  });

  it.each([
    ["a source that grew", [{ id: "a" }, { id: "b" }, { id: "c" }], [{ id: "a" }, { id: "b" }]],
    ["a source that shrank", [{ id: "a" }], [{ id: "a" }, { id: "b" }]],
    ["an image with no such collection", [{ id: "a" }], undefined]
  ])("matches cloneDataset for %s, sharing nothing with the source", (_label, sourceRows, imageRows) => {
    const source = asDataset({ memories: sourceRows, note: "top" });
    const reusable = asDataset(imageRows ? { memories: imageRows } : {});
    const result = reuse(source, reusable, imageRows ?? []);

    expect(result.dataset).toEqual(cloneDataset(source));
    expect(rows(result.dataset)).toHaveLength(sourceRows.length);
    rows(result.dataset).forEach((row, index) => expect(row).not.toBe(sourceRows[index]));
    expect(result.rowSerializations.get("memories")).toEqual(sourceRows.map((row) => JSON.stringify(row)));
    expect(rows(reusable)?.length).toBe(imageRows?.length);
  });
});
