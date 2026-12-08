import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type {
  DelegationMessage,
  FactRecord,
  ContextFramePurpose,
  GoalProfile,
  GoalResourceLink,
  HookEventRecord,
  HubDataset,
  MemoryRecord,
  RunRecord,
  ToolCallReceipt,
  WorkflowTask,
  WorkflowTaskStatus
} from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const isoPattern = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function addStop(dataset: HubDataset, createdAt = "2026-06-10T09:00:00.000Z") {
  const event: HookEventRecord = {
    id: `hook_stop_${createdAt}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    actorId: scope.actorId,
    surface: scope.surface,
    eventName: "Stop",
    decision: "record",
    reason: "session stopped",
    createdAt
  };
  dataset.hookEvents.push(event);
}

function addReceipt(dataset: HubDataset, input: {
  id: string;
  toolName: string;
  startedAt: string;
  status?: ToolCallReceipt["status"];
  summary?: string;
}) {
  const receipt = createReceipt({
    id: input.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: input.toolName,
    riskLevel: "write",
    status: input.status ?? "executed",
    input: { id: input.id },
    safeSummary: {
      decision: input.summary ?? `ran ${input.toolName}`,
      resultDigest: `finished at 2026-06-10T12:34:56.000Z`
    }
  });
  receipt.startedAt = input.startedAt;
  receipt.completedAt = input.startedAt;
  receipt.receiptHash = `hash_${input.id}`;
  dataset.receipts.push(receipt);
}

function addRun(dataset: HubDataset, input: { id: string; updatedAt: string; status?: RunRecord["status"]; title?: string }) {
  dataset.runs.push({
    id: input.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    actorId: scope.actorId,
    surface: scope.surface,
    status: input.status ?? "running",
    title: input.title ?? `Run ${input.id}`,
    safeSummary: {},
    lastSequence: 1,
    startedAt: "2026-06-10T08:30:00.000Z",
    updatedAt: input.updatedAt
  });
}

function addQuestion(dataset: HubDataset, input: { id: string; taskId: string; createdAt: string; body: string }) {
  const message: DelegationMessage = {
    id: input.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    taskId: input.taskId,
    runId: "run_delta_1",
    kind: "question",
    status: "pending",
    authorActorId: scope.actorId,
    authorSurface: scope.surface,
    body: input.body,
    options: [],
    safeBody: { body: input.body },
    createdAt: input.createdAt,
    updatedAt: input.createdAt
  };
  dataset.delegationMessages.push(message);
}

function addTask(dataset: HubDataset, input: { id: string; status: WorkflowTaskStatus }) {
  const task: WorkflowTask = {
    id: input.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    kind: "delegation",
    status: input.status,
    title: `Task ${input.id}`,
    actorId: scope.actorId,
    assignedActorId: scope.actorId,
    assignedSurface: scope.surface,
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: "2026-06-10T08:00:00.000Z",
    updatedAt: "2026-06-10T08:00:00.000Z"
  };
  dataset.workflowTasks.push(task);
}

function addMemory(dataset: HubDataset, id: string, createdAt: string): MemoryRecord {
  const memory: MemoryRecord = {
    id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    namespace: "project.fact",
    subject: id,
    content: `memory ${id}`,
    source: "agent",
    confidence: 0.9,
    createdAt
  };
  dataset.memories.push(memory);
  return memory;
}

function addFact(dataset: HubDataset, id: string, createdAt: string): FactRecord {
  const fact: FactRecord = {
    id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    entityType: "context",
    entityId: id,
    predicate: "mentions",
    value: id,
    source: "agent",
    confidence: 0.9,
    createdAt
  };
  dataset.facts.push(fact);
  return fact;
}

function addGoal(dataset: HubDataset, overrides: Partial<GoalProfile> = {}): GoalProfile {
  const goal: GoalProfile = {
    id: "goal_delta",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    ownerId: "user_avenox",
    name: "Delta continuity",
    description: "Campaign continuity and operator recall.",
    anchors: ["campaign", "delta digest", "sticky lenses"],
    sourceWeightOverrides: { docs: 1.8, memories: 1.4, repo_code: 0.5 },
    toolBoosts: {},
    skillBoosts: {},
    status: "active",
    sourceReceiptIds: [],
    createdAt: "2026-06-10T08:00:00.000Z",
    updatedAt: "2026-06-10T08:00:00.000Z",
    ...overrides
  };
  dataset.goalProfiles.push(goal);
  return goal;
}

function addGoalLink(dataset: HubDataset, link: Partial<GoalResourceLink> & Pick<GoalResourceLink, "goalId" | "resourceKind" | "resourceId">) {
  dataset.goalResourceLinks.push({
    id: `link_${link.goalId}_${link.resourceId}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    boost: 3,
    status: "active",
    source: "human",
    createdBy: scope.actorId,
    sourceReceiptIds: [],
    createdAt: "2026-06-10T08:00:00.000Z",
    updatedAt: "2026-06-10T08:00:00.000Z",
    ...link
  });
}

function bootFrame(dataset: HubDataset, input: Record<string, unknown> = {}) {
  const bundle = buildContextBundle(dataset, {
    ...scope,
    task: "implement delta digest sticky lenses",
    framePurpose: "boot",
    ...input
  } as Parameters<typeof buildContextBundle>[1]);
  return buildContextFrameFromBundle(bundle, { framePurpose: "boot" });
}

describe("P2 delta digest", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function questionPreview(safeBody: Record<string, unknown>) {
    const dataset = createDemoDataset();
    addStop(dataset);
    addQuestion(dataset, { id: "question_structure", taskId: "task_structure",
      createdAt: "2026-06-10T10:10:00.000Z", body: "investigate structure" });
    dataset.delegationMessages[dataset.delegationMessages.length - 1]!.safeBody = safeBody;
    addTask(dataset, { id: "task_structure", status: "waiting_agent" });
    const digest = bootFrame(dataset).deltaDigest?.sinceStop;
    expect(digest?.openQuestions).toHaveLength(1);
    return digest!.openQuestions[0]!.preview;
  }

  it.each(["self", "nested", "array"] as const)("marks a %s cycle in a question preview without overflowing", (kind) => {
    const safeBody: Record<string, unknown> = { prompt: "investigate deadlock" };
    if (kind === "self") safeBody.self = safeBody;
    if (kind === "nested") safeBody.child = { parent: safeBody };
    if (kind === "array") {
      const entries: unknown[] = [];
      entries.push(entries);
      safeBody.entries = entries;
    }

    expect(questionPreview(safeBody)).toContain("[Circular]");
  });

  it.each(["object", "array"] as const)("preserves repeated acyclic %s contents like equivalent duplicated values", (kind) => {
    const shared = { prompt: "same" };
    const aliased = kind === "object" ? { a: shared, b: shared } : { entries: [shared, shared] };
    const duplicated = kind === "object"
      ? { a: { prompt: "same" }, b: { prompt: "same" } }
      : { entries: [{ prompt: "same" }, { prompt: "same" }] };

    const preview = questionPreview(aliased);
    expect(preview).toBe(questionPreview(duplicated));
    expect(preview).not.toContain("[Circular]");
    expect(preview.match(/prompt: same/g)).toHaveLength(2);
  });

  it.each(["object", "array"] as const)("renders deeply nested acyclic %s safeBody through the boot frame", (kind) => {
    let leafVisits = 0;
    let body: unknown = { get value() { leafVisits += 1; return "leaf"; } };
    for (let depth = 0; depth < 20_000; depth += 1) {
      body = kind === "object" ? { child: body } : [body];
    }
    const prefix = (kind === "object" ? "{child: " : "[").repeat(20_000);
    expect(questionPreview({ body })).toBe(`${prefix.slice(0, 157).trimEnd()}...`);
    expect(leafVisits).toBe(1);
  });

  it("renders a deeply shared DAG and a deep back-edge with the existing preview budget", () => {
    let leafVisits = 0;
    const leaf: Record<string, unknown> = { get value() { leafVisits += 1; return "leaf"; } };
    let body: Record<string, unknown> = leaf;
    for (let depth = 0; depth < 20_000; depth += 1) body = { child: body };
    const preview = questionPreview({ body: { a: body, b: body } });
    const prefix = `{a: ${"{child: ".repeat(20_000)}`;
    expect(preview).toBe(`${prefix.slice(0, 157).trimEnd()}...`);
    expect(leafVisits).toBe(2);
    leaf.back = body;
    expect(questionPreview({ body: { a: body, b: body } })).toBe(preview);
    expect(leafVisits).toBe(4);
  });

  it("does not replace a member's RangeError with a successful digest", () => {
    const error = new RangeError("invalid member");
    const body = { get value(): unknown { throw error; } };
    expect(() => questionPreview({ body })).toThrow(error);
  });

  it("preserves legacy digest formatting, normalization and sparse array slots", () => {
    const entries = ["first", , null, undefined, false, 7];
    expect(questionPreview({ z: "2026-06-10T10:00:00.000Z", a: entries, b: " two\n words " }))
      .toBe("{a: [first, , , , false, 7], b: two words , z: [time]}");
  });

  it("renders a capped, newest-last digest at boot after a prior Stop", () => {
    const dataset = createDemoDataset();
    addStop(dataset);
    addReceipt(dataset, { id: "receipt_old", toolName: "old.tool", startedAt: "2026-06-10T08:00:00.000Z" });
    for (const [index, hour] of [10, 11, 12, 13].entries()) {
      addReceipt(dataset, {
        id: `receipt_${index + 1}`,
        toolName: `tool.${index + 1}`,
        startedAt: `2026-06-10T${hour}:00:00.000Z`
      });
      addRun(dataset, { id: `run_delta_${index + 1}`, updatedAt: `2026-06-10T${hour}:05:00.000Z` });
      addQuestion(dataset, {
        id: `question_${index + 1}`,
        taskId: `task_${index + 1}`,
        createdAt: `2026-06-10T${hour}:10:00.000Z`,
        body: `question ${index + 1} at 2026-06-10T12:34:56.000Z`
      });
    }
    addMemory(dataset, "memory_after", "2026-06-10T10:30:00.000Z");
    addFact(dataset, "fact_after", "2026-06-10T10:45:00.000Z");

    const digest = bootFrame(dataset).deltaDigest?.sinceStop;

    expect(digest?.receiptCount).toBe(4);
    expect(digest?.headlineReceipts.map((receipt) => receipt.toolName)).toEqual(["tool.2", "tool.3", "tool.4"]);
    expect(digest?.runs.map((run) => run.runId)).toEqual(["run_delta_2", "run_delta_3", "run_delta_4"]);
    expect(digest?.openQuestions.map((question) => question.taskId)).toEqual(["task_2", "task_3", "task_4"]);
    expect(digest?.openQuestions.every((question) => question.ageBucket === "earlier this session")).toBe(true);
    expect(digest?.memoryCount).toBe(1);
    expect(digest?.factCount).toBe(1);
    expect(JSON.stringify(digest)).not.toMatch(isoPattern);
  });

  // G049: the filter used to consult only the MESSAGE status, so a pending question whose
  // owning task had already settled hydrated into every frame forever.
  it.each<WorkflowTaskStatus>(["succeeded", "failed", "cancelled"])(
    "drops an open question whose owning task is %s",
    (status) => {
      const dataset = createDemoDataset();
      addStop(dataset);
      addQuestion(dataset, {
        id: "question_settled",
        taskId: "task_settled",
        createdAt: "2026-06-10T10:10:00.000Z",
        body: "settled question"
      });
      addTask(dataset, { id: "task_settled", status });
      addQuestion(dataset, {
        id: "question_live",
        taskId: "task_live",
        createdAt: "2026-06-10T11:10:00.000Z",
        body: "live question"
      });
      addTask(dataset, { id: "task_live", status: "waiting_agent" });

      const digest = bootFrame(dataset).deltaDigest?.sinceStop;

      expect(digest?.openQuestions.map((question) => question.taskId)).toEqual(["task_live"]);
    }
  );

  it.each<WorkflowTaskStatus>(["waiting_agent", "waiting_approval", "running", "blocked"])(
    "keeps an open question whose owning task is still live (%s)",
    (status) => {
      const dataset = createDemoDataset();
      addStop(dataset);
      addQuestion(dataset, {
        id: "question_live",
        taskId: "task_live",
        createdAt: "2026-06-10T10:10:00.000Z",
        body: "live question"
      });
      addTask(dataset, { id: "task_live", status });

      const digest = bootFrame(dataset).deltaDigest?.sinceStop;

      expect(digest?.openQuestions.map((question) => question.taskId)).toEqual(["task_live"]);
    }
  );

  it("keeps an open question when the owning task row is absent from the dataset", () => {
    const dataset = createDemoDataset();
    addStop(dataset);
    addQuestion(dataset, {
      id: "question_orphan",
      taskId: "task_not_in_dataset",
      createdAt: "2026-06-10T10:10:00.000Z",
      body: "orphan question"
    });

    const digest = bootFrame(dataset).deltaDigest?.sinceStop;

    expect(digest?.openQuestions.map((question) => question.taskId)).toEqual(["task_not_in_dataset"]);
  });

  it("hands over a resolvable messageId alongside the taskId", () => {
    const dataset = createDemoDataset();
    addStop(dataset);
    addQuestion(dataset, {
      id: "question_handle",
      taskId: "task_handle",
      createdAt: "2026-06-10T10:10:00.000Z",
      body: "which lane owns the rollback?"
    });
    addTask(dataset, { id: "task_handle", status: "waiting_agent" });

    const digest = bootFrame(dataset).deltaDigest?.sinceStop;

    expect(digest?.openQuestions).toEqual([
      {
        messageId: "question_handle",
        taskId: "task_handle",
        preview: expect.stringContaining("which lane owns the rollback?"),
        ageBucket: "earlier this session"
      }
    ]);
  });

  it("omits the digest entirely when the actor has no prior Stop in scope", () => {
    const dataset = createDemoDataset();
    addReceipt(dataset, { id: "receipt_1", toolName: "tool.1", startedAt: "2026-06-10T10:00:00.000Z" });

    expect(bootFrame(dataset).deltaDigest).toBeUndefined();
  });

  it("is byte-stable for unchanged inputs under a fixed clock", () => {
    const make = () => {
      const dataset = createDemoDataset();
      addStop(dataset);
      addReceipt(dataset, { id: "receipt_1", toolName: "tool.1", startedAt: "2026-06-10T10:00:00.000Z" });
      addRun(dataset, { id: "run_delta_1", updatedAt: "2026-06-10T10:05:00.000Z" });
      return bootFrame(dataset).deltaDigest;
    };

    expect(JSON.stringify(make())).toBe(JSON.stringify(make()));
  });

  it.each<ContextFramePurpose>(["gate", "liveness", "delegate", "reanchor"])("never renders on %s purpose", (purpose) => {
    const dataset = createDemoDataset();
    addStop(dataset);
    addReceipt(dataset, { id: "receipt_1", toolName: "tool.1", startedAt: "2026-06-10T10:00:00.000Z" });
    const bundle = buildContextBundle(dataset, { ...scope, framePurpose: purpose });
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: purpose });

    expect(frame.deltaDigest).toBeUndefined();
  });
});

describe("P4 sticky intent lenses", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function frameFromStore(store: InMemoryHubStore | JsonlHubStore, input: Record<string, unknown> = {}) {
    const bundle = store.getContext({ ...scope, framePurpose: "boot", task: "context", ...input } as Parameters<typeof store.getContext>[0]);
    return buildContextFrameFromBundle(bundle, { framePurpose: "boot" });
  }

  it("inherits the last actor-scope intent on the next boot", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(frameFromStore(store, { sessionIntent: "security review" }).intent.activeBy).toBe("argument");
    const inherited = frameFromStore(store);

    expect(inherited.intent).toMatchObject({
      active: true,
      text: "security review",
      activeBy: "actor-scope",
      inherited: true
    });
  });

  it("overwrites and clears explicit actor-scope intent", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    frameFromStore(store, { sessionIntent: "security review" });
    frameFromStore(store, { sessionIntent: "docs only" });
    expect(frameFromStore(store).intent.text).toBe("docs only");

    frameFromStore(store, { sessionIntent: null });
    expect(frameFromStore(store).intent.active).toBe(false);

    frameFromStore(store, { sessionIntent: "restore me" });
    frameFromStore(store, { sessionIntent: "" });
    expect(frameFromStore(store).intent.active).toBe(false);
  });

  it("keeps actor-scope intent isolated by project and actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    frameFromStore(store, { sessionIntent: "project serai lens" });

    expect(frameFromStore(store, { projectId: "proj_avenoxos" }).intent.active).toBe(false);
    expect(frameFromStore(store, { actorId: "agent_readonly", surface: "cli" }).intent.active).toBe(false);
  });

  it("survives JSONL replay across store instances", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-sticky-intent-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      frameFromStore(first, { sessionIntent: "jsonl sticky lens" });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(frameFromStore(second).intent).toMatchObject({
        active: true,
        text: "jsonl sticky lens",
        activeBy: "actor-scope",
        inherited: true
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not persist without an actor id", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.getContext({ workspaceId: scope.workspaceId, projectId: scope.projectId, surface: scope.surface, framePurpose: "boot", sessionIntent: "no actor" });

    expect(store.snapshot().actorScopeIntentStates).toHaveLength(0);
  });
});

describe("P4 auto-goal binding", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T14:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("auto-binds an active goal when task anchors overlap goal anchors", () => {
    const dataset = createDemoDataset();
    addGoal(dataset);

    const frame = bootFrame(dataset, { task: "fix src package migration for campaign" });

    expect(frame.goal).toMatchObject({
      active: true,
      id: "goal_delta",
      activeBy: "auto",
      autoBound: true
    });
    expect(frame.goal.warning?.taskClassifierRule).toBe("repo-code");
  });

  it("rejects a merely positive generic-token match with an explainable confidence diagnostic", () => {
    const dataset = createDemoDataset();
    addGoal(dataset, {
      id: "goal_weak_production",
      name: "Production data lifecycle",
      description: "",
      anchors: ["retention schedule"]
    });

    const frame = bootFrame(dataset, { task: "audit production source ownership" });

    expect(frame.goal.active).toBe(false);
    expect(frame.goal.warning).toMatchObject({
      taskClassifierRule: "goal-auto-bind",
      reason: expect.stringContaining("scored 4, below the minimum confidence score 10")
    });
  });

  it("rejects a near-tie instead of choosing by deterministic ordering", () => {
    const dataset = createDemoDataset();
    addGoal(dataset, { id: "goal_campaign_a", name: "Campaign A", description: "", anchors: ["campaign"] });
    addGoal(dataset, { id: "goal_campaign_b", name: "Campaign B", description: "", anchors: ["campaign"] });

    const frame = bootFrame(dataset, { task: "campaign" });

    expect(frame.goal.active).toBe(false);
    expect(frame.goal.warning).toMatchObject({
      taskClassifierRule: "goal-auto-bind",
      reason: expect.stringMatching(/skipped as ambiguous:.*margin 0 is below the required 4/)
    });
  });

  it("keeps an unambiguously strong exact-anchor match", () => {
    const dataset = createDemoDataset();
    addGoal(dataset, { id: "goal_campaign_launch", name: "Launch focus", description: "", anchors: ["campaign launch"] });
    addGoal(dataset, { id: "goal_campaign_broad", name: "Broad focus", description: "", anchors: ["campaign"] });

    const frame = bootFrame(dataset, { task: "campaign launch rollout" });

    expect(frame.goal).toMatchObject({
      active: true,
      id: "goal_campaign_launch",
      activeBy: "auto",
      autoBound: true
    });
  });

  it("auto-binds through linked resources as well as anchors", () => {
    const dataset = createDemoDataset();
    addGoal(dataset, { id: "goal_tool_link", anchors: [], name: "Tool link", description: "" });
    addGoalLink(dataset, { goalId: "goal_tool_link", resourceKind: "tool", resourceId: "tool_smartlead_campaign" });

    const frame = bootFrame(dataset, { task: "use tool_smartlead_campaign for this workflow" });

    expect(frame.goal).toMatchObject({ active: true, id: "goal_tool_link", autoBound: true });
  });

  it("lets explicit goalId win over an auto-match", () => {
    const dataset = createDemoDataset();
    addGoal(dataset);
    addGoal(dataset, { id: "goal_explicit", name: "Explicit goal", anchors: ["explicit-only"], sourceWeightOverrides: {} });

    const frame = bootFrame(dataset, { task: "campaign", goalId: "goal_explicit" });

    expect(frame.goal).toMatchObject({
      active: true,
      id: "goal_explicit",
      activeBy: "argument"
    });
    expect(frame.goal.autoBound).toBe(false);
  });

  it("honors explicit goalId null and no-overlap as no binding", () => {
    const dataset = createDemoDataset();
    addGoal(dataset);

    expect(bootFrame(dataset, { task: "campaign", goalId: null }).goal.active).toBe(false);
    expect(bootFrame(dataset, { task: "unrelated runtime queue" }).goal.active).toBe(false);
    expect(bootFrame(dataset, { task: "" }).goal.active).toBe(false);
  });
});
