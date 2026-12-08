import { beforeEach, describe, expect, it } from "vitest";
import { listResourceVersions, listCheckpoints, buildVersionLedger } from "../src/versioning.js";
import { createDemoDataset } from "../src/fixtures.js";

describe("Pagination limits", () => {
  let dataset: ReturnType<typeof createDemoDataset>;
  beforeEach(() => { dataset = createDemoDataset(); });

  it("retains all scoped records when omitted and bounds a positive limit", () => {
    expect(listResourceVersions(dataset, "ws_demo", "proj_serai").length).toBeGreaterThan(1);
    expect(listCheckpoints(dataset, "ws_demo", "proj_serai").length).toBeGreaterThan(1);
    expect(listResourceVersions(dataset, "ws_demo", "proj_serai", { limit: 1 })).toHaveLength(1);
    expect(listCheckpoints(dataset, "ws_demo", "proj_serai", 1)).toHaveLength(1);
  });

  it("limit 0 returns an empty array, not all versions", () => {
    const limit0 = listResourceVersions(dataset, "ws_demo", "proj_serai", { limit: 0 });
    expect(limit0).toEqual([]);
  });

  it("limit -1 returns an empty array, not all versions except the last", () => {
    const limitNeg = listResourceVersions(dataset, "ws_demo", "proj_serai", { limit: -1 });
    expect(limitNeg).toEqual([]);
  });

  it("checkpoints limit 0 returns an empty array", () => {
    const limit0 = listCheckpoints(dataset, "ws_demo", "proj_serai", 0);
    expect(limit0).toEqual([]);
  });

  it("checkpoints limit -1 returns an empty array", () => {
    const limitNeg = listCheckpoints(dataset, "ws_demo", "proj_serai", -1);
    expect(limitNeg).toEqual([]);
  });
  it.each([-1, Number.NaN, Infinity, -Infinity])("bounds every ledger field for invalid limit %s", (limit) => {
    const ledger = buildVersionLedger(dataset, "ws_demo", "proj_serai", limit);
    expect(ledger.latestVersions).toEqual([]);
    expect(ledger.checkpoints).toEqual([]);
    expect(ledger.policy.maxContextVersions).toBe(0);
  });

});
