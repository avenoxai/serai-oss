import { describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createReceipt,
  createWorklogEntry,
  InMemoryHubStore
} from "@serai/core";
import type { ContextBundle, HookEvaluation, HubDataset, WorkflowTask } from "@serai/core";
import { buildHarnessContextInjection, buildHarnessContextInjectionResult } from "../src/harness-hook.js";
import { WORKLOG_CLOSEOUT_NUDGE } from "../src/harness-hook-core.js";
import * as hookCore from "../src/harness-hook-core.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const SESSION_ID = "sess_worklog_closeout";
const NOW = "2026-07-06T12:00:00.000Z";

type MemoryFixture = { subject: string; content: string };

function admittedMemoryItems(memories: readonly MemoryFixture[]) {
  return memories.map((memory, index) => ({
    id: `retr_worklog_${index}`,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    sourceKind: "memories",
    sourceId: `memory_worklog_${index}`,
    citationId: `cite_memory_worklog_${index}`,
    title: memory.subject,
    content: memory.content,
    score: 1,
    tokenCount: 10,
    scopePath: `memories/memory_worklog_${index}`,
    semanticPath: "project.fact",
    redactedForEmbedding: false
  }));
}

function richContext(overrides: Record<string, unknown> = {}): ContextBundle {
  const memories = (overrides.memories as MemoryFixture[] | undefined) ?? [];
  return {
    workspace: { id: WORKSPACE_ID, name: "Northwind" },
    project: { id: PROJECT_ID, name: "Serai Agent Hub" },
    memoryProvider: { provider: "mem0" },
    contextSnapshotId: "snap_worklog",
    contractHash: "abcdef0123456789aaaa",
    memories,
    items: admittedMemoryItems(memories),
    skills: [],
    skillUsage: [],
    goal: { active: false, resourceLinks: [], anchorsPreview: [], sourceWeightSummary: {} },
    intent: { active: false, tokensPreview: [], redacted: false },
    soul: { profile: undefined, recentEvents: [], injection: { enabled: false }, policy: { optional: true } },
    ...overrides
  } as unknown as ContextBundle;
}

/**
 * The first (largest) optional-section cap at which `sectionId` is evicted, with the render at that
 * cap. Sweeping down from the fixture's own un-squeezed spend keeps these ordering tests honest
 * about WHAT they pin — relative priority — instead of coupling them to how many tokens the shared
 * required copy happens to occupy on any given day.
 */
function firstCapThatDrops(context: ContextBundle, sectionId: string) {
  const unsqueezed = buildHarnessContextInjectionResult(context, { injectionTokenCap: 8_000 });
  for (let cap = unsqueezed.optionalTokens; cap >= 10; cap -= 2) {
    const probe = buildHarnessContextInjectionResult(context, { injectionTokenCap: cap });
    if (probe.droppedSections.includes(sectionId as never)) return probe;
  }
  throw new Error(`no optional-section cap evicts ${sectionId} for this fixture`);
}

function closeoutEvaluation(
  eventName: "Stop" | "PreCompact" = "Stop",
  metadata: Record<string, unknown> = {},
  id = `hook_${eventName.toLowerCase()}`
): HookEvaluation {
  return {
    decision: "record",
    reason: `${eventName} recorded`,
    event: {
      id,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      scope: "project",
      actorId: ACTOR_ID,
      surface: "codex",
      sessionId: SESSION_ID,
      eventName,
      decision: "record",
      reason: `${eventName} recorded`,
      createdAt: NOW,
      metadata
    }
  } as HookEvaluation;
}

function appendWriteReceipts(dataset: HubDataset, count: number): void {
  for (let index = 0; index < count; index += 1) {
    dataset.receipts.push(createReceipt({
      id: `receipt_worklog_write_${index}`,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      toolName: `write.tool.${index}`,
      riskLevel: "write",
      status: "executed",
      outputHash: `hash_${index}`,
      completedAt: NOW,
      input: { index }
    }));
  }
}

function appendSessionWorklogEntry(dataset: HubDataset): void {
  const { record } = createWorklogEntry({
    dataset,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionId: SESSION_ID,
    kind: "milestone",
    title: "Logged the closeout",
    summary: "The session already left a direction breadcrumb.",
    recordedAt: NOW,
    now: NOW
  });
  dataset.worklogEntries.push(record);
}

function appendCompletedTask(dataset: HubDataset): void {
  dataset.workflowTasks.push({
    id: "task_worklog_done",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    kind: "delegation",
    status: "succeeded",
    title: "Worklog surfacing lane",
    actorId: "agent_orchestrator",
    assignedActorId: ACTOR_ID,
    assignedSurface: "codex",
    safeInput: {},
    safeResult: { summary: "done" },
    sourceReceiptIds: [],
    createdAt: "2026-07-06T11:00:00.000Z",
    updatedAt: NOW,
    completedAt: NOW
  } as WorkflowTask);
}

describe("buildHarnessContextInjection worklog digest", () => {
  it("renders recent direction lines with the required header", () => {
    const text = buildHarnessContextInjection(richContext({
      worklogDigest: [
        "[decision] 15m ago · Keep verifier lanes anchored (codex)",
        "[milestone] 2h ago · Shipped worklog primitive (claude-code)"
      ]
    }));

    expect(text).toContain("Worklog (recent direction):");
    expect(text).toContain("[decision] 15m ago · Keep verifier lanes anchored (codex)");
    expect(text).toContain("[milestone] 2h ago · Shipped worklog primitive (claude-code)");
  });

  it("omits the section when the digest is empty or absent on a pre-worklog bundle", () => {
    expect(buildHarnessContextInjection(richContext({ worklogDigest: [] }))).not.toContain("Worklog (recent direction):");
    expect(buildHarnessContextInjection(richContext())).not.toContain("Worklog (recent direction):");
  });

  it("drops coach before worklog under the greedy SessionStart token cap", () => {
    const context = richContext({
      project: { id: PROJECT_ID, name: "Serai Agent Hub", about: "x".repeat(500) },
      memories: [
        { subject: "Memory 1", content: "a".repeat(120) },
        { subject: "Memory 2", content: "b".repeat(120) },
        { subject: "Memory 3", content: "c".repeat(120) }
      ],
      worklogDigest: [
        "[decision] 15m ago · Keep verifier lanes anchored across every worklog surfacing path (codex)",
        "[milestone] 1h ago · Shipped bundle and frame digest source with project global merge (codex)",
        "[direction] 2h ago · Prefer closeout nudge over mandatory worklog enforcement for v1 (codex)",
        "[decision] 3h ago · Keep filesystem and structured delivery paths sourced from one bundle field (codex)",
        "[milestone] 4h ago · Added pre-worklog fixture guards so missing digest fields stay safe (codex)"
      ],
      coachSuggestions: [{
        signalClass: "capability-unused",
        title: "Documents",
        reason: "d".repeat(500),
        howTo: { durablePath: "hub_load_tools(\"documents\")", cli: "hub document-create" }
      }]
    });
    // The cap is FOUND, not assumed. This fixture used to overflow the default 600 only because
    // required transport copy was charged against it too; since W0.2 that copy rides outside the
    // cap, so the pressure has to be created explicitly. Sweeping down to the first cap that
    // evicts the coach card pins the ordering invariant — coach goes before worklog — without
    // pinning any number that shared copy can move.
    expect(buildHarnessContextInjectionResult(context, { injectionTokenCap: 8_000 }).text)
      .toContain("Coach: Documents -");
    const squeezed = firstCapThatDrops(context, "coach-spotlight");

    expect(squeezed.text).toContain("Worklog (recent direction):");
    expect(squeezed.text).not.toContain("Coach: Documents -");
    expect(squeezed.text).not.toContain("hub document-create");
  });

  it("keeps the digest above memories under a tight cap; operational context above both", () => {
    const context = richContext({
      pendingWork: {
        tasks: [{ id: "task_keep", title: "Keep running lane", kind: "delegation", ageBucket: "under an hour" }],
        tasksTruncated: false,
        taskCount: 1,
        cycles: [],
        cyclesTruncated: false
      },
      project: { id: PROJECT_ID, name: "Serai Agent Hub", about: "x".repeat(500) },
      memories: [
        { subject: "Memory 1", content: "a".repeat(120) },
        { subject: "Memory 2", content: "b".repeat(120) },
        { subject: "Memory 3", content: "c".repeat(120) }
      ],
      worklogDigest: Array.from({ length: 5 }, (_, index) =>
        `[decision] ${index + 1}h ago · ${"Long worklog direction line ".repeat(5)}${index} (codex)`
      ),
      coachSuggestions: [{
        signalClass: "capability-unused",
        title: "Documents",
        reason: "d".repeat(500),
        howTo: { durablePath: "hub_load_tools(\"documents\")", cli: "hub document-create" }
      }]
    });
    expect(buildHarnessContextInjectionResult(context, { injectionTokenCap: 8_000 }).text)
      .toContain("Coach: Documents -");
    const squeezed = firstCapThatDrops(context, "memories");

    expect(squeezed.text).toContain("Pending work assigned to you");
    expect(squeezed.text).toContain("Worklog (recent direction):");
    expect(squeezed.text).not.toContain("Relevant memories:");
    expect(squeezed.text).not.toContain("Coach: Documents -");
    expect(squeezed.text).not.toContain("hub document-create");
  });

  it("self-drops an overflowing digest without displacing operational context", () => {
    const text = buildHarnessContextInjection(richContext({
      pendingWork: {
        tasks: [{ id: "task_keep", title: "Keep running lane", kind: "delegation", ageBucket: "under an hour" }],
        tasksTruncated: false,
        taskCount: 1,
        cycles: [],
        cyclesTruncated: false
      },
      project: { id: PROJECT_ID, name: "Serai Agent Hub", about: "x".repeat(500) },
      worklogDigest: [`[decision] 1h ago · ${"Enormous single line ".repeat(400)} (codex)`]
    }));

    expect(text).toContain("Pending work assigned to you");
    expect(text).toContain("Project about:");
    expect(text).not.toContain("Worklog (recent direction):");
  });
});

describe("worklog close-contract nudge", () => {
  it.each(["Stop", "PreCompact"] as const)("fires on %s after five same-session write receipts", (eventName) => {
    const dataset = createDemoDataset();
    appendWriteReceipts(dataset, 5);
    const store = new InMemoryHubStore(dataset);
    const evaluation = closeoutEvaluation(eventName);

    hookCore.persistEvaluation(store, evaluation);

    expect((evaluation as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder?.message)
      .toBe(WORKLOG_CLOSEOUT_NUDGE);
    expect(evaluation.event.metadata?.worklogCloseoutReminder).toBe(WORKLOG_CLOSEOUT_NUDGE);
  });

  it("fires when a task-scoped Stop sees the workflow task completed", () => {
    const dataset = createDemoDataset();
    appendCompletedTask(dataset);
    const store = new InMemoryHubStore(dataset);
    const evaluation = closeoutEvaluation("Stop", { taskId: "task_worklog_done" });

    hookCore.persistEvaluation(store, evaluation);

    expect((evaluation as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder?.message)
      .toBe(WORKLOG_CLOSEOUT_NUDGE);
  });

  it("fires only once per actor session", () => {
    const dataset = createDemoDataset();
    appendWriteReceipts(dataset, 5);
    const store = new InMemoryHubStore(dataset);
    const first = closeoutEvaluation("Stop", {}, "hook_first");
    const second = closeoutEvaluation("Stop", {}, "hook_second");

    hookCore.persistEvaluation(store, first);
    hookCore.persistEvaluation(store, second);

    expect((first as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder?.message)
      .toBe(WORKLOG_CLOSEOUT_NUDGE);
    expect((second as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder)
      .toBeUndefined();
  });

  it("does not fire for small sessions or sessions that already logged work", () => {
    const smallDataset = createDemoDataset();
    appendWriteReceipts(smallDataset, 4);
    const small = closeoutEvaluation("Stop", {}, "hook_small");
    hookCore.persistEvaluation(new InMemoryHubStore(smallDataset), small);
    expect((small as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder)
      .toBeUndefined();

    const loggedDataset = createDemoDataset();
    appendWriteReceipts(loggedDataset, 5);
    appendSessionWorklogEntry(loggedDataset);
    const logged = closeoutEvaluation("Stop", {}, "hook_logged");
    hookCore.persistEvaluation(new InMemoryHubStore(loggedDataset), logged);
    expect((logged as HookEvaluation & { worklogCloseoutReminder?: { message: string } }).worklogCloseoutReminder)
      .toBeUndefined();
  });
});
