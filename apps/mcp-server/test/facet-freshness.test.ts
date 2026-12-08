import { afterEach, describe, expect, it, vi } from "vitest";
import { ALWAYS_FRESH_REFRESH_SECTIONS, FacetFreshnessTracker } from "@serai/core";
import {
  ALWAYS_FRESH_MCP_FACETS,
  DEFAULT_MCP_FACET_TTL_MS,
  mcpFacetTtlMs,
  mcpFreshnessPolicyFromEnv,
  observeMcpFreshnessDecision,
  snapshotMcpFreshnessTelemetry
} from "../src/facet-freshness.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP core freshness policy configuration", () => {
  it("uses the core always-fresh set and the established default TTL", () => {
    expect([...ALWAYS_FRESH_MCP_FACETS]).toEqual([...ALWAYS_FRESH_REFRESH_SECTIONS]);
    expect(mcpFreshnessPolicyFromEnv({})).toMatchObject({
      ttlMs: DEFAULT_MCP_FACET_TTL_MS,
      alwaysFresh: ALWAYS_FRESH_REFRESH_SECTIONS
    });
  });

  it("uninstalls freshness when the TTL is zero", () => {
    expect(mcpFreshnessPolicyFromEnv({ SERAI_MCP_FACET_TTL_MS: "0" })).toBeUndefined();
  });

  it("defaults invalid values and accepts non-negative finite values", () => {
    expect(mcpFacetTtlMs(undefined)).toBe(DEFAULT_MCP_FACET_TTL_MS);
    expect(mcpFacetTtlMs("not-a-number")).toBe(DEFAULT_MCP_FACET_TTL_MS);
    expect(mcpFacetTtlMs("-1")).toBe(DEFAULT_MCP_FACET_TTL_MS);
    expect(mcpFacetTtlMs("2500")).toBe(2_500);
    expect(mcpFacetTtlMs("0")).toBe(0);
  });

  it("emits compact counters only under the debug env", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const decision = {
      scopeKey: "ws|proj",
      requested: ["documents" as const],
      hydrated: ["kernel" as const],
      skippedFresh: ["documents" as const]
    };
    observeMcpFreshnessDecision(decision, {});
    expect(debug).not.toHaveBeenCalled();
    observeMcpFreshnessDecision(decision, {
      SERAI_MCP_FACET_DEBUG: "1",
      SERAI_MCP_FACET_TTL_MS: "2500"
    });
    expect(debug).toHaveBeenCalledWith("[serai:mcp-facet-freshness]", {
      ttlMs: 2_500,
      skipped: 1,
      refreshed: 1
    });
  });

  it("surfaces the current process-local tracker snapshot", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [] });
    tracker.stampHydrated("mcp-scope", ["documents"], []);
    expect(snapshotMcpFreshnessTelemetry()).toMatchObject({
      scopeKey: "mcp-scope",
      facets: { documents: { hydrated: 1 } }
    });
  });
});
