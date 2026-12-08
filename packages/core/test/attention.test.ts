import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAttentionItems } from "../src/attention.js";
import { createEmptyDataset } from "../src/store.js";
import type { HubDataset } from "../src/types.js";

const WS = "ws_attention";
const PROJECT = "proj_attention";
const ACTOR = "actor_attention";
const NOW = "2026-07-16T12:00:00.000Z";

function ago(hours: number): string {
  return new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();
}

function fixture(): HubDataset {
  const dataset = createEmptyDataset();
  dataset.approvals.push({
    id: "approval_1", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
    toolName: "hub_deploy", reason: "Production deploy needs review.", riskLevel: "destructive",
    status: "pending", requestedAt: ago(1), inputHash: "hash"
  }, {
    id: "ticket_1", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
    toolName: "host.execute", reason: "Machine transport handoff.", riskLevel: "external",
    status: "pending", requestedAt: ago(2), inputHash: "ticket-hash",
    metadata: { hostExecutionTicket: { hostId: "host_test" } }
  });
  dataset.delegationMessages.push({
    id: "question_1", workspaceId: WS, projectId: PROJECT, scope: "project",
    taskId: "lane_question", runId: "run_question", kind: "question", status: "pending",
    body: "Choose the release channel.", options: ["stable", "beta"], proposedDefault: "stable",
    safeBody: {}, createdAt: ago(2), updatedAt: ago(2)
  });
  dataset.workflowTasks.push(
    {
      id: "task_blocked", workspaceId: WS, projectId: PROJECT, scope: "project", kind: "manual",
      status: "blocked", title: "Repair connector", actorId: ACTOR, safeInput: {}, sourceReceiptIds: [],
      createdAt: ago(5), updatedAt: ago(3), error: "Connection is unavailable."
    },
    {
      id: "lane_stale", workspaceId: WS, projectId: PROJECT, scope: "project", kind: "delegation",
      status: "running", title: "Stale fleet lane", actorId: ACTOR, safeInput: {}, sourceReceiptIds: [],
      createdAt: ago(30), updatedAt: ago(26)
    }
  );
  dataset.projectToolBindings.push({
    id: "binding_1", workspaceId: WS, projectId: PROJECT, scope: "project", installId: "install_1",
    catalogEntryId: "catalog_1", toolSlug: "github", toolId: "tool_1", allowedSurfaces: ["codex"],
    status: "needs_credentials", boundBy: ACTOR, boundAt: ago(4)
  });
  dataset.workflowSchedules.push({
    id: "schedule_1", workspaceId: WS, projectId: PROJECT, scope: "project", name: "Nightly janitor",
    actorId: ACTOR, surface: "codex", status: "active", targetKind: "janitor", intervalMinutes: 60,
    nextRunAt: ago(4), createdBy: ACTOR, createdAt: ago(48), updatedAt: ago(4)
  });
  dataset.scratchpadNotes.push({
    id: "note_1", workspaceId: WS, projectId: PROJECT, scope: "project", ownerId: "owner_1",
    createdBy: ACTOR, surface: "codex", runtimeFamily: "coding-agent", kind: "bug", severity: "high",
    status: "open", title: "Hub task lookup is inconsistent", body: "A checked-in task disappeared from a targeted read.",
    sourceReceiptIds: [], createdAt: ago(6), updatedAt: ago(6)
  });
  dataset.skills.push({
    id: "skill_1", workspaceId: WS, projectId: PROJECT, scope: "project", actorId: ACTOR,
    name: "fleet-recovery", description: "Recover a stalled fleet.", triggerReason: "Repeated recovery workflow.",
    status: "approved", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: ago(12), updatedAt: ago(10)
  });
  dataset.skillSyncStates.push({
    id: "sync_1", workspaceId: WS, projectId: PROJECT, scope: "project", surface: "codex",
    rootPath: "/tmp/skills", slug: "fleet-recovery", contentSha: "sha", lastSyncedAt: ago(9),
    status: "conflict", createdAt: ago(9), updatedAt: ago(8)
  });
  return dataset;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe("buildAttentionItems", () => {
  it("aggregates every required source and ranks by urgency then descending age", async () => {
    const dataset = fixture();
    const items = await buildAttentionItems({ snapshot: () => dataset }, {
      workspaceId: WS,
      projectId: PROJECT,
      fleetStaleHours: 24
    });

    expect(items.map((entry) => entry.id)).toEqual([
      "fleet:lane_stale",
      "sync:sync_1",
      "schedule:schedule_1",
      "task:task_blocked",
      "delegation-question:question_1",
      "approval:approval_1",
      "skill-candidate:skill_1",
      "scratchpad:note_1",
      "credential:binding_1"
    ]);
    expect(new Set(items.map((entry) => entry.domain))).toEqual(new Set([
      "approval", "delegation-question", "task", "fleet", "credential", "schedule", "scratchpad", "skill-candidate", "sync"
    ]));
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "approval:approval_1", why: "Production deploy needs review.", urgency: "now" }),
      expect.objectContaining({ id: "schedule:schedule_1", why: "The schedule is 5 cadence ticks overdue.", urgency: "now" })
    ]));
    expect(items.some((entry) => entry.sourceRef.id === "ticket_1")).toBe(false);
    expect(items.find((entry) => entry.id === "sync:sync_1")?.action.href).toBe("/app/skills?stateId=sync_1");
    for (const entry of items) {
      expect(entry.workspaceId).toBe(WS);
      expect(entry.projectId).toBe(PROJECT);
      expect(Number(Boolean(entry.action.command)) + Number(Boolean(entry.action.href))).toBe(1);
    }
  });

  it("excludes terminal, low-severity, non-conflict, and out-of-scope rows", async () => {
    const dataset = fixture();
    dataset.approvals[0]!.status = "approved";
    dataset.scratchpadNotes[0]!.severity = "medium";
    dataset.skillSyncStates[0]!.status = "synced";
    dataset.workflowTasks[0]!.status = "succeeded";
    dataset.workflowTasks[1]!.projectId = "proj_other";

    const items = await buildAttentionItems({ snapshot: () => dataset }, {
      workspaceId: WS,
      projectId: PROJECT,
      fleetStaleHours: 24
    });

    expect(items.map((entry) => entry.domain)).toEqual([
      "schedule", "delegation-question", "skill-candidate", "credential"
    ]);
  });

  it("surfaces recurrence below high severity while excluding duplicates and unchanged legacy lows", async () => {
    const dataset = fixture();
    dataset.scratchpadNotes[0]!.occurrenceCount = undefined;
    dataset.scratchpadNotes.push(
      {
        ...dataset.scratchpadNotes[0]!,
        id: "note_recurring",
        severity: "medium",
        occurrenceCount: 4,
        reporterSurfaces: ["codex", "hermes"],
        title: "Repeated hub friction"
      },
      {
        ...dataset.scratchpadNotes[0]!,
        id: "note_duplicate",
        occurrenceCount: 9,
        duplicateOfId: "note_1",
        title: "Linked duplicate"
      },
      {
        ...dataset.scratchpadNotes[0]!,
        id: "note_legacy_low",
        severity: "low",
        occurrenceCount: undefined,
        title: "Legacy low finding"
      }
    );

    const items = await buildAttentionItems({ snapshot: () => dataset }, {
      workspaceId: WS,
      projectId: PROJECT,
      fleetStaleHours: 24
    });
    const scratchpadItems = items.filter((entry) => entry.domain === "scratchpad");

    expect(scratchpadItems.map((entry) => entry.id)).toEqual([
      "scratchpad:note_1",
      "scratchpad:note_recurring"
    ]);
    expect(scratchpadItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "scratchpad:note_1", urgency: "today" }),
      expect.objectContaining({
        id: "scratchpad:note_recurring",
        urgency: "soon",
        why: "Reported 4 times across 2 surfaces.",
        consequence: expect.stringContaining("Repeated")
      })
    ]));
  });

  it("fails closed on a missing workspace or invalid injected clock", async () => {
    const dataset = createEmptyDataset();
    await expect(buildAttentionItems({ snapshot: () => dataset }, { workspaceId: "" }))
      .rejects.toThrow(/Attention scope\.workspaceId is required\./);
    await expect(buildAttentionItems({ snapshot: () => dataset }, { workspaceId: WS, now: "not-a-clock" }))
      .rejects.toThrow(/Attention scope\.now must be an ISO timestamp; got not-a-clock\./);
  });
});

// The board clock and each row's source time take the same strict reading the schedule selection uses.
describe("attention clock and source times are strict instants", () => {
  function approvalAt(requestedAt: string): HubDataset {
    const dataset = createEmptyDataset();
    dataset.approvals.push({
      id: "approval_strict", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      toolName: "hub_deploy", reason: "Needs review.", riskLevel: "destructive",
      status: "pending", requestedAt, inputHash: "hash"
    });
    return dataset;
  }
  async function ageOf(requestedAt: string, now?: string): Promise<number | undefined> {
    const dataset = approvalAt(requestedAt);
    const items = await buildAttentionItems({ snapshot: () => dataset }, { workspaceId: WS, projectId: PROJECT, ...(now ? { now } : {}) });
    expect(items.map((entry) => entry.id)).toEqual(["approval:approval_strict"]);
    return items[0]?.ageMs;
  }

  it.each([
    ["UTC", "2026-07-16T11:00:00.000Z", 3_600_000],
    ["a positive offset", "2026-07-16T14:00:00+03:00", 3_600_000],
    ["a compact negative offset", "2026-07-16T06:30:00-0500", 1_800_000],
    ["no seconds", "2026-07-16T11:59Z", 60_000],
    ["sub-millisecond digits, floored", "2026-07-16T11:59:59.999999Z", 1],
    ["a future instant, clamped", "2026-07-16T13:00:00.000Z", 0]
  ])("measures the age of a source time written with %s", async (_label, requestedAt, expected) => {
    expect(await ageOf(requestedAt)).toBe(expected);
  });

  it.each([
    ["February 30", "2026-02-30T00:00:00Z"],
    ["month 13", "2025-13-01T00:00:00Z"],
    ["hour 25", "2026-07-15T25:00:00Z"],
    ["no zone", "2026-07-16T01:00:00"],
    ["a date only", "2026-07-15"],
    ["a month name", "July 15, 2026 01:00:00 UTC"],
    ["a space separator", "2026-07-15 01:00:00+00"],
    ["garbage", "not-a-clock"],
    ["an empty string", ""]
  ])("gives age 0 to a source time that is not a strict instant: %s", async (_label, requestedAt) => {
    expect(await ageOf(requestedAt)).toBe(0);
  });

  it("gives the same age for a zone-less source time whatever the host timezone", async () => {
    const originalTz = process.env.TZ;
    try {
      const ages: Array<number | undefined> = [];
      for (const tz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
        process.env.TZ = tz;
        ages.push(await ageOf("2026-07-16T01:00:00"));
      }
      expect(ages).toEqual([0, 0, 0]);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it.each([
    ["February 30", "2026-02-30T00:00:00Z"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["hour 25", "2026-06-11T25:00:00Z"],
    ["February 30 without a zone", "2026-02-30T00:00:00"],
    ["a doubled zone", "2026-07-16T12:00:00ZZ"],
    ["an offset with a trailing zone", "2026-07-16T12:00:00+03:00Z"],
    ["a date only", "2026-07-16"],
    ["a month name", "July 16, 2026 12:00:00 UTC"],
    ["a space separator", "2026-07-16 12:00:00+00"],
    ["an empty-minute offset", "2026-07-16T12:00:00+03:"],
    ["an empty string", ""]
  ])("refuses an injected clock that is not a strict instant: %s", async (_label, now) => {
    const dataset = approvalAt(ago(1));
    await expect(buildAttentionItems({ snapshot: () => dataset }, { workspaceId: WS, projectId: PROJECT, now }))
      .rejects.toThrow(new RegExp(`^Attention scope\\.now must be an ISO timestamp; got ${now.replace(/[+.]/g, "\\$&")}\\.$`));
  });

  it("reads an injected clock without a zone as UTC whatever the host timezone", async () => {
    const originalTz = process.env.TZ;
    try {
      const ages: Array<number | undefined> = [];
      for (const tz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
        process.env.TZ = tz;
        ages.push(await ageOf("2026-07-16T11:00:00.000Z", "2026-07-16T12:00:00"));
      }
      expect(ages).toEqual([3_600_000, 3_600_000, 3_600_000]);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it("accepts an injected clock written with an offset and measures from that instant", async () => {
    expect(await ageOf("2026-07-16T11:00:00.000Z", "2026-07-16T15:00:00+03:00")).toBe(3_600_000);
  });
});

// Shared contract: categories lift a weak requested urgency; no item is suppressed.
describe("rankAttentionItems", () => {
  it("lifts failures/approvals above an older low-impact question and retains stable ties", async () => {
    const { rankAttentionItems } = await import("../src/attention.js");
    const items = [
      { id: "question", kind: "question", at: ago(12) },
      { id: "failure", kind: "lane-failed", at: ago(1), urgency: "soon" as const },
      { id: "approval", kind: "approval", at: ago(2) },
      { id: "b", kind: "completed", at: ago(1) },
      { id: "a", kind: "completed", at: ago(1) }
    ];
    expect(rankAttentionItems(items, NOW).map((item) => item.id)).toEqual(["approval", "failure", "question", "a", "b"]);
    expect(items[0]?.id).toBe("question");
    expect(rankAttentionItems([], NOW)).toEqual([]);
    expect(() => rankAttentionItems(items, "invalid")).toThrow(/now/);
  });
  it("uses deterministic ages for future/malformed observations and promotes blocking questions", async () => {
    const { rankAttentionItems } = await import("../src/attention.js");
    expect(rankAttentionItems([
      { id: "future", kind: "question", at: "2099-01-01T00:00:00Z" },
      { id: "bad", kind: "question", at: "invalid" },
      { id: "blocking", kind: "question", blocking: true, at: NOW }
    ], NOW).map((item) => item.id)).toEqual(["blocking", "bad", "future"]);
  });
});

describe("overdue schedule instants", () => {
  function scheduleAt(nextRunAt: string): HubDataset {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push({
      id: "schedule_offset", workspaceId: WS, projectId: PROJECT, scope: "project", name: "Legacy offset row",
      actorId: ACTOR, surface: "codex", status: "active", targetKind: "janitor", intervalMinutes: 60,
      nextRunAt, createdBy: ACTOR, createdAt: ago(48), updatedAt: ago(4)
    });
    return dataset;
  }
  const run = (dataset: HubDataset) =>
    buildAttentionItems({ snapshot: () => dataset }, { workspaceId: WS, projectId: PROJECT, now: NOW });

  it("lists a legacy offset row whose instant has passed even though its string sorts after now", async () => {
    // 14:00+03:00 is 11:00Z, an hour before NOW; as a string it sorts after "2026-07-16T12:00:00.000Z".
    const items = await run(scheduleAt("2026-07-16T14:00:00+03:00"));
    expect(items.map((entry) => entry.id)).toEqual(["schedule:schedule_offset"]);
    expect(items[0]?.why).toBe("The schedule is 2 cadence ticks overdue.");
  });

  it("does not list a legacy offset row whose instant is still ahead though its string sorts before now", async () => {
    // 11:00-03:00 is 14:00Z, two hours after NOW; as a string it sorts before it.
    expect(await run(scheduleAt("2026-07-16T11:00:00-03:00"))).toEqual([]);
  });

  it.each([
    ["an offset spelling of the clock itself", "2026-07-16T15:00:00+03:00"],
    ["a fraction-less Z spelling of the clock itself", "2026-07-16T12:00:00Z"]
  ])("lists a row due exactly now written as %s, with one tick", async (_label, nextRunAt) => {
    const items = await run(scheduleAt(nextRunAt));
    expect(items.map((entry) => entry.id)).toEqual(["schedule:schedule_offset"]);
    expect(items[0]?.why).not.toMatch(/cadence ticks overdue/);
  });

  it.each([
    // Not instants: the string compare the selection always had decides, and nothing throws.
    ["not-a-timestamp", false],
    ["2026-13-45T99:00:00Z", false],
    ["", true]
  ])("keeps the string order for the unparseable value %j and never throws", async (nextRunAt, listed) => {
    const first = await run(scheduleAt(nextRunAt));
    const second = await run(scheduleAt(nextRunAt));
    expect(first.map((entry) => entry.id)).toEqual(listed ? ["schedule:schedule_offset"] : []);
    expect(second).toEqual(first);
  });
});

// The overdue decision and the missed-tick count are one reading of nextRunAt. A row can no longer be
// selected by the string order and then counted by a looser, host-dependent date reading.
describe("overdue schedule selection and tick count share one reading of nextRunAt", () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  function scheduleAt(nextRunAt: string, interval: { minutes: number | undefined } = { minutes: 60 }): HubDataset {
    const intervalMinutes = interval.minutes;
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push({
      id: "schedule_reading", workspaceId: WS, projectId: PROJECT, scope: "project", name: "One reading",
      actorId: ACTOR, surface: "codex", status: "active", targetKind: "janitor",
      ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
      nextRunAt, createdBy: ACTOR, createdAt: ago(48), updatedAt: ago(4)
    });
    return dataset;
  }
  // No explicit clock: the board reads the (fake) system time.
  const run = (dataset: HubDataset) =>
    buildAttentionItems({ snapshot: () => dataset }, { workspaceId: WS, projectId: PROJECT });

  function why(ticks: number): string {
    return `The schedule is ${ticks} cadence tick${ticks === 1 ? "" : "s"} overdue.`;
  }

  it.each([
    // [label, stored nextRunAt, ticks; 0 = not listed]
    ["a strict offset row an hour past", "2026-07-16T14:00:00+03:00", 2],
    ["a strict offset row still ahead", "2026-07-16T11:00:00-03:00", 0],
    ["a strict Z row four hours past", "2026-07-16T08:00:00Z", 5],
    ["a zone-less row that sorts before the clock", "2026-07-16T08:00:00", 1],
    ["a zone-less row that sorts after the clock", "2026-07-16T13:00:00", 0],
    ["a date-only row that sorts before the clock", "2026-07-16", 1],
    ["a day-first month-name row that sorts before the clock", "1 Jan 2099", 1],
    ["a month-name row that sorts after the clock", "Dec 2099", 0],
    ["a past month-name row that sorts after the clock", "Dec 1999", 0],
    ["an impossible calendar date", "2026-13-45T99:00:00Z", 0],
    ["garbage that sorts after the clock", "not-a-timestamp", 0],
    ["garbage that sorts before the clock", "#not-a-timestamp", 1],
    ["an empty value", "", 1]
  ])("for %s: listed and counted from the same reading", async (_label, nextRunAt, ticks) => {
    const items = await run(scheduleAt(nextRunAt));
    if (ticks === 0) {
      expect(items).toEqual([]);
      return;
    }
    // A listed row never reports zero ticks, and never a count the selection did not agree with.
    expect(items.map((entry) => ({ id: entry.id, why: entry.why, urgency: entry.urgency }))).toEqual([
      { id: "schedule:schedule_reading", why: why(ticks), urgency: ticks >= 3 ? "now" : "today" }
    ]);
  });

  it.each(["UTC", "Asia/Tokyo", "America/Los_Angeles"])(
    "counts a zone-less row the same in the %s host timezone",
    async (tz) => {
      process.env.TZ = tz;
      const items = await run(scheduleAt("2026-07-16T08:00:00"));
      expect(items.map((entry) => entry.why)).toEqual([why(1)]);
      expect(await run(scheduleAt("2026-07-16T13:00:00"))).toEqual([]);
    }
  );

  it.each([
    ["one nanosecond before a full interval has passed", "2026-07-16T11:00:00.000000001Z", 1],
    ["exactly one interval past", "2026-07-16T11:00:00.000Z", 2],
    ["exactly two intervals past, written with an offset", "2026-07-16T13:00:00+03:00", 3],
    ["due exactly now", "2026-07-16T12:00:00Z", 1],
    ["one nanosecond ahead of the clock", "2026-07-16T12:00:00.000000001Z", 0]
  ])("counts whole intervals at the boundary: %s", async (_label, nextRunAt, ticks) => {
    const items = await run(scheduleAt(nextRunAt));
    expect(items.map((entry) => entry.why)).toEqual(ticks === 0 ? [] : [why(ticks)]);
  });

  it.each([
    ["no interval", undefined],
    ["a zero interval", 0],
    ["a negative interval", -30],
    ["a non-finite interval", Number.NaN],
    ["an interval too small to measure", 1e-9]
  ])("reports a single tick for an overdue row with %s", async (_label, intervalMinutes) => {
    const items = await run(scheduleAt("2026-07-16T02:00:00Z", { minutes: intervalMinutes }));
    expect(items.map((entry) => entry.why)).toEqual([why(1)]);
  });

  // intervalMinutes is only required to be a positive integer, and the largest doubles are integers. Such
  // an interval overflows once it is scaled; the board must still list the row rather than throw.
  it.each([
    ["the largest double", Number.MAX_VALUE],
    ["an interval whose milliseconds overflow", 1e305],
    ["a finite interval far longer than the overdue span", 1e300]
  ])("reports a single tick, and does not throw, for %s", async (_label, intervalMinutes) => {
    const items = await run(scheduleAt("2026-07-16T02:00:00Z", { minutes: intervalMinutes }));
    expect(items.map((entry) => entry.why)).toEqual([why(1)]);
  });

  it("counts a fractional interval by its real length", async () => {
    // 90 seconds: four hours is 160 intervals behind, plus the due tick itself.
    const items = await run(scheduleAt("2026-07-16T08:00:00Z", { minutes: 1.5 }));
    expect(items.map((entry) => entry.why)).toEqual([why(161)]);
  });

  it("falls back to the string order for the whole decision when the clock itself is not a strict instant", async () => {
    const dataset = scheduleAt("2026-07-16T02:00:00Z");
    const items = await buildAttentionItems(
      { snapshot: () => dataset },
      { workspaceId: WS, projectId: PROJECT, now: "2026-07-16T12:00:00" }
    );
    expect(items.map((entry) => entry.why)).toEqual([why(1)]);
  });
});
