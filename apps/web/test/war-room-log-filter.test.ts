import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WarRoomExecutionLog } from "@serai/core";
import { countWarRoomExecutionLogs, filterWarRoomExecutionLogs } from "../lib/war-room/log-filter";

function log(input: Partial<WarRoomExecutionLog> & Pick<WarRoomExecutionLog, "id" | "lane" | "level" | "message">): WarRoomExecutionLog {
  return {
    eventId: `${input.id}:event`,
    sequence: 1,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "codex",
    eventType: "workflow_state_changed",
    sensitivity: "internal",
    safePayload: {},
    occurredAt: "2026-05-22T12:00:00.000Z",
    ...input
  };
}

describe("War Room log filtering", () => {
  const logs = [
    log({ id: "log_timeline", lane: "timeline", level: "info", message: "planning checkpoint" }),
    log({ id: "log_execution", lane: "execution", level: "info", message: "pnpm test finished", safePayload: { command: "pnpm test" } }),
    log({ id: "log_debug", lane: "debug", level: "debug", message: "patch reconciliation" }),
    log({ id: "log_warn_debug", lane: "timeline", level: "debug", message: "verbose retry state" })
  ];

  it("filters by timeline, execution, and debug tabs", () => {
    expect(filterWarRoomExecutionLogs(logs, { tab: "timeline" }).map((item) => item.id)).toEqual([
      "log_timeline",
      "log_warn_debug"
    ]);
    expect(filterWarRoomExecutionLogs(logs, { tab: "execution" }).map((item) => item.id)).toEqual(["log_execution"]);
    expect(filterWarRoomExecutionLogs(logs, { tab: "debug" }).map((item) => item.id)).toEqual([
      "log_debug",
      "log_warn_debug"
    ]);
  });

  it("searches message, metadata, and safe payload text inside the active tab", () => {
    expect(filterWarRoomExecutionLogs(logs, { tab: "all", query: "pnpm test" }).map((item) => item.id)).toEqual([
      "log_execution"
    ]);
    expect(filterWarRoomExecutionLogs(logs, { tab: "timeline", query: "retry" }).map((item) => item.id)).toEqual([
      "log_warn_debug"
    ]);
  });

  it("counts tabs without hiding debug-level timeline entries from the debug tab", () => {
    expect(countWarRoomExecutionLogs(logs)).toEqual({
      all: 4,
      timeline: 2,
      execution: 1,
      debug: 2
    });
  });
});

describe("War Room log filter — cached search + single-pass counts", () => {
  const logs = [
    log({ id: "a", lane: "timeline", level: "info", message: "alpha", safePayload: { token: "needle-xyz" } }),
    log({ id: "b", lane: "execution", level: "warn", message: "beta" }),
    log({ id: "c", lane: "debug", level: "debug", message: "gamma" })
  ];

  it("returns identical results when the same logs are filtered repeatedly (cache is stable)", () => {
    const first = filterWarRoomExecutionLogs(logs, { tab: "all", query: "needle-xyz" }).map((l) => l.id);
    const second = filterWarRoomExecutionLogs(logs, { tab: "all", query: "needle-xyz" }).map((l) => l.id);
    expect(first).toEqual(["a"]);
    expect(second).toEqual(first);
  });

  it("still matches deep safePayload content via the cached searchable string", () => {
    expect(filterWarRoomExecutionLogs(logs, { tab: "all", query: "needle" }).map((l) => l.id)).toEqual(["a"]);
  });

  it("counts an empty log set as all zeros", () => {
    expect(countWarRoomExecutionLogs([])).toEqual({ all: 0, timeline: 0, execution: 0, debug: 0 });
  });

  it("single-pass counts equal the per-lane filter tallies (cross-check)", () => {
    const counts = countWarRoomExecutionLogs(logs);
    expect(counts.all).toBe(logs.length);
    expect(counts.timeline).toBe(logs.filter((l) => l.lane === "timeline").length);
    expect(counts.execution).toBe(logs.filter((l) => l.lane === "execution").length);
    expect(counts.debug).toBe(logs.filter((l) => l.lane === "debug" || l.level === "debug").length);
  });
});

describe("War Room live — perf wiring", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../app/app/activity/war-room-live.tsx", import.meta.url)),
    "utf8"
  );

  it("filters off a deferred copy of the query, not the live keystroke value", () => {
    expect(source).toContain("const deferredLogQuery = useDeferredValue(logQuery)");
    expect(source).toContain("query: deferredLogQuery");
  });

  it("anchors the degraded-polling fast window to the disconnect, not to mount", () => {
    expect(source).toContain("const disconnectedAt = Date.now()");
    expect(source).toContain("Date.now() - disconnectedAt");
    expect(source).not.toContain("mountedAt");
  });
});
