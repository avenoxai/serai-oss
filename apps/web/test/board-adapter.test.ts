import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type HubDataset } from "@serai/core";
import { buildLocalAttentionItems, buildLocalBoardSnapshot } from "../app/api/board/adapter";
import {
  FIRST_VISIT_DIGEST_WINDOW_MS,
  boardCursorKey,
  changesSinceCursor,
  type BoardChange
} from "../components/board/model";
import { navAreas, resolveActiveNav } from "../lib/nav";
import { isBoardEnabled } from "../app/api/board/availability";

function emptyOperationalDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.runs = [];
  dataset.workflowTasks = [];
  dataset.delegationRecords = [];
  dataset.delegationMessages = [];
  dataset.approvals = [];
  dataset.workflowSchedules = [];
  dataset.extensionInstalls = [];
  dataset.projectToolBindings = [];
  dataset.scratchpadNotes = [];
  dataset.skills = [];
  dataset.skillSyncStates = [];
  dataset.worklogEntries = [];
  dataset.healthScoreSnapshots = [];
  dataset.retrievalReceipts = [];
  dataset.retrievalUsage = [];
  dataset.receipts = [];
  return dataset;
}

function store(dataset: HubDataset) {
  return { snapshot: () => dataset };
}

function scope(dataset: HubDataset) {
  const workspaceId = dataset.workspaces[0]!.id;
  return {
    workspaceId,
    projectId: dataset.projects.find((project) => project.workspaceId === workspaceId)?.id
  };
}

afterEach(() => vi.useRealTimers());

describe("operator board local adapter", () => {
  it("keeps a quorum's late child visible when another group owns the terminal parent summary", () => {
    vi.useFakeTimers();
    const now = "2026-10-09T12:00:00.000Z";
    vi.setSystemTime(new Date(now));
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    const runtime = new InMemoryHubStore(dataset);
    const input = { ...activeScope, actorId: "agent_codex", surface: "codex" as const };
    const quorum = runtime.delegateBatch({
      ...input, joinPolicy: "quorum:1",
      items: [{ instructions: "Quorum winner" }, { instructions: "Late quorum child" }]
    });
    const required = runtime.delegateBatch({
      ...input, runId: quorum.parentRun.id, joinPolicy: "all",
      items: [{ instructions: "Other declared group" }]
    });
    runtime.completeWorkflowTask({ ...input, taskId: quorum.items[0]!.task.id, status: "succeeded" });
    runtime.completeWorkflowTask({ ...input, taskId: required.items[0]!.task.id, status: "succeeded" });
    const parent = structuredClone(runtime.snapshot().runs.find((run) => run.id === quorum.parentRun.id)!);
    expect(parent).toMatchObject({ status: "succeeded", safeSummary: { fanOutGroupId: required.fanOutGroupId } });
    expect(runtime.snapshot().runEvents).toContainEqual(expect.objectContaining({
      runId: parent.id, eventType: "FanoutJoined",
      safePayload: expect.objectContaining({ fanOutGroupId: quorum.fanOutGroupId, settled: true, settlementStatus: "succeeded" })
    }));

    const board = () => buildLocalBoardSnapshot(runtime, activeScope, { source: "demo", attention: [], now });
    expect(board().running).toEqual([expect.objectContaining({
      id: `fanout:${quorum.fanOutGroupId}`, kind: "fleet", status: "running", laneCount: 2
    })]);

    const events = structuredClone(runtime.snapshot().runEvents);
    runtime.completeWorkflowTask({ ...input, taskId: quorum.items[1]!.task.id, status: "failed", error: "Late child failed" });
    expect(board().running).toEqual([]);
    expect(runtime.snapshot().runs.find((run) => run.id === parent.id)).toEqual(parent);
    expect(runtime.snapshot().runEvents).toEqual(events);
  });

  it("emits the exact AttentionItem contract and ranks urgency before age", async () => {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    dataset.approvals.push({
      id: "approval_now",
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      actorId: dataset.actors[0]!.id,
      toolName: "github.merge_pull_request",
      reason: "Merge the verified release.",
      riskLevel: "external",
      status: "pending",
      inputHash: "hash_input",
      requestedAt: "2026-07-16T11:55:00.000Z"
    });
    dataset.scratchpadNotes.push({
      id: "scratchpad_today",
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      scope: "project",
      ownerId: "owner_test",
      createdBy: dataset.actors[0]!.id,
      surface: "codex",
      runtimeFamily: "coding-agent",
      kind: "bug",
      severity: "high",
      status: "open",
      title: "Hydration is intermittently slow",
      body: "A bounded read timed out.",
      sourceReceiptIds: [],
      createdAt: "2026-07-10T12:00:00.000Z",
      updatedAt: "2026-07-10T12:00:00.000Z"
    });

    const items = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(items.map((item) => item.id)).toEqual(["approval:approval_now", "scratchpad:scratchpad_today"]);
    expect(Object.keys(items[0]!).sort()).toEqual([
      "action",
      "ageMs",
      "consequence",
      "domain",
      "id",
      "projectId",
      "sourceRef",
      "title",
      "urgency",
      "why",
      "workspaceId"
    ]);
    expect(items[0]).toEqual(expect.objectContaining({
      domain: "approval",
      urgency: "now",
      action: { label: "Review approval", href: "/approvals" },
      sourceRef: { kind: "approval", id: "approval_now" }
    }));
    expect(Object.keys(items[0]!.action).sort()).toEqual(["href", "label"]);
  });

  it("excludes host-execution tickets from attention and the human-gate change feed without hiding real approvals", async () => {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    dataset.approvals.push(
      {
        id: "approval_real",
        workspaceId: activeScope.workspaceId,
        projectId: activeScope.projectId,
        actorId: dataset.actors[0]!.id,
        toolName: "github.merge_pull_request",
        reason: "A human must review this merge.",
        riskLevel: "external",
        status: "pending",
        requestedAt: "2026-07-16T11:55:00.000Z"
      },
      {
        id: "ticket_machine",
        workspaceId: activeScope.workspaceId,
        projectId: activeScope.projectId,
        actorId: dataset.actors[0]!.id,
        toolName: "host.execute",
        reason: "Machine transport handoff.",
        riskLevel: "external",
        status: "pending",
        requestedAt: "2026-07-16T11:54:00.000Z",
        metadata: { hostExecutionTicket: { hostId: "host_test" } }
      }
    );

    const attention = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-16T12:00:00.000Z"
    });
    const snapshot = buildLocalBoardSnapshot(store(dataset), activeScope, {
      source: "demo",
      attention,
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(attention.map((item) => item.sourceRef.id)).toEqual(["approval_real"]);
    expect(snapshot.changes.filter((change) => change.kind === "human-gate").map((change) => change.id))
      .toEqual(["human-gate:approval_real"]);
  });

  it("includes recurrent medium-severity scratchpad findings and excludes one-off low findings", async () => {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    const base = {
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      scope: "project" as const,
      ownerId: "owner_test",
      createdBy: dataset.actors[0]!.id,
      surface: "codex" as const,
      runtimeFamily: "coding-agent" as const,
      kind: "friction" as const,
      status: "open" as const,
      body: "A recurring finding.",
      sourceReceiptIds: [],
      createdAt: "2026-07-20T12:00:00.000Z",
      updatedAt: "2026-07-23T12:00:00.000Z"
    };
    dataset.scratchpadNotes.push(
      {
        ...base,
        id: "scratchpad_recurrent",
        title: "Repeated session timeout",
        severity: "medium",
        occurrenceCount: 3,
        reporterActorIds: ["agent-one", "agent-two"],
        reporterSurfaces: ["codex", "hermes"],
        firstSeenAt: "2026-07-19T12:00:00.000Z",
        lastSeenAt: "2026-07-23T12:00:00.000Z"
      },
      {
        ...base,
        id: "scratchpad_one_off",
        title: "One-off low friction",
        severity: "low",
        occurrenceCount: 1
      }
    );

    const items = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-24T12:00:00.000Z"
    });

    expect(items.map((item) => item.id)).toEqual(["scratchpad:scratchpad_recurrent"]);
    expect(items[0]).toMatchObject({
      domain: "scratchpad",
      urgency: "soon",
      why: "Repeated hub friction remains open · 3 occurrences across 2 surfaces.",
      action: { label: "Triage note", href: "/scratchpad?noteId=scratchpad_recurrent" }
    });
  });

  it("derives stuck reason, duration, dependency, impact, and one next action", () => {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    dataset.runs.push({
      id: "run_blocked",
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      scope: "project",
      actorId: dataset.actors[0]!.id,
      surface: "codex",
      status: "running",
      title: "Ship the situation board",
      safeSummary: {},
      lastSequence: 1,
      startedAt: "2026-07-16T08:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z"
    });
    dataset.workflowTasks.push({
      id: "task_blocked",
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      scope: "project",
      kind: "delegation",
      status: "blocked",
      title: "Render board zones",
      runId: "run_blocked",
      actorId: dataset.actors[0]!.id,
      assignedSurface: "codex",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-07-16T08:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z",
      error: "Waiting for a server adapter."
    });

    const snapshot = buildLocalBoardSnapshot(store(dataset), activeScope, {
      source: "demo",
      attention: [],
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(snapshot.stuck).toEqual([expect.objectContaining({
      id: "task_blocked",
      reason: "Waiting for a server adapter.",
      durationMs: 2 * 60 * 60 * 1000,
      blockingDependency: "codex",
      impactedObjective: "Ship the situation board",
      // The History view is what filters by runId; /activity alone renders Live and drops it.
      nextUnblockAction: { label: "Inspect the run", href: "/activity?view=history&runId=run_blocked" }
    })]);
  });

  it("filters digest changes against a per-actor cursor with a 24-hour first-visit fallback", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T12:00:00.000Z"));
    const changes: BoardChange[] = [
      { id: "old", kind: "decision", title: "Old", summary: "Old", occurredAt: "2026-07-14T12:00:00.000Z" },
      { id: "recent", kind: "completed", title: "Recent", summary: "Recent", occurredAt: "2026-07-16T08:00:00.000Z" },
      { id: "future", kind: "artifact", title: "Future", summary: "Future", occurredAt: "2026-07-16T13:00:00.000Z" }
    ];

    expect(FIRST_VISIT_DIGEST_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(changesSinceCursor(changes, null).map((change) => change.id)).toEqual(["recent"]);
    expect(changesSinceCursor(changes, "2026-07-16T09:00:00.000Z")).toEqual([]);
    expect(boardCursorKey({ workspaceId: "ws", projectId: "proj" }, "actor_a"))
      .not.toBe(boardCursorKey({ workspaceId: "ws", projectId: "proj" }, "actor_b"));
  });

  it("returns honest empty operational zones without fabricating cost or health", async () => {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    const attention = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-16T12:00:00.000Z"
    });
    const snapshot = buildLocalBoardSnapshot(store(dataset), activeScope, {
      source: "demo",
      attention,
      now: "2026-07-16T12:00:00.000Z"
    });

    expect(snapshot.attention).toEqual([]);
    expect(snapshot.running).toEqual([]);
    expect(snapshot.stuck).toEqual([]);
    expect(snapshot.changes).toEqual([]);
    expect(snapshot.costAndOutput.status).toBe("not-yet-measured");
  });
});

describe("operator board run deep links land on the History view", () => {
  /**
   * FW-F3: the board linked runs as `/activity?runId=...`, which renders the LIVE war-room view.
   * Only the History view reads `runId` — `resolveView` switches on `view=history` and `HistoryView`
   * is what pulls `runId` out of the query — so every one of those links dropped the operator on
   * Live with the run filter silently discarded.
   */
  const activityPage = readFileSync(new URL("../app/app/activity/page-client.tsx", import.meta.url), "utf8");
  const runHistoryTable = readFileSync(new URL("../app/app/activity/run-history.tsx", import.meta.url), "utf8");

  function everyHref(snapshot: {
    attention: Array<{ action?: { href?: string } }>;
    running: Array<{ href?: string }>;
    stuck: Array<{ nextUnblockAction?: { href?: string } }>;
    changes: Array<{ href?: string }>;
  }): string[] {
    return [
      ...snapshot.attention.map((item) => item.action?.href),
      ...snapshot.running.map((item) => item.href),
      ...snapshot.stuck.map((item) => item.nextUnblockAction?.href),
      ...snapshot.changes.map((item) => item.href)
    ].filter((href): href is string => typeof href === "string");
  }

  function populatedDataset(): { dataset: HubDataset; activeScope: ReturnType<typeof scope> } {
    const dataset = emptyOperationalDataset();
    const activeScope = scope(dataset);
    const base = {
      workspaceId: activeScope.workspaceId,
      projectId: activeScope.projectId,
      scope: "project" as const,
      actorId: dataset.actors[0]!.id
    };
    dataset.runs.push(
      {
        ...base,
        id: "run_live",
        surface: "codex",
        status: "running",
        title: "Live run",
        safeSummary: {},
        lastSequence: 1,
        startedAt: "2026-07-16T08:00:00.000Z",
        updatedAt: "2026-07-16T11:50:00.000Z"
      },
      {
        ...base,
        id: "run_settled",
        surface: "codex",
        status: "succeeded",
        title: "Settled run",
        safeSummary: {},
        lastSequence: 4,
        startedAt: "2026-07-16T07:00:00.000Z",
        updatedAt: "2026-07-16T09:00:00.000Z",
        finishedAt: "2026-07-16T09:00:00.000Z"
      }
    );
    dataset.workflowTasks.push(
      {
        ...base,
        id: "task_blocked_link",
        kind: "delegation",
        status: "blocked",
        title: "Blocked task",
        runId: "run_live",
        assignedSurface: "codex",
        safeInput: {},
        sourceReceiptIds: [],
        createdAt: "2026-07-16T08:00:00.000Z",
        updatedAt: "2026-07-16T10:00:00.000Z",
        error: "Waiting for a server adapter."
      },
      {
        ...base,
        id: "task_shipped_link",
        kind: "delegation",
        status: "succeeded",
        title: "Shipped task",
        runId: "run_settled",
        assignedSurface: "codex",
        safeInput: {},
        safeResult: { summary: "Wired the board zones." },
        sourceReceiptIds: [],
        createdAt: "2026-07-16T07:00:00.000Z",
        updatedAt: "2026-07-16T09:00:00.000Z",
        completedAt: "2026-07-16T09:00:00.000Z"
      }
    );
    return { dataset, activeScope };
  }

  it("pins the URL contract it links against: only view=history reads runId", () => {
    expect(activityPage).toMatch(/function resolveView\([\s\S]*?raw === "history" \? "history" : "live"/);
    // HistoryView, not LiveView, is the component that reads runId out of the query.
    const historyView = activityPage.match(/function HistoryView\(\)[\s\S]*?\n}\n/)?.[0] ?? "";
    expect(historyView).toContain('firstParam(searchParams, "runId")');
    // The History table's own per-run link is the shape the board must match.
    expect(runHistoryTable).toContain("/activity?view=history&runId=$");
  });

  it("carries view=history on every board href that filters by a run", async () => {
    const { dataset, activeScope } = populatedDataset();
    const attention = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-16T12:00:00.000Z"
    });
    const snapshot = buildLocalBoardSnapshot(store(dataset), activeScope, {
      source: "demo",
      attention,
      now: "2026-07-16T12:00:00.000Z"
    });

    const runHrefs = everyHref(snapshot).filter((href) => href.includes("runId="));
    // All four zones must actually be exercised, or this asserts over an empty list.
    expect(runHrefs.length).toBeGreaterThanOrEqual(4);
    for (const href of runHrefs) {
      expect(href, href).toMatch(/^\/activity\?view=history&runId=/);
    }
    expect(new Set(runHrefs)).toEqual(new Set([
      "/activity?view=history&runId=run_live",
      "/activity?view=history&runId=run_settled"
    ]));
  });

  it("still falls back to the non-run destination when a task has no run", async () => {
    const { dataset, activeScope } = populatedDataset();
    for (const task of dataset.workflowTasks) delete task.runId;

    const attention = await buildLocalAttentionItems(store(dataset), activeScope, {
      now: "2026-07-16T12:00:00.000Z"
    });
    const snapshot = buildLocalBoardSnapshot(store(dataset), activeScope, {
      source: "demo",
      attention,
      now: "2026-07-16T12:00:00.000Z"
    });

    const taskHrefs = [
      ...snapshot.attention.filter((item) => item.domain === "task").map((item) => item.action?.href),
      ...snapshot.stuck.map((item) => item.nextUnblockAction?.href)
    ];
    expect(taskHrefs.length).toBeGreaterThan(0);
    for (const href of taskHrefs) expect(href).not.toContain("runId=");
    expect(taskHrefs).toContain("/automations");
  });
});

describe("operator board navigation", () => {
  // FE-Q10: this used to assert the facet unconditionally, which pinned a permanently dead link —
  // middleware, the page and /api/board all 404 Board while VIEWER_FILTERED_PROJECTIONS_READY is
  // false. The invariant the nav actually owes is the biconditional: the facet is registered, and
  // resolves, exactly when the capability the API gates on is enabled.
  it("registers the Board Command Center facet exactly when the capability is enabled", () => {
    const commandCenter = navAreas.find((area) => area.id === "command-center")!;
    const board = commandCenter.children.find((item) => item.label === "Board");
    if (isBoardEnabled()) {
      expect(board).toEqual(expect.objectContaining({ label: "Board", href: "/board" }));
      expect(resolveActiveNav("/app/board")?.leaf?.label).toBe("Board");
    } else {
      expect(board).toBeUndefined();
      expect(resolveActiveNav("/app/board")?.leaf?.label).not.toBe("Board");
    }
  });
});

it("uses the shared approval urgency floor over older routine work", async () => {
  const dataset = emptyOperationalDataset();
  const activeScope = scope(dataset);
  dataset.approvals.push({ id: "approval_read", ...activeScope, actorId: dataset.actors[0]!.id,
    toolName: "fixture.read", reason: "Review", riskLevel: "read", status: "pending", inputHash: "fixture_hash",
    requestedAt: "2026-10-03T11:00:00.000Z" });
  dataset.scratchpadNotes.push({ id: "older_note", ...activeScope, scope: "project", ownerId: "fixture_owner",
    createdBy: dataset.actors[0]!.id, surface: "codex", runtimeFamily: "coding-agent", kind: "bug", severity: "high",
    status: "open", title: "Older work", body: "Reproduced fixture", sourceReceiptIds: [],
    createdAt: "2026-10-03T10:00:00.000Z", updatedAt: "2026-10-03T10:00:00.000Z" });
  const items = await buildLocalAttentionItems(store(dataset), activeScope, { now: "2026-10-03T12:00:00.000Z" });
  expect(items.map((item) => item.id)).toEqual(["approval:approval_read", "scratchpad:older_note"]);
});
