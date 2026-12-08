import { describe, expect, it } from "vitest";
import { attachServerTiming, formatServerTiming, timeAsync, withServerTiming } from "@/lib/performance/server-timing";

describe("server timing helpers", () => {
  it("formats duration and description values for Server-Timing headers", () => {
    expect(formatServerTiming([{ name: "db", durationMs: 12.345, description: "database probe" }]))
      .toBe('db;dur=12.35;desc="database probe"');
  });

  it("normalizes invalid metric names without dropping the measurement", () => {
    expect(formatServerTiming([{ name: "scope resolver", durationMs: 1 }])).toBe("scope_resolver;dur=1");
  });

  it("measures successful async work", async () => {
    const result = await timeAsync("dao", async () => "ok");
    expect(result.value).toBe("ok");
    expect(result.metric.name).toBe("dao");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("attaches timing headers without dropping an existing metric", () => {
    const response = new Response("ok", { headers: { "Server-Timing": "db;dur=1" } });
    attachServerTiming(response, [{ name: "route", durationMs: 2 }]);
    expect(response.headers.get("Server-Timing")).toBe("db;dur=1, route;dur=2");
  });

  it("wraps a response-producing route with elapsed timing", async () => {
    const response = await withServerTiming("documents_content", async () => Response.json({ ok: true }));
    expect(response.headers.get("Server-Timing")).toContain("documents_content;dur=");
  });
});
