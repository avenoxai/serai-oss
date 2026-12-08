import { describe, expect, it } from "vitest";
import { dashboardJson } from "../app/api/dashboards/_lib/envelope";

describe("dashboardJson response budget", () => {
  it("emits the serialized body once and records a self-consistent payload budget", async () => {
    const res = dashboardJson(
      { rows: [{ id: "a" }, { id: "b" }], total: 2 },
      { workspaceId: "ws_demo", projectId: "proj_serai" }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");

    const text = await res.text();
    const parsed = JSON.parse(text) as {
      data: { total: number };
      meta: {
        workspaceId: string;
        responseBudget?: { encodedBytes: number; decodedBytes: number; tokenEstimate: number; serializeMs: number };
      };
    };

    expect(parsed.data.total).toBe(2);
    expect(parsed.meta.workspaceId).toBe("ws_demo");

    const budget = parsed.meta.responseBudget;
    expect(budget).toBeDefined();
    expect(budget!.encodedBytes).toBeGreaterThan(0);
    expect(budget!.decodedBytes).toBeGreaterThan(0);
    // tokenEstimate is an internal derivation of decodedBytes.
    expect(budget!.tokenEstimate).toBe(Math.ceil(budget!.decodedBytes / 4));
    expect(Number.isFinite(budget!.serializeMs)).toBe(true);
    expect(budget!.serializeMs).toBeGreaterThanOrEqual(0);
    // The budget describes the data payload (pre-annotation), so it is strictly
    // smaller than the fully-annotated body the client receives — i.e. it was
    // computed once over the draft, not recomputed against the emitted string.
    expect(budget!.decodedBytes).toBeLessThan(text.length);
  });
});
