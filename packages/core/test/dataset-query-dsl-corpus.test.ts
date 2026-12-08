// Dataset Query DSL — adversarial corpus suite.
//
// Source: reports/ops-layer-dsl-corpus-2026-07-06.md (80+ spec-first QA cases), with every
// AMBIGUITY item resolved by "Amendments v1.1" in docs/architecture/adr-operations-layer-v1.md
// (the amendments are BINDING over the corpus where they disagree):
//   #4  closed field-key grammar ^[a-z][a-z0-9_]{0,63}$; __proto__/constructor/prototype rejected
//   #5  numeric aggregate over non-number stored value → data_integrity error RESULT, not a throw
//   #9  limit: reject-never-clamp (absent → 200; integer 1..2000; everything else → typed error)
//   #10 $cycleStart/$cycleEnd valid ONLY inside operation KPI sources — enforced at operation
//       create/update in packages/core/src/operations.ts (validateKpiSourceWindow), NOT in the DSL;
//       at the DSL layer un-substituted placeholders are inert strings (pinned below)
//   #14 default order observed_at ASC, ingest_id ASC, id ASC (groups: groupBy keys ASC);
//       range ops on dims.* rejected; count takes no field
//
// This file deliberately does NOT duplicate packages/core/test/datasets.test.ts. Already covered
// there (and skipped here): row-schema happy/malformed matrix, __proto__/constructor row-schema
// property keys, duplicate slug, dims ["constructor"], ingest happy path, atomic batch rejection
// with offending indexes, empty batch, unknown value key at ingest, idempotent replay, void +
// double-void, unknown field "nope" / dims.ghost / values.__proto__, dims range-op (gte only),
// count-with-field, sum on string key, limit rejects [0,-1,2.5,2001,"10"] and accepts absent/2000,
// default plain-select order over distinct timestamps, grouped sum/count with orderBy alias,
// avg/min/max round6, empty-match single aggregate group, voided sum via queryDataset,
// data_integrity error result.
//
// SOURCE BUGS surfaced by this corpus — NOW FIXED by the DSL strictness pass (migration
// 20260707020000_dataset_query_strict.sql keeps the RPC in lockstep). Each is asserted here as the
// NEW strict behavior; the matching `it.todo` markers were flipped to real passing tests:
//   1. where-condition operands are type-checked against the field's declared type — a non-numeric
//      operand on a numeric key, a non-string on dims, a non-boolean on a boolean key, etc. throw a
//      typed `type_mismatch` (no more Number()/String() coercion; this also closes the RPC-cast hazard).
//   2. observed_at bounds must be strict zoned ISO-8601 instants — malformed ISO, epoch numbers, and
//      impossible calendar dates (2026-02-30) throw `invalid_datetime` (Date.parse no longer normalizes).
//   3. observed_at eq/neq/in compare PARSED INSTANTS for every op family (parity with Postgres
//      timestamptz) — equivalent ISO encodings now agree across ops.
//   4. an invalid orderBy dir throws `invalid_order_direction` (no silent coercion to "asc").
//   5. duplicate aggregate aliases throw `duplicate_alias` (no silent last-write-wins overwrite).
//   6. empty/whitespace dim keys are rejected at dataset create (assertSafeKey, symmetric with
//      row_schema property keys); range ops on string/boolean value keys are rejected too.
//   7. malformed condition shapes (missing/non-string field, non-array where) throw typed validation
//      errors, not raw TypeErrors.
//   8. non-string dim values are rejected at ingest with a typed row error (no String() coercion).
//   9. an array value under eq/neq throws a typed validation error (it no longer scalarizes to null).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  DATASET_QUERY_DEFAULT_LIMIT,
  DATASET_QUERY_HARD_CAP,
  DatasetIngestRejectedError,
  evaluateDatasetQuery,
  validateDatasetQuery,
  validateDatasetRowSchema
} from "../src/datasets.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  DatasetQueryRequest,
  DatasetQueryResult,
  DatasetRecord,
  DatasetRowRecord
} from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const T0 = "2026-06-01T00:00:00.000Z";
const T_NOW = "2026-06-10T00:00:00.000Z";

const D1 = "2026-06-01T00:00:00.000Z";
const D2 = "2026-06-02T00:00:00.000Z";
const D4 = "2026-06-04T00:00:00.000Z";
const D5 = "2026-06-05T00:00:00.000Z";

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T_NOW));
});
afterAll(() => {
  vi.useRealTimers();
});

// Corpus-shaped schema: integer, number, string, boolean value keys + one optional numeric (ctr).
const corpusSchema = {
  type: "object",
  properties: {
    impressions: { type: "integer" },
    clicks: { type: "integer" },
    spend: { type: "number" },
    ctr: { type: "number" },
    note: { type: "string" },
    active: { type: "boolean" }
  },
  required: ["impressions", "clicks", "spend"]
};
const CORPUS_DIMS = ["channel", "post_id", "region", "campaign"];

function mkRow(
  id: string,
  ingestId: string,
  observedAt: string,
  dims: Record<string, string>,
  values: Record<string, number | string | boolean>
): DatasetRowRecord {
  return {
    id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    datasetId: "ds_corpus",
    ingestId,
    observedAt,
    dims,
    values,
    createdAt: observedAt
  };
}

// The corpus shared fixture (live rows only — voided-batch exclusion happens in queryDataset and is
// exercised through the store below, mirroring the corpus's voidedIngestIds).
function corpusFixture(): { def: DatasetRecord; rows: DatasetRowRecord[] } {
  const def: DatasetRecord = {
    id: "ds_corpus",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    ownerId: "user_avenox",
    name: "Growth corpus",
    slug: "growth_corpus",
    description: "",
    status: "active",
    rowSchema: validateDatasetRowSchema(corpusSchema),
    dims: CORPUS_DIMS,
    createdAt: T0,
    updatedAt: T0
  };
  const rows = [
    mkRow("r1", "ing_a", D1, { channel: "x", post_id: "p1", region: "us", campaign: "alpha" }, {
      impressions: 10, clicks: 1, spend: 2.5, ctr: 0.1, note: "launch", active: true
    }),
    mkRow("r2", "ing_a", D2, { channel: "x", post_id: "p2", region: "eu", campaign: "alpha" }, {
      impressions: 20, clicks: 3, spend: 4, ctr: 0.15, note: "boost", active: true
    }),
    // r4 has NO ctr — pins missing-optional-value semantics.
    mkRow("r4", "ing_c", D4, { channel: "email", post_id: "p4", region: "tr", campaign: "beta" }, {
      impressions: 7, clicks: 1, spend: 1, note: "newsletter", active: false
    }),
    mkRow("r5", "ing_c", D5, { channel: "x", post_id: "p5", region: "us", campaign: "alpha" }, {
      impressions: 0, clicks: 0, spend: 0, ctr: 0, note: "zero", active: false
    })
  ];
  return { def, rows };
}

function q(request: Omit<DatasetQueryRequest, "dataset">): DatasetQueryRequest {
  return { dataset: "growth_corpus", ...request };
}

function ids(result: DatasetQueryResult): string[] {
  return (result.rows ?? []).map((row) => row.id);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function expectPrototypeClean(): void {
  expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("polluted");
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

// ------------------------------------------------------------------------------------------------
// Op × field matrix — every op against every field family (happy path)
// ------------------------------------------------------------------------------------------------

describe("op × field matrix", () => {
  const { def, rows } = corpusFixture();

  it.each<[string, DatasetQueryRequest["where"], string[]]>([
    // observed_at × every op (eq/neq/in against the exact stored format — see the lexical-instant
    // asymmetry block below for equivalent-format probes).
    ["observed_at eq", [{ field: "observed_at", op: "eq", value: D2 }], ["r2"]],
    ["observed_at neq", [{ field: "observed_at", op: "neq", value: D2 }], ["r1", "r4", "r5"]],
    ["observed_at in", [{ field: "observed_at", op: "in", value: [D1, D4] }], ["r1", "r4"]],
    ["observed_at gte", [{ field: "observed_at", op: "gte", value: "2026-06-04T00:00:00Z" }], ["r4", "r5"]],
    ["observed_at lte", [{ field: "observed_at", op: "lte", value: "2026-06-02T00:00:00Z" }], ["r1", "r2"]],
    ["observed_at gt", [{ field: "observed_at", op: "gt", value: "2026-06-02T00:00:00Z" }], ["r4", "r5"]],
    ["observed_at lt", [{ field: "observed_at", op: "lt", value: "2026-06-02T00:00:00Z" }], ["r1"]],
    // dims.<k> × the non-range ops (range ops on dims are rejected — amendment #14, below).
    ["dims eq", [{ field: "dims.channel", op: "eq", value: "x" }], ["r1", "r2", "r5"]],
    ["dims neq", [{ field: "dims.channel", op: "neq", value: "x" }], ["r4"]],
    ["dims in", [{ field: "dims.channel", op: "in", value: ["email", "x"] }], ["r1", "r2", "r4", "r5"]],
    // values.<k> numeric × every op.
    ["values eq", [{ field: "values.impressions", op: "eq", value: 20 }], ["r2"]],
    ["values neq", [{ field: "values.impressions", op: "neq", value: 0 }], ["r1", "r2", "r4"]],
    ["values in", [{ field: "values.impressions", op: "in", value: [0, 7, 20] }], ["r2", "r4", "r5"]],
    ["values gte", [{ field: "values.impressions", op: "gte", value: 10 }], ["r1", "r2"]],
    ["values lte", [{ field: "values.impressions", op: "lte", value: 7 }], ["r4", "r5"]],
    ["values gt", [{ field: "values.impressions", op: "gt", value: 7 }], ["r1", "r2"]],
    ["values lt", [{ field: "values.impressions", op: "lt", value: 7 }], ["r5"]],
    // string + boolean value keys under eq.
    ["string values eq", [{ field: "values.note", op: "eq", value: "boost" }], ["r2"]],
    ["boolean values eq true", [{ field: "values.active", op: "eq", value: true }], ["r1", "r2"]],
    ["boolean values eq false", [{ field: "values.active", op: "eq", value: false }], ["r4", "r5"]],
    // optional numeric key: rows missing the key never match a range op.
    ["optional values gte skips missing", [{ field: "values.ctr", op: "gte", value: 0.1 }], ["r1", "r2"]]
  ])("%s", (_label, where, expected) => {
    const res = evaluateDatasetQuery(def, rows, q({ where }));
    expect(res.mode).toBe("rows");
    expect(ids(res)).toEqual(expected);
    expect(res.truncated).toBe(false);
  });

  it("combines multiple where clauses with AND", () => {
    const res = evaluateDatasetQuery(def, rows, q({
      where: [
        { field: "dims.channel", op: "eq", value: "x" },
        { field: "values.impressions", op: "gt", value: 0 }
      ]
    }));
    expect(ids(res)).toEqual(["r1", "r2"]);
  });

  it("treats an empty in array as a valid always-false predicate", () => {
    const res = evaluateDatasetQuery(def, rows, q({
      where: [{ field: "dims.channel", op: "in", value: [] }]
    }));
    expect(res.mode).toBe("rows");
    expect(ids(res)).toEqual([]);
    expect(res.returned).toBe(0);
    expect(res.truncated).toBe(false);
  });

  it("handles a hostile 5000-entry in array without error or truncation of matches", () => {
    const huge = Array.from({ length: 5000 }, (_unused, i) => `pp${i}`);
    huge.push("p1", "p4");
    const res = evaluateDatasetQuery(def, rows, q({
      where: [{ field: "dims.post_id", op: "in", value: huge }]
    }));
    expect(ids(res)).toEqual(["r1", "r4"]);
  });
});

describe("range-op rejection on dims (amendment #14)", () => {
  const { def } = corpusFixture();

  // datasets.test.ts covers gte only; the amendment pins all four.
  it.each(["gte", "lte", "gt", "lt"] as const)("rejects %s on dims.channel", (op) => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "dims.channel", op, value: "email" }] }), def)
    ).toThrow(new RegExp(`range op "${op}" is not allowed on a dimension \\("dims\\.channel"\\)`));
  });
});

// ------------------------------------------------------------------------------------------------
// Aggregates — typing matrix, unknown fn, missing field, aliases
// ------------------------------------------------------------------------------------------------

describe("aggregate typing", () => {
  const { def, rows } = corpusFixture();
  const numericFns = ["sum", "avg", "min", "max"] as const;

  it.each(
    numericFns.flatMap((fn) =>
      (["values.note", "values.active", "dims.channel", "observed_at"] as const).map(
        (field) => [fn, field] as const
      )
    )
  )("rejects %s over non-numeric field %s", (fn, field) => {
    expect(() => validateDatasetQuery(q({ aggregates: [{ fn, field }] }), def)).toThrow(
      new RegExp(`fn "${fn}" requires a number/integer values\\.<key>, got "${field.replace(".", "\\.")}"`)
    );
  });

  it.each(numericFns)("rejects %s without a field", (fn) => {
    expect(() => validateDatasetQuery(q({ aggregates: [{ fn }] }), def)).toThrow(
      new RegExp(`fn "${fn}" requires a field`)
    );
  });

  it("rejects an unknown aggregate fn", () => {
    expect(() =>
      validateDatasetQuery(q({ aggregates: [{ fn: "median" as never, field: "values.spend" }] }), def)
    ).toThrow(/unknown fn "median"/);
  });

  it("rejects an unknown values key in an aggregate field", () => {
    expect(() =>
      validateDatasetQuery(q({ aggregates: [{ fn: "sum", field: "values.revenue" }] }), def)
    ).toThrow(/unknown values key "revenue"/);
  });

  it("computes the whole numeric fn matrix over the live fixture", () => {
    const res = evaluateDatasetQuery(def, rows, q({
      aggregates: [
        { fn: "sum", field: "values.impressions", as: "s" },
        { fn: "avg", field: "values.clicks", as: "a" },
        { fn: "min", field: "values.spend", as: "mn" },
        { fn: "max", field: "values.spend", as: "mx" },
        { fn: "count" }
      ]
    }));
    expect(res.mode).toBe("aggregate");
    expect(res.groups).toHaveLength(1);
    expect(res.groups![0]!.values).toEqual({ s: 37, a: 1.25, mn: 0, mx: 4, count: 4 });
  });

  it("skips rows missing an optional key in numeric aggregates while count counts rows", () => {
    // r4 has no ctr: sum/avg only see 3 values; count is row cardinality, field-independent.
    const res = evaluateDatasetQuery(def, rows, q({
      aggregates: [
        { fn: "sum", field: "values.ctr", as: "s" },
        { fn: "avg", field: "values.ctr", as: "a" },
        { fn: "count" }
      ]
    }));
    expect(res.groups![0]!.values).toEqual({ s: 0.25, a: 0.083333, count: 4 });
  });

  it("derives default aliases fn_<key> and count", () => {
    const validated = validateDatasetQuery(
      q({ aggregates: [{ fn: "sum", field: "values.impressions" }, { fn: "count" }] }),
      def
    );
    expect(validated.aggregates.map((agg) => agg.alias)).toEqual(["sum_impressions", "count"]);
    // The default alias is orderable like an explicit one.
    const res = evaluateDatasetQuery(def, rows, q({
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.impressions" }],
      orderBy: [{ field: "sum_impressions", dir: "desc" }]
    }));
    expect(res.groups!.map((g) => [g.group["dims.channel"], g.values.sum_impressions])).toEqual([
      ["x", 30],
      ["email", 7]
    ]);
  });

  // Finding #5 (fixed): duplicate aggregate aliases are rejected with a typed validation error
  // instead of silently overwriting each other (last-write-wins) in the group values record.
  it("rejects duplicate aggregate aliases with a typed validation error", () => {
    expect(() =>
      validateDatasetQuery(q({
        aggregates: [
          { fn: "sum", field: "values.impressions", as: "metric" },
          { fn: "count", as: "metric" }
        ]
      }), def)
    ).toThrow(/duplicate aggregate alias "metric" \(duplicate_alias\)/);
  });

  it("rejects a duplicate that collides with a default alias", () => {
    // The first aggregate's default alias is `sum_impressions`; the second names it explicitly.
    expect(() =>
      validateDatasetQuery(q({
        aggregates: [
          { fn: "sum", field: "values.impressions" },
          { fn: "count", as: "sum_impressions" }
        ]
      }), def)
    ).toThrow(/duplicate aggregate alias "sum_impressions" \(duplicate_alias\)/);
  });

  it("allows groupBy on values.* and observed_at (grammar-wide), keying groups by stringified value", () => {
    // The corpus expected dims-only grouping; the implementation resolves ANY grammar field.
    // Group keys are strings, so the default group order is LEXICAL: "0" < "10" < "20" < "7".
    const res = evaluateDatasetQuery(def, rows, q({
      groupBy: ["values.impressions"],
      aggregates: [{ fn: "count" }]
    }));
    expect(res.groups!.map((g) => g.group["values.impressions"])).toEqual(["0", "10", "20", "7"]);
    expect(res.groups!.every((g) => g.values.count === 1)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------
// Unknown dataset / dims key / values key — every grammar position
// ------------------------------------------------------------------------------------------------

describe("unknown dataset and unknown keys", () => {
  const { def } = corpusFixture();

  it("rejects an unknown dataset ref through the store", async () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    await expect(
      hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: "missing_dataset" } })
    ).rejects.toThrow(/Unknown dataset: missing_dataset/);
  });

  it("does not resolve a project-scoped dataset from outside its project", async () => {
    const hub = new InMemoryHubStore(createDemoDataset());
    hub.createDataset({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      name: "Scoped", slug: "scoped-metrics", rowSchema: corpusSchema, now: T0
    });
    await expect(
      hub.queryDataset({ workspaceId: WS, request: { dataset: "scoped-metrics" } })
    ).rejects.toThrow(/Unknown dataset: scoped-metrics/);
  });

  it.each<[string, DatasetQueryRequest, RegExp]>([
    ["unknown dims key in where", q({ where: [{ field: "dims.platform", op: "eq", value: "x" }] }), /unknown dims key "platform"/],
    ["unknown values key in where", q({ where: [{ field: "values.revenue", op: "gt", value: 0 }] }), /unknown values key "revenue"/],
    ["unknown dims key in groupBy", q({ groupBy: ["dims.platform"], aggregates: [{ fn: "count" }] }), /unknown dims key "platform"/],
    ["unknown values key in groupBy", q({ groupBy: ["values.revenue"], aggregates: [{ fn: "count" }] }), /unknown values key "revenue"/],
    ["unknown values key in plain orderBy", q({ orderBy: [{ field: "values.revenue" }] }), /unknown values key "revenue"/],
    ["bare dims", q({ where: [{ field: "dims", op: "eq", value: "x" }] }), /invalid field "dims"/],
    ["bare values", q({ where: [{ field: "values", op: "eq", value: 1 }] }), /invalid field "values"/],
    ["unknown family", q({ where: [{ field: "metrics.impressions", op: "gt", value: 1 }] }), /invalid field "metrics\.impressions"/],
    ["raw column name", q({ where: [{ field: "channel", op: "eq", value: "x" }] }), /invalid field "channel"/],
    ["empty field", q({ where: [{ field: "", op: "eq", value: "x" }] }), /invalid field ""/]
  ])("%s", (_label, request, pattern) => {
    expect(() => validateDatasetQuery(request, def)).toThrow(pattern);
  });

  it("looks keys up as data, never walking the prototype chain", () => {
    // "tostring"/"hasownproperty" pass the key grammar but are unknown — proving membership is
    // checked against the null-prototype schema containers, not inherited Object members.
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "dims.tostring", op: "eq", value: "x" }] }), def)
    ).toThrow(/unknown dims key "tostring"/);
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "values.hasownproperty", op: "eq", value: 1 }] }), def)
    ).toThrow(/unknown values key "hasownproperty"/);
  });

  it("rejects an unknown op", () => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "values.impressions", op: "contains" as never, value: 1 }] }), def)
    ).toThrow(/unknown op "contains"/);
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "values.impressions", op: "between" as never, value: [1, 2] }] }), def)
    ).toThrow(/unknown op "between"/);
  });
});

// ------------------------------------------------------------------------------------------------
// orderBy — aliases, group keys, hostile fields, direction handling, null placement
// ------------------------------------------------------------------------------------------------

describe("orderBy", () => {
  const { def, rows } = corpusFixture();

  it("rejects an unknown alias on an aggregate query", () => {
    expect(() =>
      validateDatasetQuery(q({
        aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }],
        orderBy: [{ field: "missing_alias", dir: "desc" }]
      }), def)
    ).toThrow(/orderBy "missing_alias" is not a group key or aggregate alias/);
  });

  it("rejects a raw field that is neither group key nor alias on an aggregate query", () => {
    expect(() =>
      validateDatasetQuery(q({
        groupBy: ["dims.channel"],
        aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }],
        orderBy: [{ field: "values.spend", dir: "desc" }]
      }), def)
    ).toThrow(/orderBy "values\.spend" is not a group key or aggregate alias/);
  });

  it("rejects a hostile orderBy field in both modes", () => {
    expect(() =>
      validateDatasetQuery(q({ aggregates: [{ fn: "count" }], orderBy: [{ field: "__proto__" }] }), def)
    ).toThrow(/orderBy "__proto__" is not a group key or aggregate alias/);
    expect(() => validateDatasetQuery(q({ orderBy: [{ field: "__proto__" }] }), def)).toThrow(
      /invalid field "__proto__"/
    );
  });

  it("orders groups by a group key", () => {
    const res = evaluateDatasetQuery(def, rows, q({
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "count" }],
      orderBy: [{ field: "dims.channel", dir: "desc" }]
    }));
    expect(res.groups!.map((g) => g.group["dims.channel"])).toEqual(["x", "email"]);
  });

  it.each<[string, DatasetQueryRequest["orderBy"], string[]]>([
    ["values desc", [{ field: "values.impressions", dir: "desc" }], ["r2", "r1", "r4", "r5"]],
    ["observed_at desc", [{ field: "observed_at", dir: "desc" }], ["r5", "r4", "r2", "r1"]],
    ["dims asc then observed_at asc", [{ field: "dims.channel", dir: "asc" }, { field: "observed_at", dir: "asc" }], ["r4", "r1", "r2", "r5"]]
  ])("plain select orders by %s", (_label, orderBy, expected) => {
    expect(ids(evaluateDatasetQuery(def, rows, q({ orderBy })))).toEqual(expected);
  });

  it("places missing numeric values nulls-last on asc and nulls-first on desc", () => {
    // r4 has no ctr.
    expect(ids(evaluateDatasetQuery(def, rows, q({ orderBy: [{ field: "values.ctr", dir: "asc" }] }))))
      .toEqual(["r5", "r1", "r2", "r4"]);
    expect(ids(evaluateDatasetQuery(def, rows, q({ orderBy: [{ field: "values.ctr", dir: "desc" }] }))))
      .toEqual(["r4", "r2", "r1", "r5"]);
  });

  // Finding #4 (fixed): an unknown orderBy direction is rejected with a typed validation error
  // instead of being silently coerced to "asc".
  it("rejects an unknown orderBy direction with a typed validation error", () => {
    expect(() =>
      validateDatasetQuery(q({ orderBy: [{ field: "observed_at", dir: "sideways" as never }] }), def)
    ).toThrow(/orderBy dir "sideways" must be "asc" or "desc" \(invalid_order_direction\)/);
    // Also on an aggregate query (dir validated before the alias/group-key check).
    expect(() =>
      validateDatasetQuery(q({ aggregates: [{ fn: "count" }], orderBy: [{ field: "count", dir: "ASC" as never }] }), def)
    ).toThrow(/invalid_order_direction/);
  });

  it("still accepts asc, desc, and an omitted dir (defaulting to asc)", () => {
    expect(validateDatasetQuery(q({ orderBy: [{ field: "observed_at", dir: "asc" }] }), def).orderBy[0]!.dir).toBe("asc");
    expect(validateDatasetQuery(q({ orderBy: [{ field: "observed_at", dir: "desc" }] }), def).orderBy[0]!.dir).toBe("desc");
    expect(validateDatasetQuery(q({ orderBy: [{ field: "observed_at" }] }), def).orderBy[0]!.dir).toBe("asc");
  });
});

// ------------------------------------------------------------------------------------------------
// Limits — reject-never-clamp (amendment #9); boundary values not covered by datasets.test.ts
// ------------------------------------------------------------------------------------------------

describe("limit boundaries (amendment #9)", () => {
  const { def, rows } = corpusFixture();

  it("exports the pinned constants", () => {
    expect(DATASET_QUERY_DEFAULT_LIMIT).toBe(200);
    expect(DATASET_QUERY_HARD_CAP).toBe(2000);
  });

  it.each([1, 200, 2000])("accepts integer limit %d", (limit) => {
    expect(validateDatasetQuery(q({ limit }), def).limit).toBe(limit);
  });

  it("applies the default when absent", () => {
    const res = evaluateDatasetQuery(def, rows, q({}));
    expect(res.limit).toBe(200);
    expect(res.returned).toBe(4);
    expect(res.truncated).toBe(false);
  });

  // datasets.test.ts covers [0, -1, 2.5, 2001, "10"]; these pin the remaining hostile encodings and
  // the EXACT error split between the integer check and the range check.
  it.each<[string, unknown, RegExp]>([
    ["NaN", Number.NaN, /limit must be an integer/],
    ["Infinity", Number.POSITIVE_INFINITY, /limit must be an integer/],
    ["boolean", true, /limit must be an integer/],
    ["null", null, /limit must be an integer/],
    ["negative float", -2.5, /limit must be an integer/],
    ["hard cap + 1", DATASET_QUERY_HARD_CAP + 1, /limit must be between 1 and 2000/],
    ["huge", 1_000_000, /limit must be between 1 and 2000/],
    ["zero", 0, /limit must be between 1 and 2000/]
  ])("rejects (never clamps) %s", (_label, limit, pattern) => {
    expect(() => validateDatasetQuery(q({ limit: limit as never }), def)).toThrow(pattern);
  });
});

// ------------------------------------------------------------------------------------------------
// Hostile keys (amendment #4) — query grammar and dataset-create boundaries
// ------------------------------------------------------------------------------------------------

describe("hostile keys (amendment #4)", () => {
  const { def } = corpusFixture();

  it.each<[string, RegExp]>([
    // Dangerous triplet — explicit prototype-pollution guard (values.__proto__ is covered in
    // datasets.test.ts; these are the remaining positions).
    ["dims.__proto__", /dimension key "__proto__" is not allowed \(prototype-pollution guard\)/],
    ["dims.constructor", /dimension key "constructor" is not allowed/],
    ["dims.prototype", /dimension key "prototype" is not allowed/],
    ["values.constructor", /value key "constructor" is not allowed/],
    ["values.prototype", /value key "prototype" is not allowed/],
    // Grammar violations: empty, dotted, quoted, unicode, uppercase, SQL payload.
    ["dims.", /dimension key "" must match/],
    ["values.", /value key "" must match/],
    ["dims.utm.source", /dimension key "utm\.source" must match/],
    ["values.gross.revenue", /value key "gross\.revenue" must match/],
    ['dims.chan"nel', /must match/],
    ["dims.kanal_ç", /must match/],
    ["dims.Channel", /must match/],
    ["values.SPEND", /must match/],
    ["values.impressions);drop table dataset_rows;--", /must match/]
  ])("rejects query field %s", (field, pattern) => {
    expect(() => validateDatasetQuery(q({ where: [{ field, op: "eq", value: "x" }] }), def)).toThrow(pattern);
    expectPrototypeClean();
  });

  it("rejects a bare hostile field outside the grammar", () => {
    expect(() => validateDatasetQuery(q({ where: [{ field: "__proto__", op: "eq", value: "x" }] }), def))
      .toThrow(/invalid field "__proto__"/);
  });

  describe("dataset create boundaries", () => {
    function createWithDims(dims: unknown) {
      const hub = new InMemoryHubStore(createDemoDataset());
      return hub.createDataset({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        name: "Hostile", slug: `hostile-${Math.random().toString(36).slice(2, 8)}`,
        rowSchema: corpusSchema, dims, now: T0
      });
    }

    // datasets.test.ts covers dims ["constructor"]; the rest of the matrix:
    it.each<[string, RegExp]>([
      ["__proto__", /not allowed \(prototype-pollution guard\)/],
      ["prototype", /not allowed/],
      ["utm.source", /dimension key "utm\.source" must match/],
      ['chan"nel', /must match/],
      ["kanal_ç", /must match/],
      ["Channel", /must match/]
    ])("rejects dim key %s at create", (key, pattern) => {
      expect(() => createWithDims([key])).toThrow(pattern);
      expectPrototypeClean();
    });

    it("rejects non-array and non-string dims payloads", () => {
      expect(() => createWithDims("channel")).toThrow(/dims must be an array of dimension key names/);
      expect(() => createWithDims([42])).toThrow(/dims must be an array of dimension key names/);
    });

    // Finding #6 (fixed): normalizeDims now asserts every key against DATASET_KEY_PATTERN instead of
    // `.filter(Boolean)`-dropping empty/whitespace-only keys — symmetric with row_schema property "".
    it("rejects an empty dimension key at dataset create", () => {
      expect(() => createWithDims(["", "channel"])).toThrow(/dimension key "" must match/);
    });

    it("rejects a whitespace-only dimension key at dataset create", () => {
      expect(() => createWithDims(["   ", "channel"])).toThrow(/dimension key "" must match/);
    });

    it("still accepts and dedupes valid dim keys", () => {
      const { record } = createWithDims(["channel", "channel", "region"]);
      expect(record.dims).toEqual(["channel", "region"]);
    });

    // datasets.test.ts covers __proto__/constructor/"Bad"/"1a" row_schema property keys.
    it.each<[string, unknown, RegExp]>([
      ["prototype property", { type: "object", properties: { prototype: { type: "number" } } }, /not allowed/],
      ["dotted property", { type: "object", properties: { "gross.revenue": { type: "number" } } }, /must match/],
      ["empty property", { type: "object", properties: { "": { type: "number" } } }, /must match/],
      ["unicode property", { type: "object", properties: { "ölçüm": { type: "number" } } }, /must match/],
      ["non-string required", { type: "object", properties: { a: { type: "number" } }, required: [42] }, /required must be an array of strings/]
    ])("rejects row_schema with %s", (_label, schema, pattern) => {
      expect(() => validateDatasetRowSchema(schema)).toThrow(pattern);
      expectPrototypeClean();
    });

    it("dedupes duplicate required entries", () => {
      const schema = validateDatasetRowSchema({
        type: "object",
        properties: { a: { type: "number" } },
        required: ["a", "a"]
      });
      expect(schema.required).toEqual(["a"]);
    });
  });
});

// ------------------------------------------------------------------------------------------------
// Type confusion — the DSL now type-checks every operand (findings #1/#2/#6/#9, fixed)
// ------------------------------------------------------------------------------------------------

describe("operand type-checking (findings #1/#2/#6/#9)", () => {
  const { def, rows } = corpusFixture();

  // Findings #1/#2/#6: every operand is type-checked against the field's declared type. No more
  // Number()/String() coercion — a mismatched operand throws a typed type_mismatch, and a malformed
  // observed_at bound throws invalid_datetime. This is what closes the RPC-cast parity hazard.
  it.each<[string, DatasetQueryRequest["where"], RegExp]>([
    // Finding #1 — numeric key, non-numeric operand.
    ["numeric range with string value", [{ field: "values.impressions", op: "gt", value: "10" }], /type_mismatch/],
    ["numeric gte with string value", [{ field: "values.impressions", op: "gte", value: "100" }], /type_mismatch/],
    ["numeric eq with string value", [{ field: "values.impressions", op: "eq", value: "20" }], /type_mismatch/],
    // Finding #1 — boolean key, non-boolean operand.
    ["boolean eq with string value", [{ field: "values.active", op: "eq", value: "true" }], /type_mismatch/],
    // Finding #1 — string key, non-string operand.
    ["string eq with number value", [{ field: "values.note", op: "eq", value: 7 }], /type_mismatch/],
    // Finding #1 — dims are string dimensions.
    ["dims eq with number value", [{ field: "dims.channel", op: "eq", value: 42 }], /type_mismatch/],
    // Finding #1 — mixed-type `in` (element disagrees with the key type).
    ["mixed-type numeric in", [{ field: "values.impressions", op: "in", value: [7, "20"] }], /type_mismatch/],
    ["mixed-type dims in", [{ field: "dims.channel", op: "in", value: ["x", 5] }], /type_mismatch/],
    // Finding #6 — range ops on boolean/string value keys have no ordering semantics.
    ["boolean range op", [{ field: "values.active", op: "gt", value: false }], /range op "gt" is not allowed on a boolean field.*type_mismatch/],
    ["string range op", [{ field: "values.note", op: "gt", value: "alpha" }], /range op "gt" is not allowed on a string field.*type_mismatch/],
    // Finding #2 — observed_at bounds must be strict zoned ISO-8601 instants.
    ["malformed ISO bound", [{ field: "observed_at", op: "gte", value: "2026-99-99" }], /invalid_datetime/],
    ["non-date string bound", [{ field: "observed_at", op: "eq", value: "not-a-date" }], /invalid_datetime/],
    ["epoch-number bound", [{ field: "observed_at", op: "gte", value: 1_770_000_000_000 }], /invalid_datetime/],
    ["impossible calendar date", [{ field: "observed_at", op: "gte", value: "2026-02-30T00:00:00Z" }], /invalid_datetime/],
    ["zone-less timestamp bound", [{ field: "observed_at", op: "gte", value: "2026-06-02T00:00:00" }], /invalid_datetime/],
    ["mixed-type observed_at in", [{ field: "observed_at", op: "in", value: ["2026-06-01T00:00:00.000Z", 123] }], /invalid_datetime/],
    // Finding #9 — an array operand under a scalar op.
    ["array under eq", [{ field: "values.ctr", op: "eq", value: ["anything"] as never }], /requires a scalar value/],
    ["array under neq", [{ field: "dims.channel", op: "neq", value: ["x"] as never }], /requires a scalar value/]
  ])("rejects %s", (_label, where, pattern) => {
    expect(() => evaluateDatasetQuery(def, rows, q({ where }))).toThrow(pattern);
  });

  // A float on an integer key is still a NUMERIC operand — it is accepted (not a type error) and
  // simply matches no row. Type-checking rejects the wrong TYPE, not a non-matching numeric value.
  it("accepts a float operand on an integer key (numeric, just no match)", () => {
    const res = evaluateDatasetQuery(def, rows, q({ where: [{ field: "values.impressions", op: "eq", value: 10.5 }] }));
    expect(res.mode).toBe("rows");
    expect(ids(res)).toEqual([]);
  });

  // Finding #3 (fixed): observed_at compares as PARSED INSTANTS for eq/neq/in AND the range ops, so
  // two encodings of the same instant agree across every op family (was: eq lexical, range instant).
  it("normalizes equivalent ISO instants identically for eq/neq/in and range ops on observed_at", () => {
    const altFormat = "2026-06-02T00:00:00Z"; // stored as "2026-06-02T00:00:00.000Z"
    expect(ids(evaluateDatasetQuery(def, rows, q({ where: [{ field: "observed_at", op: "eq", value: altFormat }] })))).toEqual(["r2"]);
    expect(ids(evaluateDatasetQuery(def, rows, q({ where: [{ field: "observed_at", op: "neq", value: altFormat }] })))).toEqual(["r1", "r4", "r5"]);
    expect(ids(evaluateDatasetQuery(def, rows, q({ where: [{ field: "observed_at", op: "in", value: [altFormat, "2026-06-04T00:00:00Z"] }] })))).toEqual(["r2", "r4"]);
    expect(ids(evaluateDatasetQuery(def, rows, q({
      where: [
        { field: "observed_at", op: "gte", value: altFormat },
        { field: "observed_at", op: "lte", value: altFormat }
      ]
    })))).toEqual(["r2"]);
  });

  it("treats a missing optional value as not-equal under neq", () => {
    // r4 has no ctr; null !== 0.1 → included. Pins missing-behaves-as-not-equal (corpus drift point).
    // The 0.1 operand is a valid numeric operand — the missing part is the ROW's value, not the operand.
    expect(ids(evaluateDatasetQuery(def, rows, q({
      where: [{ field: "values.ctr", op: "neq", value: 0.1 }]
    })))).toEqual(["r2", "r4", "r5"]);
  });
});

// ------------------------------------------------------------------------------------------------
// Malformed condition shapes (finding #7 — now typed validation errors, not raw TypeErrors)
// ------------------------------------------------------------------------------------------------

describe("malformed conditions", () => {
  const { def } = corpusFixture();

  it("rejects a missing op with the typed unknown-op error", () => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "dims.channel", value: "x" } as never] }), def)
    ).toThrow(/unknown op "undefined"/);
  });

  it("rejects in with a scalar value and range ops with array values", () => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "values.impressions", op: "in", value: 10 }] }), def)
    ).toThrow(/op "in" requires an array value for "values\.impressions"/);
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "values.impressions", op: "gte", value: [1, 2] }] }), def)
    ).toThrow(/op "gte" requires a scalar value for "values\.impressions"/);
  });

  // Finding #7 (fixed): a condition with a missing/non-string `field`, or a non-array `where`, now
  // throws a typed validation error instead of a raw TypeError from `field.startsWith` / `.map`.
  it("rejects missing/non-string condition fields and non-array where with typed validation errors", () => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ op: "eq", value: "x" } as never] }), def)
    ).toThrow(/condition field must be a string/);
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: 42, op: "eq", value: "x" } as never] }), def)
    ).toThrow(/condition field must be a string/);
    expect(() =>
      validateDatasetQuery(q({ where: { field: "dims.channel", op: "eq", value: "x" } as never }), def)
    ).toThrow(/where must be an array of conditions/);
    // A non-object condition entry (e.g. a bare string) is also a typed error, not a crash.
    expect(() =>
      validateDatasetQuery(q({ where: ["dims.channel" as never] }), def)
    ).toThrow(/each where condition must be an object/);
  });

  it("rejects a missing value on eq as a type_mismatch (undefined is not a scalar of the field type)", () => {
    // Was: evaluated as a null comparison (silent empty). Now: undefined operand fails the string check.
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "dims.channel", op: "eq" } as never] }), def)
    ).toThrow(/type_mismatch/);
  });

  it("rejects an object value on eq during validation (before the evaluator's scalar guard)", () => {
    expect(() =>
      validateDatasetQuery(q({ where: [{ field: "dims.channel", op: "eq", value: { nested: true } as never }] }), def)
    ).toThrow(/type_mismatch/);
  });
});

// ------------------------------------------------------------------------------------------------
// Default ordering (amendment #14) and truncated-flag boundaries
// ------------------------------------------------------------------------------------------------

describe("default ordering (amendment #14)", () => {
  it("breaks observed_at ties by ingest_id ASC then id ASC", () => {
    const { def } = corpusFixture();
    const T = "2026-06-03T00:00:00.000Z";
    const EARLIER = "2026-06-01T00:00:00.000Z";
    const base = { channel: "x", post_id: "p9", region: "us", campaign: "alpha" };
    const vals = { impressions: 1, clicks: 1, spend: 1 };
    const rows = [
      mkRow("z1", "ing_b", T, base, vals),
      mkRow("a9", "ing_a", T, base, vals),
      mkRow("a1", "ing_a", T, base, vals),
      mkRow("m1", "ing_z", EARLIER, base, vals) // earlier observed_at wins over any ingest/id
    ];
    const res = evaluateDatasetQuery(def, rows, q({}));
    expect(ids(res)).toEqual(["m1", "a1", "a9", "z1"]);
  });

  it("orders groups by groupBy keys ASC when no orderBy is given", () => {
    const { def, rows } = corpusFixture();
    const res = evaluateDatasetQuery(def, rows, q({
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "count" }]
    }));
    expect(res.groups!.map((g) => g.group["dims.channel"])).toEqual(["email", "x"]);
  });
});

describe("truncated-flag boundaries", () => {
  const { def, rows } = corpusFixture();

  it("reports truncated=false at the exact row boundary and true one below", () => {
    const exact = evaluateDatasetQuery(def, rows, q({ limit: 4 }));
    expect(exact.returned).toBe(4);
    expect(exact.truncated).toBe(false);
    const below = evaluateDatasetQuery(def, rows, q({ limit: 3 }));
    expect(below.returned).toBe(3);
    expect(below.truncated).toBe(true);
    expect(ids(below)).toEqual(["r1", "r2", "r4"]);
  });

  it("applies the same boundary to groups", () => {
    const grouped = (limit: number) =>
      evaluateDatasetQuery(def, rows, q({ groupBy: ["dims.channel"], aggregates: [{ fn: "count" }], limit }));
    const exact = grouped(2);
    expect(exact.returned).toBe(2);
    expect(exact.truncated).toBe(false);
    const below = grouped(1);
    expect(below.returned).toBe(1);
    expect(below.truncated).toBe(true);
    expect(below.groups![0]!.group["dims.channel"]).toBe("email"); // default group order ASC
  });

  it("never marks a single no-group aggregate row truncated", () => {
    const res = evaluateDatasetQuery(def, rows, q({ aggregates: [{ fn: "count" }], limit: 1 }));
    expect(res.returned).toBe(1);
    expect(res.truncated).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------
// Voided-ingest exclusion (plain select + equivalence property; aggregates covered in datasets.test.ts)
// ------------------------------------------------------------------------------------------------

describe("voided-ingest exclusion", () => {
  function seededStore() {
    const hub = new InMemoryHubStore(createDemoDataset());
    const record = hub.createDataset({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      name: "Growth corpus", slug: "growth-corpus", rowSchema: corpusSchema, dims: CORPUS_DIMS, now: T0
    }).record;
    const ingest = (rows: Array<{ observedAt: string; dims: Record<string, string>; values: Record<string, number | string | boolean> }>) =>
      hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth-corpus", rows, now: T0 });
    ingest([
      { observedAt: D1, dims: { channel: "x" }, values: { impressions: 10, clicks: 1, spend: 2.5, note: "launch" } },
      { observedAt: D2, dims: { channel: "x" }, values: { impressions: 20, clicks: 3, spend: 4, note: "boost" } }
    ]);
    const voidable = ingest([
      { observedAt: "2026-06-03T00:00:00.000Z", dims: { channel: "linkedin" }, values: { impressions: 5, clicks: 0, spend: 0, note: "voided" } }
    ]);
    ingest([
      { observedAt: D4, dims: { channel: "email" }, values: { impressions: 7, clicks: 1, spend: 1, note: "newsletter" } }
    ]);
    hub.voidDatasetIngest({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ingestId: voidable.ingest.id, now: T_NOW });
    return { hub, record };
  }

  it("excludes voided rows from plain selects, even under matching predicates", async () => {
    const { hub } = seededStore();
    const all = await hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: "growth-corpus" } });
    expect(all.returned).toBe(3);
    expect(all.rows!.map((row) => row.values.note)).toEqual(["launch", "boost", "newsletter"]);
    const targeted = await hub.queryDataset({
      workspaceId: WS, projectId: PROJECT,
      request: { dataset: "growth-corpus", where: [{ field: "dims.channel", op: "eq", value: "linkedin" }] }
    });
    expect(targeted.returned).toBe(0);
    expect(targeted.rows).toEqual([]);
  });

  it("makes voided-store results equal a direct evaluation over only the live rows (exclusion property)", async () => {
    const { hub, record } = seededStore();
    const snapshot = hub.snapshot();
    const voidedIds = new Set(
      (snapshot.datasetIngests ?? []).filter((i) => i.datasetId === record.id && i.voidedAt).map((i) => i.id)
    );
    const liveRows = (snapshot.datasetRows ?? []).filter(
      (row) => row.datasetId === record.id && !voidedIds.has(row.ingestId)
    );
    for (const request of [
      { dataset: "growth-corpus" },
      { dataset: "growth-corpus", aggregates: [{ fn: "sum" as const, field: "values.impressions", as: "s" }, { fn: "count" as const }] }
    ] satisfies DatasetQueryRequest[]) {
      const viaStore = await hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request });
      const direct = evaluateDatasetQuery(record, liveRows, request);
      expect(viaStore).toEqual(direct);
    }
  });

  it("keeps reads working on an archived dataset while ingest is refused", async () => {
    const { hub } = seededStore();
    hub.updateDataset({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth-corpus", status: "archived", now: T_NOW });
    const res = await hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: "growth-corpus" } });
    expect(res.mode).toBe("rows");
    expect(res.returned).toBe(3);
    expect(() =>
      hub.ingestDatasetRows({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth-corpus",
        rows: [{ observedAt: D5, values: { impressions: 1, clicks: 1, spend: 1 } }], now: T_NOW
      })
    ).toThrow(/is not active/);
  });
});

// ------------------------------------------------------------------------------------------------
// Ingest validation — corpus cases not covered by datasets.test.ts
// ------------------------------------------------------------------------------------------------

describe("ingest validation extensions", () => {
  function freshStore() {
    const hub = new InMemoryHubStore(createDemoDataset());
    hub.createDataset({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      name: "Growth corpus", slug: "growth-corpus", rowSchema: corpusSchema, dims: CORPUS_DIMS, now: T0
    });
    return hub;
  }
  function tryIngest(hub: InMemoryHubStore, rows: unknown): DatasetIngestRejectedError {
    let error: unknown;
    try {
      hub.ingestDatasetRows({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth-corpus",
        rows: rows as never, now: T_NOW
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DatasetIngestRejectedError);
    return error as DatasetIngestRejectedError;
  }
  const okValues = { impressions: 1, clicks: 1, spend: 1 };

  it.each<[string, unknown, RegExp]>([
    ["unknown dim key", [{ observedAt: D1, dims: { ghost: "x" }, values: okValues }], /unknown dimension "ghost"/],
    ["malformed observedAt", [{ observedAt: "not-a-date", values: okValues }], /observedAt "not-a-date" is not a valid timestamp/],
    ["null required value", [{ observedAt: D1, values: { ...okValues, impressions: null } }], /required value "impressions" is null/],
    ["Infinity for number", [{ observedAt: D1, values: { ...okValues, spend: Number.POSITIVE_INFINITY } }], /value "spend" must be a finite number/],
    ["NaN for number", [{ observedAt: D1, values: { ...okValues, spend: Number.NaN } }], /value "spend" must be a finite number/],
    ["string for boolean", [{ observedAt: D1, values: { ...okValues, active: "true" } }], /value "active" must be a boolean/],
    ["number for string", [{ observedAt: D1, values: { ...okValues, note: 7 } }], /value "note" must be a string/],
    ["array as values", [{ observedAt: D1, values: [1, 2] }], /values must be an object/]
  ])("rejects the batch atomically on %s", (_label, rows, pattern) => {
    const hub = freshStore();
    const before = hub.snapshot().datasetRows?.length ?? 0;
    const error = tryIngest(hub, rows);
    expect(error.rejected).toHaveLength(1);
    expect(error.rejected[0]!.index).toBe(0);
    expect(error.rejected[0]!.errors.join("; ")).toMatch(pattern);
    expect(hub.snapshot().datasetRows?.length ?? 0).toBe(before);
  });

  it("rejects a JSON-borne own __proto__ values key without polluting Object.prototype", () => {
    const hub = freshStore();
    const row = JSON.parse('{"observedAt":"2026-06-01T00:00:00.000Z","values":{"impressions":1,"clicks":1,"spend":1,"__proto__":{"polluted":true}}}');
    const error = tryIngest(hub, [row]);
    expect(error.rejected[0]!.errors.join("; ")).toMatch(/unknown value key "__proto__"/);
    expectPrototypeClean();
  });

  // Finding #8 (fixed): non-string dim values are rejected with a typed row error instead of being
  // String()-coerced (a numeric 7 previously landed as the string "7" and was queryable as such).
  it("rejects non-string dim values at ingest with a typed row error", () => {
    const hub = freshStore();
    const before = hub.snapshot().datasetRows?.length ?? 0;
    const error = tryIngest(hub, [{ observedAt: D1, dims: { channel: 7 as never }, values: okValues }]);
    expect(error.rejected).toHaveLength(1);
    expect(error.rejected[0]!.index).toBe(0);
    expect(error.rejected[0]!.errors.join("; ")).toMatch(/dimension "channel" must be a string/);
    // Atomic: nothing persisted.
    expect(hub.snapshot().datasetRows?.length ?? 0).toBe(before);
  });

  it.each<[string, unknown]>([
    ["boolean", true],
    ["object", { nested: 1 }]
  ])("rejects a %s dim value at ingest", (_label, value) => {
    const hub = freshStore();
    const error = tryIngest(hub, [{ observedAt: D1, dims: { channel: value as never }, values: okValues }]);
    expect(error.rejected[0]!.errors.join("; ")).toMatch(/dimension "channel" must be a string/);
  });

  it("drops null/undefined dim values instead of storing them", async () => {
    const hub = freshStore();
    hub.ingestDatasetRows({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "growth-corpus",
      rows: [{ observedAt: D1, dims: { channel: null as never, region: "us" }, values: okValues }], now: T_NOW
    });
    const res = await hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: "growth-corpus" } });
    expect(res.rows![0]!.dims).toEqual({ region: "us" });
  });
});

// ------------------------------------------------------------------------------------------------
// $cycleStart / $cycleEnd placeholders (amendment #10) — the DSL-layer boundary
// ------------------------------------------------------------------------------------------------

describe("cycle placeholders at the DSL boundary (amendment #10)", () => {
  // Amendment #10 scopes $cycleStart/$cycleEnd to operation KPI sources: the half-open-window shape
  // is validated at operation create/update (packages/core/src/operations.ts validateKpiSourceWindow)
  // and substitution happens at cycle close BEFORE the query reaches this DSL. The DSL itself has no
  // placeholder vocabulary. Under the strict-datetime rule (finding #2) an un-substituted placeholder
  // on observed_at is a HARD REJECT (invalid_datetime), not an inert string — so a leaked placeholder
  // can never silently widen (or narrow) a window; it fails loudly. computeKpiMeasurement wraps the
  // query in try/catch → insufficient-data, so a real leak is contained, never fabricated.
  const { def, rows } = corpusFixture();

  it("rejects an un-substituted placeholder on an observed_at range op (invalid_datetime)", () => {
    for (const token of ["$cycleStart", "$cycleEnd", "$cycleMiddle"]) {
      expect(() =>
        evaluateDatasetQuery(def, rows, q({ where: [{ field: "observed_at", op: "gte", value: token }] }))
      ).toThrow(/invalid_datetime/);
    }
  });

  it("treats an un-substituted placeholder as a plain literal on eq (matches nothing here)", () => {
    const res = evaluateDatasetQuery(def, rows, q({
      where: [{ field: "dims.channel", op: "eq", value: "$cycleStart" }]
    }));
    expect(ids(res)).toEqual([]);
  });

  it("evaluates a substituted half-open window exactly like plain timestamps", () => {
    // What operations.ts produces after substitution: >= start AND < end.
    const res = evaluateDatasetQuery(def, rows, q({
      where: [
        { field: "observed_at", op: "gte", value: "2026-06-02T00:00:00Z" },
        { field: "observed_at", op: "lt", value: "2026-06-05T00:00:00Z" }
      ]
    }));
    expect(ids(res)).toEqual(["r2", "r4"]);
  });
});

// ------------------------------------------------------------------------------------------------
// Evaluator properties
// ------------------------------------------------------------------------------------------------

describe("evaluator properties", () => {
  const { def, rows } = corpusFixture();

  it("is where-order commutative", () => {
    const a = { field: "dims.channel", op: "eq" as const, value: "x" };
    const b = { field: "values.impressions", op: "gt" as const, value: 0 };
    expect(evaluateDatasetQuery(def, rows, q({ where: [a, b] })))
      .toEqual(evaluateDatasetQuery(def, rows, q({ where: [b, a] })));
  });

  it.each<[string, string, string | number]>([
    ["dims.channel", "dims.channel", "x"],
    ["values.impressions", "values.impressions", 20],
    ["values.note", "values.note", "boost"],
    ["values.ctr (missing on r4)", "values.ctr", 0.1]
  ])("partitions rows disjointly between eq and neq on %s", (_label, field, value) => {
    const eqIds = ids(evaluateDatasetQuery(def, rows, q({ where: [{ field, op: "eq", value }] })));
    const neqIds = ids(evaluateDatasetQuery(def, rows, q({ where: [{ field, op: "neq", value }] })));
    expect([...eqIds, ...neqIds].sort()).toEqual(rows.map((row) => row.id).sort());
    expect(eqIds.filter((id) => neqIds.includes(id))).toEqual([]);
  });

  it("returns limit-n results as a prefix of limit-n+1 results (stable default order)", () => {
    for (let n = 1; n < rows.length; n += 1) {
      const smaller = ids(evaluateDatasetQuery(def, rows, q({ limit: n })));
      const larger = ids(evaluateDatasetQuery(def, rows, q({ limit: n + 1 })));
      expect(larger.slice(0, n)).toEqual(smaller);
    }
  });

  it("never mutates the request or the rows", () => {
    const request = deepFreeze(q({
      where: [{ field: "dims.channel", op: "eq", value: "x" }],
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.impressions", as: "s" }],
      orderBy: [{ field: "s", dir: "desc" }],
      limit: 10
    }));
    const frozenRows = deepFreeze(corpusFixture().rows);
    const res = evaluateDatasetQuery(def, frozenRows, request);
    expect(res.groups![0]!.values.s).toBe(30);
  });

  it("validates idempotently — re-validating yields the same normalized plan", () => {
    const request = q({
      where: [{ field: "values.impressions", op: "gte", value: 1 }],
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.impressions" }],
      orderBy: [{ field: "dims.channel" }]
    });
    expect(validateDatasetQuery(request, def)).toEqual(validateDatasetQuery(request, def));
  });
});
