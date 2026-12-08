import { describe, expect, it, vi } from "vitest";

import type { AgentHarnessProfile, HookEventRecord, HubDataset, UUID } from "@serai/core";
import { createDemoDataset, hydrationSectionsForCliCommand } from "@serai/core";

import { handleHooksCommand } from "../src/handlers/hooks.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111" as UUID;
const OTHER_WORKSPACE = "22222222-2222-4222-8222-222222222222" as UUID;
const PROJECT = "33333333-3333-4333-8333-333333333333" as UUID;
const OTHER_PROJECT = "44444444-4444-4444-8444-444444444444" as UUID;
const ACTOR = "55555555-5555-4555-8555-555555555555" as UUID;

function hookEvent(id: string, createdAt: string, overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  return {
    id: id as UUID,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    eventName: "PreToolUse",
    decision: "allow",
    reason: "test fixture",
    createdAt,
    ...overrides
  } as HookEventRecord;
}

function harnessProfile(id: string): AgentHarnessProfile {
  return {
    id: id as UUID,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    surface: "claude-code",
    createdAt: "2026-06-11T00:00:00.000Z",
    updatedAt: "2026-06-11T00:00:00.000Z"
  } as AgentHarnessProfile;
}

/** A `Pick<HubStore, "snapshot">` over a fixed dataset — no clock, no network, no mocks. */
function storeOf(events: readonly HookEventRecord[], profiles: readonly AgentHarnessProfile[] = []) {
  const dataset = createDemoDataset();
  const snapshot: HubDataset = { ...dataset, hookEvents: [...events], harnessProfiles: [...profiles] };
  return { snapshot: () => snapshot };
}

function idsFrom(result: unknown): string[] {
  return ((result as { recentEvents: HookEventRecord[] }).recentEvents).map((item) => item.id);
}

describe("handleHooksCommand scope filtering", () => {
  it("returns every in-scope event when no --since bound is supplied", () => {
    const store = storeOf([
      hookEvent("event-a", "2026-06-11T10:00:00.000Z"),
      hookEvent("event-b", "2026-06-11T12:00:00.000Z")
    ]);

    const result = handleHooksCommand({ runtimeStore: store, workspaceId: WORKSPACE, projectId: PROJECT });

    expect(idsFrom(result)).toEqual(["event-a", "event-b"]);
    expect(result).not.toHaveProperty("window");
  });

  it("reports when an unbounded targeted read hits its recent-event window", async () => {
    const runtimeStore = {
      snapshot: () => { throw new Error("targeted read expected"); },
      readHooksTargeted: async () => ({ profiles: [], recentEvents: [hookEvent("event-a", "2026-06-11T10:00:00.000Z")], windowBounded: true })
    };
    const result = await handleHooksCommand({ runtimeStore, workspaceId: WORKSPACE });
    expect(result).toHaveProperty("window.windowBounded", true);
  });

  it("keeps workspace and project scoping intact underneath the window", () => {
    const store = storeOf([
      hookEvent("in-scope", "2026-06-11T12:00:00.000Z"),
      hookEvent("global-scope", "2026-06-11T12:00:00.000Z", { projectId: undefined, scope: "global" }),
      hookEvent("other-project", "2026-06-11T12:00:00.000Z", { projectId: OTHER_PROJECT }),
      hookEvent("other-workspace", "2026-06-11T12:00:00.000Z", { workspaceId: OTHER_WORKSPACE })
    ]);

    const result = handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T00:00:00.000Z"
    });

    expect(idsFrom(result)).toEqual(["in-scope", "global-scope"]);
  });

  it("leaves harness profiles outside the event window", () => {
    const store = storeOf([hookEvent("event-a", "2026-06-11T10:00:00.000Z")], [harnessProfile("profile-a")]);

    const result = handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-12T00:00:00.000Z"
    });

    expect(idsFrom(result)).toEqual([]);
    expect((result as { profiles: AgentHarnessProfile[] }).profiles.map((item) => item.id)).toEqual(["profile-a"]);
  });
});

describe("handleHooksCommand --since window", () => {
  it("delegates the bound to a source-targeted store without reading the hydrated snapshot", async () => {
    const targetedEvent = hookEvent("source-bounded", "2026-06-11T12:00:00.000Z");
    const readHooksTargeted = vi.fn(async () => ({ profiles: [], recentEvents: [targetedEvent] }));
    const runtimeStore = {
      snapshot: () => { throw new Error("the fixed hydration window must not be read"); },
      readHooksTargeted
    };

    const result = await handleHooksCommand({
      runtimeStore,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T10:00:00.000500Z"
    });

    expect(idsFrom(result)).toEqual(["source-bounded"]);
    expect(readHooksTargeted).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T10:00:00.000500Z"
    });
    expect(hydrationSectionsForCliCommand("hooks")).toEqual(["kernel"]);
  });

  it("post-filters source-targeted rows at exact nanosecond precision", async () => {
    const readHooksTargeted = vi.fn(async () => ({
      profiles: [],
      recentEvents: [
        hookEvent("rounded-older", "2026-06-11T19:14:45.000000000Z"),
        hookEvent("exact", "2026-06-11T19:14:45.000000002Z"),
        hookEvent("newer", "2026-06-11T19:14:45.000000003Z")
      ]
    }));
    const runtimeStore = {
      snapshot: () => { throw new Error("the fixed hydration window must not be read"); },
      readHooksTargeted
    };

    const result = await handleHooksCommand({
      runtimeStore,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T19:14:45.000000002Z"
    });

    expect(idsFrom(result)).toEqual(["exact", "newer"]);
    expect(readHooksTargeted).toHaveBeenCalledWith({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T19:14:45.000000002Z"
    });
  });

  it("applies the bound instead of accepting the flag as a no-op (A93)", () => {
    const store = storeOf([
      hookEvent("too-old", "2026-06-11T09:59:59.999Z"),
      hookEvent("on-the-bound", "2026-06-11T10:00:00.000Z"),
      hookEvent("newer", "2026-06-11T12:00:00.000Z")
    ]);

    const result = handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T10:00:00.000Z"
    });

    expect(idsFrom(result)).toEqual(["on-the-bound", "newer"]);
  });

  it("treats the bound as INCLUSIVE at exact equality", () => {
    const store = storeOf([hookEvent("exact", "2026-06-11T10:00:00.000Z")]);

    expect(idsFrom(handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      since: "2026-06-11T10:00:00.000Z"
    }))).toEqual(["exact"]);
  });

  it("does NOT admit a sub-millisecond-older event (the round-1 reject case)", () => {
    // The rejected attempt compared through Date.parse, which truncates to milliseconds: a
    // .000500Z bound and a .000400Z event both collapsed onto millisecond 0, so the older event
    // passed a window it is strictly outside of.
    const store = storeOf([
      hookEvent("older-sub-ms", "2026-06-11T19:14:45.000400Z"),
      hookEvent("on-the-bound", "2026-06-11T19:14:45.000500Z"),
      hookEvent("newer-sub-ms", "2026-06-11T19:14:45.000600Z")
    ]);

    const result = handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      since: "2026-06-11T19:14:45.000500Z"
    });

    expect(idsFrom(result)).toEqual(["on-the-bound", "newer-sub-ms"]);
    // Guard the premise: Date.parse really cannot separate these two instants.
    expect(Date.parse("2026-06-11T19:14:45.000400Z")).toBe(Date.parse("2026-06-11T19:14:45.000500Z"));
  });

  it.each([
    ["nanosecond", "2026-06-11T19:14:45.000000001Z", "2026-06-11T19:14:45.000000002Z"],
    ["microsecond", "2026-06-11T19:14:45.000001Z", "2026-06-11T19:14:45.000002Z"]
  ])("separates events one %s apart", (_label, older, newer) => {
    const store = storeOf([hookEvent("older", older), hookEvent("newer", newer)]);

    expect(idsFrom(handleHooksCommand({ runtimeStore: store, workspaceId: WORKSPACE, since: newer })))
      .toEqual(["newer"]);
  });

  it("compares a numeric-offset bound against Z-stamped events honestly", () => {
    const store = storeOf([
      hookEvent("before", "2026-06-11T18:59:59.999Z"),
      hookEvent("after", "2026-06-11T19:00:00.000Z")
    ]);

    // 22:00 at +03:00 is 19:00Z — no string rewrite, no drift.
    expect(idsFrom(handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      since: "2026-06-11T22:00:00+03:00"
    }))).toEqual(["after"]);

    expect(idsFrom(handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      since: "2026-06-11T14:00:00-05:00"
    }))).toEqual(["after"]);
  });

  // PostgREST renders timestamptz as 6 fractional digits with a numeric +00:00 offset, so real
  // hydrated rows do NOT look like the CLI's own canonical …Z cursors. The window must read those
  // rows at full precision and on the correct side of the bound.
  it.each([
    ["retained under an earlier bound", "2026-09-04T19:14:45.123455Z", ["pg-row"]],
    ["retained at exact equality", "2026-09-04T19:14:45.123456Z", ["pg-row"]],
    ["excluded under a later bound", "2026-09-04T19:14:45.123457Z", []],
    ["retained under an earlier offset-shaped bound", "2026-09-04T22:14:45.123455+03:00", ["pg-row"]],
    ["excluded under a later offset-shaped bound", "2026-09-04T22:14:45.123457+03:00", []]
  ])("handles a PostgREST-shaped createdAt: %s", (_label, since, expected) => {
    const store = storeOf([hookEvent("pg-row", "2026-09-04T19:14:45.123456+00:00")]);

    expect(idsFrom(handleHooksCommand({ runtimeStore: store, workspaceId: WORKSPACE, since }))).toEqual(expected);
  });

  it("excludes an event whose createdAt is not a strict instant rather than passing it blind", () => {
    const store = storeOf([
      hookEvent("unparseable", "not-a-timestamp"),
      hookEvent("normalized-junk", "2026-02-30T00:00:00Z"),
      hookEvent("good", "2026-06-11T12:00:00.000Z")
    ]);

    expect(idsFrom(handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      since: "2026-01-01T00:00:00.000Z"
    }))).toEqual(["good"]);
  });

  it("reports the window it applied so the bound is not silent", () => {
    const result = handleHooksCommand({
      runtimeStore: storeOf([]),
      workspaceId: WORKSPACE,
      since: "2026-06-11T22:00:00+03:00"
    });

    expect(result).toMatchObject({
      window: {
        since: "2026-06-11T22:00:00+03:00",
        sinceEpochNanos: (BigInt(Date.UTC(2026, 5, 11, 19, 0, 0)) * 1_000_000n).toString()
      }
    });
  });

  it("echoes the bound at the precision the filter used, not a millisecond floor", () => {
    // An epochMs echo would render …45.000500Z as …45.000 — a coarser window than the one applied.
    const result = handleHooksCommand({
      runtimeStore: storeOf([]),
      workspaceId: WORKSPACE,
      since: "2026-06-11T19:14:45.000500Z"
    });
    const { sinceEpochNanos } = (result as { window: { sinceEpochNanos: string } }).window;

    expect(sinceEpochNanos).toBe((BigInt(Date.UTC(2026, 5, 11, 19, 14, 45)) * 1_000_000n + 500_000n).toString());
    // Round-trips to the exact instant, and is strictly finer than the floored millisecond.
    expect(BigInt(sinceEpochNanos) % 1_000_000n).toBe(500_000n);
  });

  it("returns an empty event list when the bound is newer than everything in scope", () => {
    const store = storeOf([hookEvent("old", "2026-06-11T10:00:00.000Z")]);

    expect(idsFrom(handleHooksCommand({
      runtimeStore: store,
      workspaceId: WORKSPACE,
      since: "2027-01-01T00:00:00.000Z"
    }))).toEqual([]);
  });
});

describe("handleHooksCommand --since validation", () => {
  it.each([
    ["calendar-impossible February 30", "2026-02-30T00:00:00Z"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["hour 25", "2026-06-11T25:00:00Z"],
    ["minute 60", "2026-06-11T19:60:00Z"],
    ["no zone designator", "2026-06-11T19:14:45"],
    ["relative duration", "24h"],
    ["free text", "not-a-timestamp"],
    ["empty string", ""]
  ])("rejects %s (%s) before reading anything", (_label, since) => {
    let reads = 0;
    const dataset = createDemoDataset();
    const store = {
      snapshot: () => {
        reads += 1;
        return dataset;
      }
    };

    expect(() => handleHooksCommand({ runtimeStore: store, workspaceId: WORKSPACE, since }))
      .toThrow(new RegExp(`^--since must be a strict ISO-8601 UTC timestamp \\(got "${since.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\.$`));
    expect(reads).toBe(0);
  });

  it.each([
    "2026-06-11T19:14:45Z",
    "2026-06-11T19:14:45.123Z",
    "2026-06-11T19:14:45.123456789Z",
    "2024-02-29T00:00:00Z",
    "2026-06-11T22:14:45+03:00",
    "2026-06-11T14:14:45-05:00"
  ])("accepts real bound %s", (since) => {
    expect(() => handleHooksCommand({ runtimeStore: storeOf([]), workspaceId: WORKSPACE, since })).not.toThrow();
  });
});
