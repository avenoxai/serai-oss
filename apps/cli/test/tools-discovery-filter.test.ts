import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { appliedToolCatalogFilter, boundToolCatalogEntries, filterToolCatalogEntries } from "../src/handlers/tools.js";

const entries = [
  { name: "hub.get_context", provider: "native", namespace: "hub" },
  { name: "git.fetch", provider: "native", namespace: "git" },
  { name: "github.push_branch", provider: "composio", namespace: "github" }
];
const select = (entry: (typeof entries)[number]) => entry;

describe("SP-06 CLI query and bounded catalog", () => {
  it("applies query instead of silently returning the whole catalog", () => {
    assert.deepEqual(filterToolCatalogEntries(entries, { query: "  FETCH " }, select), [entries[1]]);
    assert.deepEqual(appliedToolCatalogFilter({ query: " FETCH " }), { query: "fetch" });
  });
  it("distinguishes exact names from name-prefix matches", () => {
    assert.deepEqual(filterToolCatalogEntries(entries, { name: " GIT.FETCH " }, select), [entries[1]]);
    assert.deepEqual(filterToolCatalogEntries(entries, { name: "git" }, select), []);
  });
  for (const filter of [{ query: "" }, { query: "  " }, { name: "" }, { query: "image_gen" }, { name: "git.push" }]) {
    it(`does not widen absent or blank queries: ${JSON.stringify(filter)}`, () => {
      assert.deepEqual(filterToolCatalogEntries(entries, filter, select), []);
    });
  }
  it("AND-composes discovery with existing provider and namespace filters", () => {
    assert.deepEqual(filterToolCatalogEntries(entries, { query: "git", provider: "COMPOSIO", namespace: "github" }, select), [entries[2]]);
    assert.deepEqual(filterToolCatalogEntries(entries, { query: "fetch", provider: "composio" }, select), []);
  });
  it("leaves omitted filters unchanged", () => {
    assert.deepEqual(filterToolCatalogEntries(entries, {}, select), entries);
    assert.equal(appliedToolCatalogFilter({ query: undefined, name: undefined }), undefined);
  });
  it("filters before bounding and preserves the source and route-plan objects", () => {
    const before = structuredClone(entries);
    const matched = filterToolCatalogEntries(entries, { query: "git" }, select);
    const page = boundToolCatalogEntries(matched, (item) => item.name, 1);
    assert.deepEqual(page, { tools: [entries[1]], limit: 1, returned: 1, truncated: true });
    assert.equal(page.tools[0], entries[1]);
    assert.deepEqual(entries, before);
  });
  it("uses default 16, caps at 100, and reports truncation accurately", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ name: `tool.${String(i).padStart(3, "0")}` }));
    const page = boundToolCatalogEntries(many, (item) => item.name);
    assert.equal(page.returned, 16);
    assert.equal(page.truncated, true);
    const capped = boundToolCatalogEntries(many, (item) => item.name, 100000);
    assert.equal(capped.limit, 100);
    assert.equal(capped.returned, 100);
    assert.equal(capped.truncated, true);
    assert.deepEqual(boundToolCatalogEntries([], (item: { name: string }) => item.name), { tools: [], limit: 16, returned: 0, truncated: false });
    assert.equal(boundToolCatalogEntries(many.slice(0, 16), (item) => item.name).truncated, false);
  });
  for (const limit of [0, -1, 2.5, NaN, Infinity, "2", null]) {
    it(`rejects invalid limits (${String(limit)}) without an unbounded fallback`, () => {
      assert.throws(() => boundToolCatalogEntries(entries, (entry) => entry.name, limit), /hub tools --limit must be a positive integer/);
    });
  }
});
