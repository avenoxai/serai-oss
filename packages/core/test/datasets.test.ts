import { describe, expect, it, beforeEach } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  DatasetIngestRejectedError,
  evaluateDatasetQuery,
  validateDatasetQuery,
  validateDatasetRowSchema
} from "../src/datasets.js";
import { InMemoryHubStore } from "../src/store.js";
import type { DatasetRecord, DatasetRowRecord } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const T0 = "2026-06-01T00:00:00.000Z";

function store() {
  return new InMemoryHubStore(createDemoDataset());
}

const growthSchema = {
  type: "object",
  properties: { impressions: { type: "integer" }, spend: { type: "number" }, note: { type: "string" } },
  required: ["impressions"]
};

function seedGrowthDataset(hub: InMemoryHubStore) {
  return hub.createDataset({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    name: "Serai growth metrics",
    slug: "serai_growth_metrics",
    rowSchema: growthSchema,
    dims: ["channel"],
    now: T0
  }).record;
}

describe("validateDatasetRowSchema", () => {
  it("accepts a JSON-Schema-subset object and normalizes required[]", () => {
    const schema = validateDatasetRowSchema(growthSchema);
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["impressions", "note", "spend"]);
    expect(schema.required).toEqual(["impressions"]);
  });

  it("canonicalizes semantically equivalent required sets", () => {
    const properties = { b: { type: "number" as const }, a: { type: "string" as const } };

    expect(validateDatasetRowSchema({ type: "object", properties, required: ["b", "a", "b"] }).required)
      .toEqual(["a", "b"]);
    expect(validateDatasetRowSchema({ type: "object", properties, required: [] }))
      .not.toHaveProperty("required");
    expect(validateDatasetRowSchema({ type: "object", properties }))
      .not.toHaveProperty("required");
  });

  it.each([
    ["non-object", 42, /must be an object/],
    ["wrong top type", { type: "array", properties: {} }, /type must be "object"/],
    ["no properties", { type: "object" }, /properties must be an object/],
    ["empty properties", { type: "object", properties: {} }, /at least one property/],
    ["unsupported top-level keyword", { type: "object", properties: { a: { type: "number" } }, additionalProperties: false }, /keyword "additionalProperties" is not supported/],
    ["unsupported property keyword", { type: "object", properties: { a: { type: "number", minimum: 0 } } }, /property "a" keyword "minimum" is not supported/],
    ["bad property type", { type: "object", properties: { a: { type: "date" } } }, /number\|integer\|string\|boolean/],
    ["required references unknown", { type: "object", properties: { a: { type: "number" } }, required: ["b"] }, /unknown property/]
  ])("rejects %s", (_label, input, pattern) => {
    expect(() => validateDatasetRowSchema(input)).toThrow(pattern as RegExp);
  });

  it("rejects prototype-pollution and out-of-grammar property keys (amendment #4)", () => {
    // JSON.parse creates a real own "__proto__" key (an object literal would set the prototype).
    const polluted = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"number"}}}');
    expect(() => validateDatasetRowSchema(polluted)).toThrow(/not allowed/);
    expect(() => validateDatasetRowSchema({ type: "object", properties: { constructor: { type: "number" } } })).toThrow(/not allowed/);
    expect(() => validateDatasetRowSchema({ type: "object", properties: { Bad: { type: "number" } } })).toThrow(/must match/);
    expect(() => validateDatasetRowSchema({ type: "object", properties: { "1a": { type: "number" } } })).toThrow(/must match/);
  });
});

describe("createDataset", () => {
  it("creates an active dataset with a resource version + receipt", () => {
    const hub = store();
    const { record, receipt, version } = hub.createDataset({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Serai growth metrics",
      rowSchema: growthSchema,
      dims: ["channel"],
      now: T0
    });
    expect(record.slug).toBe("serai-growth-metrics");
    expect(record.status).toBe("active");
    expect(record.dims).toEqual(["channel"]);
    expect(receipt.toolName).toBe("hub_dataset_create");
    expect(version.resourceKind).toBe("dataset");
    expect(hub.snapshot().datasets).toHaveLength(1);
  });

  it("rejects a duplicate active slug in the same workspace", () => {
    const hub = store();
    seedGrowthDataset(hub);
    expect(() =>
      hub.createDataset({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "dup", slug: "serai_growth_metrics", rowSchema: growthSchema })
    ).toThrow(/slug already exists/);
  });

  it("rejects a dangerous dimension key", () => {
    const hub = store();
    expect(() =>
      hub.createDataset({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, name: "x", rowSchema: growthSchema, dims: ["constructor"] })
    ).toThrow(/not allowed/);
  });
});

describe("ingestDatasetRows", () => {
  it("validates every row and appends one ingest + N rows + one receipt", () => {
    const hub = store();
    seedGrowthDataset(hub);
    const result = hub.ingestDatasetRows({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      datasetRef: "serai_growth_metrics",
      rows: [
        { observedAt: T0, dims: { channel: "x" }, values: { impressions: 100, spend: 1.5 } },
        { observedAt: T0, dims: { channel: "x" }, values: { impressions: 50 } }
      ],
      now: T0
    });
    expect(result.replayed).toBe(false);
    expect(result.ingest.status).toBe("succeeded");
    expect(result.ingest.rowCount).toBe(2);
    expect(result.rows).toHaveLength(2);
    expect(hub.snapshot().datasetRows).toHaveLength(2);
    expect(hub.snapshot().receipts.some((r) => r.id === result.receipt.id)).toBe(true);
  });

  it("rejects the whole batch atomically, listing offending row indexes", () => {
    const hub = store();
    seedGrowthDataset(hub);
    let error: unknown;
    try {
      hub.ingestDatasetRows({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        datasetRef: "serai_growth_metrics",
        rows: [
          { values: { impressions: 100 } },
          { values: { impressions: 1.5 } }, // integer violated
          { values: { spend: 2 } } // missing required impressions + unknown? spend ok, impressions missing
        ]
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DatasetIngestRejectedError);
    expect((error as DatasetIngestRejectedError).rejected.map((r) => r.index)).toEqual([1, 2]);
    // Atomic: nothing persisted.
    expect(hub.snapshot().datasetRows).toHaveLength(0);
    expect(hub.snapshot().datasetIngests).toHaveLength(0);
  });

  it("rejects an empty batch and an unknown value key", () => {
    const hub = store();
    seedGrowthDataset(hub);
    expect(() => hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [] })).toThrow(/at least one row/);
    expect(() =>
      hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [{ values: { impressions: 1, ghost: 2 } as never }] })
    ).toThrow(DatasetIngestRejectedError);
  });

  it("refuses a row that is not an object with the batch's own rejection, not a TypeError", () => {
    const hub = store();
    seedGrowthDataset(hub);
    for (const row of [null, "x", 7, true]) {
      expect(() =>
        hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [row as never] })
      ).toThrow(DatasetIngestRejectedError);
    }
    expect(hub.snapshot().datasetRows).toHaveLength(0);
  });

  it("names each non-object row, arrays included, at its own index", () => {
    const hub = store();
    seedGrowthDataset(hub);
    const valid = { observedAt: "2026-06-01T00:00:00Z", dims: { channel: "x" }, values: { impressions: 5 } };
    let caught: unknown;
    try {
      hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [valid, null as never, [] as never] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DatasetIngestRejectedError);
    expect((caught as DatasetIngestRejectedError).rejected).toEqual([
      { index: 1, errors: ["row must be an object."] },
      { index: 2, errors: ["row must be an object."] }
    ]);
    expect(hub.snapshot().datasetRows).toHaveLength(0);
  });

  it.each([
    "2026-06-01T10:00:00",
    "2026-02-30T00:00:00Z",
    "2026-06-01",
    "2026-06-01 10:00:00Z",
    "",
    "2027-02-29T00:00:00Z",
    // Valid instants whose UTC form leaves the four-digit year range the stored strings sort by.
    "0000-01-01T00:00:00+00:01",
    "9999-12-31T23:59:00-01:00"
  ])(
    "refuses observedAt %s: not a zoned instant inside the four-digit UTC years",
    (observedAt) => {
      const hub = store();
      seedGrowthDataset(hub);
      expect(() =>
        hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [{ observedAt, values: { impressions: 1 } }] })
      ).toThrow(DatasetIngestRejectedError);
      expect(hub.snapshot().datasetRows).toHaveLength(0);
    }
  );

  it("stores an offset observedAt as its UTC instant, so the string order is the instant order", () => {
    const hub = store();
    seedGrowthDataset(hub);
    hub.ingestDatasetRows({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics",
      rows: [
        // 11:00Z, written with an offset whose wall-clock digits sort after the 10:30Z row below.
        { observedAt: "2026-06-01T14:00:00+03:00", values: { impressions: 1 } },
        { observedAt: "2026-06-01T10:30:00Z", values: { impressions: 2 } }
      ],
      now: T0
    });
    expect(hub.snapshot().datasetRows.map((row) => row.observedAt)).toEqual(["2026-06-01T11:00:00.000Z", "2026-06-01T10:30:00.000Z"]);
  });

  it.each([
    ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000Z"],
    ["2026-06-01T14:00:00+0300", "2026-06-01T11:00:00.000Z"],
    // Stored at the millisecond precision of the ingest `now`; finer digits are truncated, not rounded.
    ["2026-06-01T13:00:00.000500+03:00", "2026-06-01T10:00:00.000Z"],
    ["2026-06-01T10:00:00.123987654Z", "2026-06-01T10:00:00.123Z"],
    ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.000Z"],
    ["9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"]
  ])("accepts observedAt %s and stores it as %s", (observedAt, stored) => {
    const hub = store();
    seedGrowthDataset(hub);
    hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [{ observedAt, values: { impressions: 1 } }], now: T0 });
    expect(hub.snapshot().datasetRows.map((row) => row.observedAt)).toEqual([stored]);
  });

  it("replays an idempotency key without duplicating rows", () => {
    const hub = store();
    seedGrowthDataset(hub);
    const first = hub.ingestDatasetRows({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics",
      rows: [{ values: { impressions: 100 } }], idempotencyKey: "batch-1", now: T0
    });
    const replay = hub.ingestDatasetRows({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics",
      rows: [{ values: { impressions: 999 } }], idempotencyKey: "batch-1", now: T0
    });
    expect(replay.replayed).toBe(true);
    expect(replay.ingest.id).toBe(first.ingest.id);
    expect(hub.snapshot().datasetRows).toHaveLength(1);
    expect(hub.snapshot().datasetRows[0]!.values.impressions).toBe(100);
  });
});

describe("voidDatasetIngest", () => {
  it("voids a batch, excludes its rows from queries, and mints a receipt", () => {
    const hub = store();
    seedGrowthDataset(hub);
    const ingest = hub.ingestDatasetRows({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics",
      rows: [{ values: { impressions: 10 } }], now: T0
    });
    const { ingest: voided, receipt } = hub.voidDatasetIngest({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ingestId: ingest.ingest.id, reason: "bad load" });
    expect(voided.voidedAt).toBeTruthy();
    expect(receipt.toolName).toBe("hub_dataset_void_ingest");
    // A count over the dataset now sees zero rows.
    return hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: "serai_growth_metrics", aggregates: [{ fn: "count" }] } }).then((res) => {
      expect(res.groups?.[0]?.values.count).toBe(0);
    });
  });

  it("throws when voiding an already-voided ingest", () => {
    const hub = store();
    seedGrowthDataset(hub);
    const ingest = hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: "serai_growth_metrics", rows: [{ values: { impressions: 1 } }] });
    hub.voidDatasetIngest({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ingestId: ingest.ingest.id });
    expect(() => hub.voidDatasetIngest({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ingestId: ingest.ingest.id })).toThrow(/already voided/);
  });
});

// ------------------------------------------------------------------------------------------------
// Query DSL — pure evaluator (the semantics oracle)
// ------------------------------------------------------------------------------------------------

function fixtureDataset(): { def: DatasetRecord; rows: DatasetRowRecord[] } {
  const def: DatasetRecord = {
    id: "ds1", workspaceId: WS, projectId: PROJECT, scope: "project", ownerId: "user_avenox",
    name: "Growth", slug: "growth", description: "", status: "active",
    rowSchema: validateDatasetRowSchema(growthSchema), dims: ["channel"], createdAt: T0, updatedAt: T0
  };
  const mk = (id: string, ingestId: string, observedAt: string, channel: string, impressions: number, spend?: number): DatasetRowRecord => ({
    id, workspaceId: WS, projectId: PROJECT, scope: "project", datasetId: "ds1", ingestId, observedAt,
    dims: { channel }, values: { impressions, ...(spend !== undefined ? { spend } : {}) }, createdAt: observedAt
  });
  const rows = [
    mk("r1", "i1", "2026-06-01T00:00:00.000Z", "x", 100, 2),
    mk("r2", "i1", "2026-06-02T00:00:00.000Z", "x", 50, 1),
    mk("r3", "i2", "2026-06-03T00:00:00.000Z", "email", 20, 4),
    mk("r4", "i2", "2026-06-04T00:00:00.000Z", "email", 30)
  ];
  return { def, rows };
}

describe("dataset query DSL validator", () => {
  const { def } = fixtureDataset();

  it("rejects unknown / hostile fields and out-of-grammar keys", () => {
    expect(() => validateDatasetQuery({ dataset: "growth", where: [{ field: "nope", op: "eq", value: 1 }] }, def)).toThrow(/invalid field/);
    expect(() => validateDatasetQuery({ dataset: "growth", where: [{ field: "dims.ghost", op: "eq", value: 1 }] }, def)).toThrow(/unknown dims key/);
    expect(() => validateDatasetQuery({ dataset: "growth", where: [{ field: "values.__proto__", op: "eq", value: 1 }] }, def)).toThrow(/not allowed/);
  });

  it("rejects range ops on a dimension (amendment #14)", () => {
    expect(() => validateDatasetQuery({ dataset: "growth", where: [{ field: "dims.channel", op: "gte", value: "a" }] }, def)).toThrow(/not allowed on a dimension/);
  });

  it("rejects count with a field, and a numeric aggregate over a non-numeric key", () => {
    expect(() => validateDatasetQuery({ dataset: "growth", aggregates: [{ fn: "count", field: "values.impressions" }] }, def)).toThrow(/count.*does not take a field/);
    expect(() => validateDatasetQuery({ dataset: "growth", aggregates: [{ fn: "sum", field: "values.note" }] }, def)).toThrow(/number\/integer/);
  });

  it("enforces reject-never-clamp limits (amendment #9)", () => {
    for (const bad of [0, -1, 2.5, 2001, "10" as never]) {
      expect(() => validateDatasetQuery({ dataset: "growth", limit: bad }, def)).toThrow();
    }
    expect(validateDatasetQuery({ dataset: "growth" }, def).limit).toBe(200);
    expect(validateDatasetQuery({ dataset: "growth", limit: 2000 }, def).limit).toBe(2000);
  });
});

describe("dataset query evaluator (semantics oracle)", () => {
  const { def, rows } = fixtureDataset();

  it("plain-selects in observed_at, ingest_id, id order and reports truncated honestly", () => {
    const res = evaluateDatasetQuery(def, rows, { dataset: "growth", limit: 2 });
    expect(res.mode).toBe("rows");
    expect(res.rows!.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(res.truncated).toBe(true);
    expect(res.returned).toBe(2);
  });

  it("filters with eq/in/gte/lt and groups + sums per channel", () => {
    const res = evaluateDatasetQuery(def, rows, {
      dataset: "growth",
      where: [{ field: "observed_at", op: "gte", value: "2026-06-01T00:00:00.000Z" }, { field: "observed_at", op: "lt", value: "2026-06-05T00:00:00.000Z" }],
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.impressions", as: "imp" }, { fn: "count" }],
      orderBy: [{ field: "imp", dir: "desc" }]
    });
    expect(res.mode).toBe("aggregate");
    expect(res.groups!.map((g) => [g.group["dims.channel"], g.values.imp, g.values.count])).toEqual([
      ["x", 150, 2],
      ["email", 50, 2]
    ]);
  });

  it("computes avg/min/max and rounds to 6 places", () => {
    const res = evaluateDatasetQuery(def, rows, { dataset: "growth", where: [{ field: "dims.channel", op: "eq", value: "x" }], aggregates: [{ fn: "avg", field: "values.impressions", as: "a" }, { fn: "min", field: "values.impressions", as: "mn" }, { fn: "max", field: "values.impressions", as: "mx" }] });
    expect(res.groups![0]!.values).toMatchObject({ a: 75, mn: 50, mx: 100 });
  });

  it("returns one group with count=0 / null aggregates over an empty match (KPI insufficient-data source)", () => {
    const res = evaluateDatasetQuery(def, rows, { dataset: "growth", where: [{ field: "dims.channel", op: "eq", value: "nope" }], aggregates: [{ fn: "sum", field: "values.impressions", as: "s" }, { fn: "count" }] });
    expect(res.groups).toHaveLength(1);
    expect(res.groups![0]!.values).toMatchObject({ s: null, count: 0 });
  });

  it("excludes rows of a voided ingest via queryDataset", async () => {
    const hub = store();
    const def2 = seedGrowthDataset(hub);
    const a = hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: def2.slug, rows: [{ dims: { channel: "x" }, values: { impressions: 100 } }], now: T0 });
    hub.ingestDatasetRows({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, datasetRef: def2.slug, rows: [{ dims: { channel: "x" }, values: { impressions: 40 } }], now: T0 });
    hub.voidDatasetIngest({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ingestId: a.ingest.id });
    const res = await hub.queryDataset({ workspaceId: WS, projectId: PROJECT, request: { dataset: def2.slug, aggregates: [{ fn: "sum", field: "values.impressions", as: "s" }] } });
    expect(res.groups![0]!.values.s).toBe(40);
  });

  it("returns a data_integrity error result for a non-numeric value under a numeric aggregate (amendment #5)", () => {
    const corrupt: DatasetRowRecord[] = [{ ...rows[0]!, values: { impressions: "oops" as never } }];
    const res = evaluateDatasetQuery(def, corrupt, { dataset: "growth", aggregates: [{ fn: "sum", field: "values.impressions", as: "s" }] });
    expect(res.mode).toBe("error");
    expect(res.error?.code).toBe("data_integrity");
  });
});
