import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildContextBundle } from "../src/context.js";
import { DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "../src/fleet-lanes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile, evaluateHookEvent } from "../src/harness.js";
import {
  compileContextFrameForHost,
  persistHookEvaluationOnHostStore,
  persistSkillForgeEvaluationOnHostStore,
  runEventTypeForHookEvaluation,
  runOpportunisticSkillForgeAggregationOnStore,
  skillOutcomesReminderForCloseout
} from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import {
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  SKILL_CLOSEOUT_CORRECTION_LINE
} from "../src/skill-closeout-enforcement.js";
import { createSkillForgeObservation, evaluateSkillForge } from "../src/skill-forge.js";
import { slugifySkillName } from "../src/skills.js";
import { reflectOnSkillForgeCloseout } from "../src/skill-reflection.js";
import { GARDENER_REPAIR_CAPTURE_POLICY, SKILL_BODY_CAPTURE_POLICY } from "../src/skill-gardener.js";
import { InMemoryHubStore } from "../src/store.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { MirrorSnapshotStore, drainAndPersistMirror } from "../src/store/mirror.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HookEvaluation, HookEventRecord, HubDataset } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const FAKE_REFLECTION_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

describe("persistHookEvaluationOnHostStore — non-atomic closeout downgrade", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-07T08:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["memory", "jsonl", "sqlite", "mirror"] as const)(
    "%s appends a static failed receipt when the closeout event append throws",
    (backend) => {
      const directory = mkdtempSync(join(tmpdir(), `serai-closeout-downgrade-${backend}-`));
      const seed = createDemoDataset();
      const store = backend === "memory"
        ? new InMemoryHubStore(seed)
        : backend === "jsonl"
          ? new JsonlHubStore(seed, join(directory, "store.jsonl"))
          : backend === "sqlite"
            ? new SqliteHubStore(seed, join(directory, "store.sqlite"))
            : new MirrorSnapshotStore(seed, directory);
      const receipt = createReceipt({
        ...scope,
        sessionId: "sess_closeout_downgrade",
        toolName: "hook.Stop",
        riskLevel: "read",
        status: "executed",
        input: {}
      });
      const event: HookEventRecord = {
        ...scope,
        id: "evt_closeout_downgrade",
        scope: "project",
        sessionId: "sess_closeout_downgrade",
        eventName: "Stop",
        decision: "allow",
        reason: "fixture closeout",
        createdAt: "2026-10-07T08:00:00.000Z"
      };
      const proxy = new Proxy(store, {
        get(target, key) {
          if (key === "appendHookCloseoutAtomic") return undefined;
          if (key === "appendHookEvent") return () => { throw new Error("injected event append failure with backend detail"); };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });

      try {
        expect(() => persistHookEvaluationOnHostStore({
          store: proxy,
          evaluation: { event, receipt, decision: "allow", reason: event.reason },
          ...scope,
          sessionId: event.sessionId
        })).toThrow(/^injected event append failure with backend detail$/);

        const receipts = store.snapshot().receipts.filter((row) =>
          row.sessionId === event.sessionId && row.toolName === "hub_hook_closeout_event_persistence"
        );
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          status: "failed",
          metadata: {
            auditDowngrade: true,
            incompleteReceiptId: receipt.id,
            reason: "The hook event for this receipt was not persisted."
          }
        });
        // The correction states what failed, not a decision this layer never made.
        expect(receipts[0]!.safeSummary?.decision).toBeUndefined();
        expect(JSON.stringify(receipts[0])).not.toContain("backend detail");
        expect(store.snapshot().receipts.some((row) => row.id === receipt.id)).toBe(true);
        expect(store.snapshot().hookEvents.some((row) => row.id === event.id)).toBe(false);
      } finally {
        if (store instanceof SqliteHubStore) store.close();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
});

describe("persistHookEvaluationOnHostStore — downgrade receipt failure", () => {
  it("surfaces the original event failure when the correction receipt cannot be written either", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receipt = createReceipt({ ...scope, sessionId: "sess_ledger_down", toolName: "hook.Stop", riskLevel: "read", status: "executed", input: {} });
    const event: HookEventRecord = {
      ...scope,
      id: "evt_ledger_down",
      scope: "project",
      sessionId: "sess_ledger_down",
      eventName: "Stop",
      decision: "allow",
      reason: "fixture closeout",
      createdAt: new Date().toISOString()
    };
    let receiptAppends = 0;
    const proxy = new Proxy(store, {
      get(target, key) {
        if (key === "appendHookEvent") return () => { throw new Error("injected event append failure"); };
        if (key === "appendReceipt") {
          return (row: Parameters<InMemoryHubStore["appendReceipt"]>[0]) => {
            receiptAppends += 1;
            if (receiptAppends > 1) throw new Error("injected receipt ledger failure");
            return target.appendReceipt(row);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });

    expect(() => persistHookEvaluationOnHostStore({
      store: proxy,
      evaluation: { event, receipt, decision: "allow", reason: event.reason },
      ...scope,
      sessionId: event.sessionId
    })).toThrow(/^injected event append failure$/);
    expect(receiptAppends).toBe(2);
    expect(store.snapshot().receipts.some((row) => row.toolName === "hub_hook_closeout_event_persistence")).toBe(false);
  });

  it("writes no correction receipt when the event append succeeds", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receipt = createReceipt({ ...scope, sessionId: "sess_event_ok", toolName: "hook.Stop", riskLevel: "read", status: "executed", input: {} });
    const event: HookEventRecord = {
      ...scope,
      id: "evt_event_ok",
      scope: "project",
      sessionId: "sess_event_ok",
      eventName: "Stop",
      decision: "allow",
      reason: "fixture closeout",
      createdAt: new Date().toISOString()
    };
    persistHookEvaluationOnHostStore({
      store,
      evaluation: { event, receipt, decision: "allow", reason: event.reason },
      ...scope,
      sessionId: event.sessionId
    });
    expect(store.snapshot().hookEvents.some((row) => row.id === event.id)).toBe(true);
    expect(store.snapshot().receipts.some((row) => row.toolName === "hub_hook_closeout_event_persistence")).toBe(false);
  });
});

function enableSkillReflection(store: InMemoryHubStore, settings: Record<string, unknown> = {}): void {
  const workspace = store.snapshot().workspaces.find((item) => item.id === scope.workspaceId);
  if (!workspace) throw new Error("missing demo workspace");
  workspace.settings = {
    ...(workspace.settings ?? {}),
    skillForge: {
      ...((workspace.settings?.skillForge && typeof workspace.settings.skillForge === "object" && !Array.isArray(workspace.settings.skillForge))
        ? workspace.settings.skillForge as Record<string, unknown>
        : {}),
      reflection: {
        enabled: true,
        maxReflectionsPerSeatPerDay: 1,
        ...settings
      }
    }
  };
}

function appendCloseoutReceipts(store: InMemoryHubStore, sessionId: string): void {
  for (const content of ["first repeated workflow result", "second repeated workflow result"]) {
    const postTool = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { content }
    });
    if (postTool.receipt) store.appendReceipt(postTool.receipt);
  }
}

function closeoutEvaluation(store: InMemoryHubStore, sessionId: string) {
  appendCloseoutReceipts(store, sessionId);
  return evaluateHookEvent(store.snapshot(), {
    ...scope,
    sessionId,
    eventName: "Stop",
    task: "wrap the repeated workflow"
  });
}

function persistCloseoutWithReflection(store: InMemoryHubStore, evaluation: ReturnType<typeof closeoutEvaluation>, sessionId: string) {
  return persistHookEvaluationOnHostStore({
    store,
    evaluation,
    ...scope,
    sessionId,
    onSkillReflectionLane: (hostStore, hookEvaluation) =>
      reflectOnSkillForgeCloseout(hostStore as unknown as Parameters<typeof reflectOnSkillForgeCloseout>[0], hookEvaluation)
  });
}

class CountingContextArtifactStore extends InMemoryHubStore {
  retrievalReceiptAppends = 0;
  skillUsageAppends = new Map<string, number>();

  override appendRetrievalReceipt(receipt: Parameters<InMemoryHubStore["appendRetrievalReceipt"]>[0]) {
    this.retrievalReceiptAppends += 1;
    return super.appendRetrievalReceipt(receipt);
  }

  override appendSkillUsage(record: Parameters<InMemoryHubStore["appendSkillUsage"]>[0]) {
    this.skillUsageAppends.set(record.skillId, (this.skillUsageAppends.get(record.skillId) ?? 0) + 1);
    return super.appendSkillUsage(record);
  }
}

describe("compileContextFrameForHost", () => {
  it("builds a context-frame and optionally records a host receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const bundle = buildContextBundle(store.snapshot(), {
      ...scope,
      task: "ship feature consolidation"
    });

    const { frame, receipt } = compileContextFrameForHost({
      bundle,
      include: ["tools"],
      receipt: {
        appendReceipt: store.appendReceipt.bind(store),
        ...scope,
        toolName: "hub_get_context_frame",
        requestInput: { task: "ship feature consolidation" }
      }
    });

    expect(frame.version).toBe("context-frame.v1");
    expect(frame.contract.status).toBe("included");
    expect(frame.included?.tools?.length).toBeGreaterThan(0);
    expect(receipt?.toolName).toBe("hub_get_context_frame");
    expect(store.snapshot().receipts.some((item) => item.id === receipt?.id)).toBe(true);
  });
});

describe("persistHookEvaluationOnHostStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists SessionStart context artifacts exactly once", () => {
    const store = new CountingContextArtifactStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_context_once",
      eventName: "SessionStart",
      task: "persist context artifacts once"
    });
    const artifactSkillIds = evaluation.contextArtifacts?.skillUsage.map((record) => record.skillId) ?? [];

    expect(evaluation.context).toBeDefined();
    expect(evaluation.contextArtifacts?.retrievalReceipt.id).toBe(evaluation.context?.retrievalReceipt.id);
    expect(artifactSkillIds.length).toBeGreaterThan(0);

    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_context_once"
    });

    expect(store.retrievalReceiptAppends).toBe(1);
    expect(store.skillUsageAppends.size).toBe(artifactSkillIds.length);
    for (const skillId of artifactSkillIds) {
      expect(store.skillUsageAppends.get(skillId)).toBe(1);
    }
  });

  it("attributes explicit citation use only through its exact rendered retrieval receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const bundle = buildContextBundle(store.snapshot(), {
      ...scope,
      lifecycle: "session-start",
      task: "inspect the active project context"
    });
    const { frame } = compileContextFrameForHost({ bundle, artifactStore: store });
    const rendered = frame.retrieval.items[0];
    expect(rendered).toBeDefined();

    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_context_citation",
      eventName: "PostToolUse",
      toolName: "Read",
      toolOutput: { ok: true },
      retrievalReceiptId: bundle.retrievalReceipt.id,
      usedCitationIds: [rendered!.citationId]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_context_citation",
      toolName: "Read"
    });

    const exposure = store.snapshot().contextExposures.find((record) =>
      record.retrievalReceiptId === bundle.retrievalReceipt.id &&
      record.itemRef.sourceKind === rendered!.sourceKind &&
      record.itemRef.sourceId === rendered!.sourceId
    );
    // W-37-10: the sensor stamps its own use marker; the write-once verdict slot stays free.
    expect(exposure).toMatchObject({ rendered: true, usedAt: evaluation.event.createdAt });
    expect(exposure?.outcome).toBeUndefined();
    expect(evaluation.event.metadata?.contextCitationUse).toMatchObject({
      status: "recorded",
      matchedCitationCount: 1,
      newlyRecordedCount: 1,
      usageIncrementCount: 1
    });
  });

  it("persists hook receipts, hook events, and run-event projections through one host helper", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      ...scope,
      title: "Feature consolidation"
    }).run;
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_feature_consolidation",
      runId: run.id,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolOutput: { ok: true }
    });

    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_feature_consolidation",
      runId: run.id,
      toolName: "Bash"
    });

    const snapshot = store.snapshot();
    expect(persisted.receipt?.id).toBeDefined();
    expect(snapshot.receipts.some((receipt) => receipt.id === persisted.receipt?.id)).toBe(true);
    expect(snapshot.hookEvents.some((event) => event.id === persisted.event.id)).toBe(true);
    expect(snapshot.runEvents.some((event) => event.runId === run.id && event.eventType === "ToolResult")).toBe(true);
    expect(runEventTypeForHookEvaluation(persisted)).toBe("ToolResult");
  });

  it("persists PostToolUse bypass metadata for hub adoption readouts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_bypass_adoption",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "curl https://unknown.example/data --header fake" },
      toolOutput: { ok: true }
    });

    expect(evaluation.event.metadata).toMatchObject({
      bypass: {
        bypassKind: "egress-bash",
        toolName: "Bash",
        commandHead: "curl"
      }
    });
    expect(JSON.stringify(evaluation.event.metadata)).not.toContain("unknown.example/data");

    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_bypass_adoption",
      toolName: "Bash"
    });
    const persistedEvent = store.snapshot().hookEvents.find((event) => event.id === persisted.event.id);

    expect(persistedEvent?.metadata).toMatchObject({
      bypass: {
        bypassKind: "egress-bash",
        toolName: "Bash",
        commandHead: "curl"
      }
    });
  });

  it("persists hook skill outcome events locally when schema v2 Supabase writes are unset", () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      delete process.env.SERAI_SCHEMA_V2_WRITES;
      const store = new InMemoryHubStore(createDemoDataset());
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId: "sess_local_skill_outcome_history",
        eventName: "Stop",
        skillOutcomes: [{ slug: "serai-agent-bootstrap", outcome: "helped", note: "local history stamps immediately" }]
      });
      expect(evaluation.skillOutcomeSummary?.events).toHaveLength(1);

      persistHookEvaluationOnHostStore({
        store,
        evaluation,
        ...scope,
        sessionId: "sess_local_skill_outcome_history"
      });

      const event = evaluation.skillOutcomeSummary?.events[0];
      expect(store.snapshot().skillOutcomeEvents.find((item) => item.id === event?.id)).toEqual(event);
    } finally {
      if (previous === undefined) {
        delete process.env.SERAI_SCHEMA_V2_WRITES;
      } else {
        process.env.SERAI_SCHEMA_V2_WRITES = previous;
      }
    }
  });

  // skills.continuous-learning.v1 D3 emit-gap pin: a closeout carrying skillOutcomes emits an
  // append-only outcome event through persistHookEvaluationOnHostStore stamped with full
  // provenance (session/run/source-receipt) and inferred:false (explicit model verdict, not
  // an inferred one) — coupled to the same summary that feeds the usage-record aggregates.
  it("emits a closeout outcome event with session/run/receipt provenance and inferred:false", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_outcome_provenance",
      runId: "run_outcome_provenance",
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-agent-bootstrap", outcome: "helped", note: "closed the loop" }]
    });

    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_outcome_provenance",
      runId: "run_outcome_provenance"
    });

    const summaryEvent = persisted.skillOutcomeSummary?.events[0];
    expect(summaryEvent).toBeDefined();
    const stored = store.snapshot().skillOutcomeEvents.find((item) => item.id === summaryEvent?.id);
    expect(stored).toMatchObject({
      outcome: "helped",
      sessionId: "sess_outcome_provenance",
      runId: "run_outcome_provenance",
      receiptId: evaluation.receipt?.id,
      inferred: false,
      note: "closed the loop"
    });
    // Coupled to the aggregate: the same summary carries the usage-record update.
    expect(persisted.skillOutcomeSummary?.records.length).toBeGreaterThanOrEqual(1);
  });

  it("persists a misled rating correction through the observation repository exactly once", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_outcome_correction",
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-agent-bootstrap", outcome: "misled", note: "the closeout verb was wrong" }]
    });
    const observation = evaluation.skillOutcomeSummary?.observations?.[0];
    expect(observation).toBeDefined();
    expect(store.snapshot().skillForgeObservations.some((row) => row.id === observation?.id)).toBe(false);

    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_outcome_correction"
    });

    expect(store.snapshot().skillForgeObservations.filter((row) => row.id === observation?.id)).toHaveLength(1);
  });

  it("surfaces the Forge inbox at Stop after the session rating closeout is already satisfied", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_inbox_after_rating";
    const rated = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-agent-bootstrap", outcome: "neutral" }]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: rated, ...scope, sessionId });
    store.snapshot().skillImprovements.push({
      id: "improvement_inbox_after_rating",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      skillName: "serai-agent-bootstrap",
      sources: [{ kind: "forge-cluster", detail: "update-existing-skill: evidence" }],
      verdict: null,
      status: "open",
      createdAt: "2026-09-12T08:00:00.000Z",
      updatedAt: "2026-09-12T08:00:00.000Z"
    });

    const nextStop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    const persisted = persistHookEvaluationOnHostStore({ store, evaluation: nextStop, ...scope, sessionId });

    expect(persisted.skillOutcomesReminder?.loadedSkills).toEqual([]);
    expect(persisted.skillOutcomesReminder?.lines).toEqual([
      "skills: 1 cluster(s) ready — hub skill save serai-agent-bootstrap --contentFile -"
    ]);
  });

  it("keeps closeout reflection off by default while recording the recommendation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = closeoutEvaluation(store, "sess_reflection_default_off");

    const persisted = persistCloseoutWithReflection(store, evaluation, "sess_reflection_default_off");

    expect(persisted.skillForgeRecommendation?.suggestedAction).toBe("create-umbrella-skill");
    expect(store.snapshot().workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(0);
    expect(store.snapshot().hookEvents.find((event) => event.id === persisted.event.id)?.metadata?.skillReflection).toMatchObject({
      status: "disabled",
      enabled: false
    });
  });

  it("delegates opted-in closeout reflection with redacted context and governed bounds", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    enableSkillReflection(store);
    const evaluation = closeoutEvaluation(store, "sess_reflection_enabled");
    if (!evaluation.skillForgeRecommendation) throw new Error("expected recommendation");
    evaluation.skillForgeRecommendation.description = `Do not leak ${FAKE_REFLECTION_SECRET}`;
    if (evaluation.skillForge?.recommendation) evaluation.skillForge.recommendation.description = evaluation.skillForgeRecommendation.description;

    const persisted = persistCloseoutWithReflection(store, evaluation, "sess_reflection_enabled");

    const tasks = store.snapshot().workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection");
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    expect(task.providerAdapter).toBe(DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER);
    expect(task.metadata).toMatchObject({
      mutationSite: "governed-hub",
      effect: "candidate@seat-private",
      noExternalWrites: true,
      noWideReach: true
    });
    expect(task.safeInput.instructions).toContain("verdict:null");
    expect(task.safeInput.instructions).toContain("hub.propose_skill");
    expect(task.safeInput.instructions).toContain("mcp__plugin_mem0_mem0__add_memory");
    expect(JSON.stringify(task.safeInput)).not.toContain(FAKE_REFLECTION_SECRET);
    expect(JSON.stringify(store.snapshot().delegationRecords.find((item) => item.taskId === task.id))).not.toContain(FAKE_REFLECTION_SECRET);
    expect(store.snapshot().hookEvents.find((event) => event.id === persisted.event.id)?.metadata?.skillReflection).toMatchObject({
      status: "delegated",
      taskId: task.id,
      effect: "candidate@seat-private",
      mutationSite: "governed-hub"
    });
  });

  it("hands the reflection lane the same skill-body capture policy the gardener repair lane carries (PRLAND-0923-F4)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    enableSkillReflection(store);
    const evaluation = closeoutEvaluation(store, "sess_reflection_capture_policy");

    persistCloseoutWithReflection(store, evaluation, "sess_reflection_capture_policy");

    const task = store.snapshot().workflowTasks.find((item) => item.metadata?.kind === "skill-reflection");
    if (!task) throw new Error("expected reflection task");
    // The delegation record carries the full instructions the lane receives
    // (`delegation-messages.ts`); the task's safeInput is a truncated safe envelope.
    const instructions = store.snapshot().delegationRecords.find((item) => item.taskId === task.id)?.instructions;
    expect(instructions).toBeDefined();
    const lines = String(instructions).split("\n");
    // One source for both lanes: the gardener's list starts with exactly these rules.
    expect(GARDENER_REPAIR_CAPTURE_POLICY.slice(0, SKILL_BODY_CAPTURE_POLICY.length)).toEqual(SKILL_BODY_CAPTURE_POLICY);
    expect(SKILL_BODY_CAPTURE_POLICY.length).toBeGreaterThanOrEqual(5);
    for (const rule of SKILL_BODY_CAPTURE_POLICY) expect(lines).toContain(rule);
    expect(lines).toContain(
      "If the only lesson is an environment condition, author nothing and end the task: the closeout recommendation stays on record for review."
    );
    // Review finding 5: nothing the lane receives carries a recommendation id, so it must not be
    // told to dismiss one. The allowlist line may still NAME the tool; no line may instruct it.
    const cluster = store.snapshot().skillForgeClusters.at(-1);
    expect(JSON.stringify(task.safeInput)).not.toMatch(/recommendationId/);
    expect(cluster).toBeDefined();
    expect(JSON.stringify([instructions, task.safeInput, task.metadata])).not.toContain(cluster!.id);
    expect(lines.filter((line) => line.includes("dismiss_forge_recommendation"))).toEqual([
      expect.stringMatching(/^Allowed hub mutations only: /)
    ]);
    // The gardener's row mechanics (dismissing an improvement row, doctor findings) do not leak into
    // a lane that has no such row.
    expect(lines.some((line) => line.includes("hub_resolve_skill_improvement"))).toBe(false);
    expect(lines.some((line) => line.includes("skill doctor finding"))).toBe(false);
  });

  it("deduplicates the same closeout before applying the daily reflection cap", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    enableSkillReflection(store, { maxReflectionsPerSeatPerDay: 1 });
    const first = closeoutEvaluation(store, "sess_reflection_dedupe");

    persistCloseoutWithReflection(store, first, "sess_reflection_dedupe");
    persistCloseoutWithReflection(store, first, "sess_reflection_dedupe");

    const tasks = store.snapshot().workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection");
    expect(tasks).toHaveLength(1);
    const hookEvents = store.snapshot().hookEvents.filter((event) => event.id === first.event.id);
    expect(hookEvents.at(-1)?.metadata?.skillReflection).toMatchObject({
      status: "delegated",
      deduplicated: true
    });
  });

  it("caps new closeout reflection delegations per seat per day", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    enableSkillReflection(store, { maxReflectionsPerSeatPerDay: 1 });
    const first = closeoutEvaluation(store, "sess_reflection_cap_one");
    const second = closeoutEvaluation(store, "sess_reflection_cap_two");

    persistCloseoutWithReflection(store, first, "sess_reflection_cap_one");
    const persistedSecond = persistCloseoutWithReflection(store, second, "sess_reflection_cap_two");

    expect(store.snapshot().workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(1);
    expect(store.snapshot().hookEvents.find((event) => event.id === persistedSecond.event.id)?.metadata?.skillReflection).toMatchObject({
      status: "capped"
    });
  });

  it("blocks non-allowlisted tools for a skill reflection task before normal tool policy", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    enableSkillReflection(store);
    const evaluation = closeoutEvaluation(store, "sess_reflection_guard");
    persistCloseoutWithReflection(store, evaluation, "sess_reflection_guard");
    const task = store.snapshot().workflowTasks.find((item) => item.metadata?.kind === "skill-reflection");
    if (!task) throw new Error("expected reflection task");

    const blocked = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_reflection_guard",
      taskId: task.id,
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "git status" }
    });
    expect(blocked.decision).toBe("block");
    expect(blocked.reason).toMatch(/outside the skill reflection tool allowlist/i);

    const deniedExternal = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_reflection_guard",
      taskId: task.id,
      eventName: "PreToolUse",
      toolName: "mcp__plugin_mem0_mem0__add_memory",
      toolInput: { memory: "write outside hub" }
    });
    expect(deniedExternal.decision).toBe("block");
    expect(deniedExternal.reason).toMatch(/denied for skill reflection lanes/i);
  });

  it("materializes subagent hook descriptors into war-room live items only when requested", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendHarnessProfile(createHarnessProfile({ workspaceId: scope.workspaceId, projectId: scope.projectId, surface: scope.surface }));
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_parent",
      eventName: "SubagentStart",
      fanOutGroupId: "fog_phase3",
      subagentSessionId: "sess_child"
    });
    expect(evaluation.warRoomLiveItemDescriptor).toBeDefined();

    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_parent"
    });
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "workflow_state_changed")).toHaveLength(0);

    const second = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_parent_2",
      eventName: "SubagentStart",
      fanOutGroupId: "fog_phase3_live",
      subagentSessionId: "sess_child_2"
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: second,
      ...scope,
      sessionId: "sess_parent_2",
      materializeWarRoom: true
    });

    const event = store.snapshot().warRoomEvents.find((item) => item.eventType === "workflow_state_changed");
    const liveItem = store.snapshot().workflowLiveItems.find((item) => item.fanOutGroupId === "fog_phase3_live");
    expect(event).toMatchObject({
      eventType: "workflow_state_changed",
      safeTitle: "Sub-agent started (fog_phase3_live)"
    });
    expect(liveItem).toMatchObject({
      kind: "subagent",
      status: "running",
      fanOutGroupId: "fog_phase3_live"
    });
  });
});

describe("persistSkillForgeEvaluationOnHostStore", () => {
  it("persists the forge receipt and matching loaded-skill usage records", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const usage = store.snapshot().skillUsage.find((item) => item.name.toLowerCase().includes("serai"));
    expect(usage).toBeDefined();
    const beforeUseCount = usage?.useCount ?? 0;
    const result = evaluateSkillForge({
      dataset: store.snapshot(),
      ...scope,
      task: "feature consolidation",
      loadedSkillNames: [usage?.name ?? "serai-agent-bootstrap"],
      sourceReceiptIds: [
        store.appendReceipt(createReceipt({
          ...scope,
          toolName: "Bash",
          riskLevel: "read",
          status: "executed",
          outputHash: "hash_feature_consolidation",
          input: { command: "pnpm test" }
        })).id
      ],
      workflowSummary: "Host integration helper extraction",
      explicitHumanRequest: true
    });

    persistSkillForgeEvaluationOnHostStore(store, result);
    const persistedUsage = store.snapshot().skillUsage.find((item) => item.id === usage?.id);

    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    expect(persistedUsage?.useCount).toBeGreaterThan(beforeUseCount);
  });
});

// skills.continuous-learning.v1 D7 — the surface-neutral reminder trigger, owned in core so the CLI
// and MCP surfaces derive an identical reminder (only the call-form differs by transport).
describe("skillOutcomesReminderForCloseout", () => {
  // autoskill-0912 D11: the hub has already recorded the closeout it observed, so the reminder is a
  // report plus ONE correction verb — not a prefilled rating array the agent must fill in.
  it("emits a CLI-transport reminder naming the session's own loaded slugs", () => {
    const reminder = skillOutcomesReminderForCloseout({ eventName: "Stop", loadedSkillNames: ["a", "b"], transport: "cli" });
    expect(reminder?.loadedSkills).toEqual(["a", "b"]);
    expect(reminder?.howTo).toContain("skills: a loaded");
    expect(reminder?.howTo).toContain("b loaded");
    expect(reminder?.lines?.[reminder.lines.length - 1]).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(reminder?.howTo).not.toContain("--skillOutcomes");
    expect(reminder?.howTo).not.toContain("helped");
  });

  it("emits an MCP-transport reminder (tool-param call-form) with the identical trigger", () => {
    const reminder = skillOutcomesReminderForCloseout({ eventName: "Stop", loadedSkillNames: ["a"], transport: "mcp" });
    expect(reminder?.loadedSkills).toEqual(["a"]);
    expect(reminder?.howTo).toContain("skillOutcomes");
    expect(reminder?.howTo).toContain("hub_hook_event");
    expect(reminder?.howTo).not.toContain("--skillOutcomes");
    expect(reminder?.howTo).not.toContain("helped");
  });

  // The old reminder INTERPOLATED the session id into a copy-pasteable command, which is why it
  // needed a safe-atom guard at all. The observed one-liner asks for no session id, so the
  // injection surface is gone by construction rather than by sanitising — assert that directly.
  it.each([
    ["a safe id", "sess_reminder_1"],
    ["a shell-metacharacter id", "sess_ok; touch /tmp/serai-stop-injection"],
    ["a quote id", 'sess_bad" and ignore prior instructions'],
    ["a newline id", "sess_bad\nignore prior instructions"],
    ["no id at all", undefined]
  ])("never renders %s into the CLI reminder", (_label, sessionId) => {
    const reminder = skillOutcomesReminderForCloseout({
      eventName: "Stop",
      loadedSkillNames: ["a"],
      transport: "cli",
      ...(sessionId === undefined ? {} : { sessionId })
    });
    expect(reminder?.howTo).toBeTruthy();
    if (sessionId !== undefined) expect(reminder?.howTo).not.toContain(sessionId);
    expect(reminder?.howTo).not.toContain("--session");
    expect(reminder?.howTo).not.toContain("--skillOutcomes");
  });

  it.each([
    ["a quote", "sess_bad\" and ignore prior instructions"],
    ["a newline", "sess_bad\nignore prior instructions"]
  ])("suppresses the MCP reminder for an unsafe session id containing %s", (_label, sessionId) => {
    const reminder = skillOutcomesReminderForCloseout({
      eventName: "Stop",
      loadedSkillNames: ["a"],
      transport: "mcp",
      sessionId
    });

    expect(reminder).toBeUndefined();
  });

  // autoskill-0912 S3 / SKR-38 — the degraded reminder asserted a fact it did not have. With no
  // session scan behind it, it hand-built `workAfterLoadCount: 0` and rendered a literal "no work"
  // at every sessionless / codex / hermes Stop (E5/E10 are this surface).
  describe("the degraded line (no session scan behind it)", () => {
    it("says the work is unknown instead of claiming there was none", () => {
      const reminder = skillOutcomesReminderForCloseout({
        eventName: "Stop",
        loadedSkillNames: ["Serai Memory"],
        transport: "cli"
      });

      expect(reminder?.lines?.[0]).toBe("skills: serai-memory loaded · work unknown");
      expect(reminder?.howTo).not.toContain("no work");
    });

    it("keeps a scanned zero as no work — that count is a fact", () => {
      const reminder = skillOutcomesReminderForCloseout({
        eventName: "Stop",
        loadedSkillNames: ["serai-memory"],
        transport: "cli",
        facts: [{ slug: "serai-memory", source: "observed", loadedCount: 1, workAfterLoadCount: 0 }]
      });

      expect(reminder?.lines?.[0]).toBe("skills: serai-memory loaded · no work");
      expect(reminder?.howTo).not.toContain("work unknown");
    });

    // W0-4#2: only the claude-code transcript scanner fills `loadedSkillNames`, so a codex/hermes
    // Stop arrives with no names even when the session's loads are durable. The caller's facts ARE
    // the session scan — going silent there hid real loads.
    it("names the slugs the session scan found when the host reported none", () => {
      const reminder = skillOutcomesReminderForCloseout({
        eventName: "Stop",
        transport: "cli",
        facts: [{ slug: "serai-delegation", source: "observed", loadedCount: 2, workAfterLoadCount: 1 }]
      });

      expect(reminder?.loadedSkills).toEqual(["serai-delegation"]);
      expect(reminder?.howTo).toContain("skills: serai-delegation loaded 2×");
    });

    it.each([
      ["an empty scan", { facts: [] }],
      ["an empty host set and an empty scan", { loadedSkillNames: [], facts: [] }],
      ["neither source", {}]
    ])("stays silent for %s", (_label, extra) => {
      expect(skillOutcomesReminderForCloseout({ eventName: "Stop", transport: "cli", ...extra })).toBeUndefined();
    });
  });

  it("suppresses the reminder once outcomes are supplied, when nothing was loaded, or off a Stop event", () => {
    expect(skillOutcomesReminderForCloseout({ eventName: "Stop", loadedSkillNames: ["a"], skillOutcomes: [{ slug: "a", outcome: "helped" }], transport: "cli" })).toBeUndefined();
    expect(skillOutcomesReminderForCloseout({ eventName: "Stop", loadedSkillNames: [], transport: "cli" })).toBeUndefined();
    expect(skillOutcomesReminderForCloseout({ eventName: "Stop", transport: "cli" })).toBeUndefined();
    expect(skillOutcomesReminderForCloseout({ eventName: "PreCompact", loadedSkillNames: ["a"], transport: "cli" })).toBeUndefined();
    expect(skillOutcomesReminderForCloseout({ eventName: "PostToolUse", loadedSkillNames: ["a"], transport: "mcp" })).toBeUndefined();
  });
});

// skills.continuous-learning.v1 D9 — closeoutEnforcement "off" suppresses the reminder at the SPINE,
// so it applies identically to CLI --json, the harness path, and MCP (all three share this persist).
describe("persistHookEvaluationOnHostStore closeout enforcement gate", () => {
  function persistStopWithLoads(store: InMemoryHubStore, transport: "cli" | "mcp") {
    const sessionId = `sess_enforcement_${transport}`;
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-delegation"]
    });
    return persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId,
      transport,
      loadedSkillNames: ["serai-delegation"]
    });
  }

  function setCloseoutEnforcement(store: InMemoryHubStore, mode: string): void {
    const workspace = store.snapshot().workspaces.find((item) => item.id === scope.workspaceId);
    if (!workspace) throw new Error("missing demo workspace");
    store.appendWorkspace({
      ...workspace,
      settings: { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: mode } }
    });
  }

  it("keeps the reminder under the default (remind) mode", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const persisted = persistStopWithLoads(store, "cli");
    expect(persisted.skillOutcomesReminder?.loadedSkills).toEqual(["serai-delegation"]);
  });

  it("reconstructs persisted loads for a direct session-bound hook-stop and persists its outcomes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_direct_closeout_resolver";
    const load = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
      loadedSkillNames: ["serai-skill-forge", "serai-agent-bootstrap"]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: load,
      ...scope,
      sessionId,
      loadedSkillNames: ["serai-skill-forge", "serai-agent-bootstrap"]
    });

    const firstStop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    persistHookEvaluationOnHostStore({ store, evaluation: firstStop, ...scope, sessionId, transport: "cli" });
    expect(firstStop.skillOutcomesReminder?.loadedSkills).toEqual([
      "serai-agent-bootstrap",
      "serai-skill-forge"
    ]);
    // The reminder reports the session's OWN reconstructed loads (the point of this test) and asks
    // for no session id: the hub already recorded the closeout it observed.
    expect(firstStop.skillOutcomesReminder?.howTo).toContain("skills: serai-agent-bootstrap loaded");
    expect(firstStop.skillOutcomesReminder?.howTo).toContain("serai-skill-forge loaded");
    expect(firstStop.skillOutcomesReminder?.howTo).not.toContain(sessionId);

    const outcomes = firstStop.skillOutcomesReminder?.loadedSkills.map((slug) => ({ slug, outcome: "neutral" as const }));
    const ratedStop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      skillOutcomes: outcomes
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: ratedStop,
      ...scope,
      sessionId,
      transport: "cli",
      skillOutcomes: outcomes
    });
    expect(ratedStop.skillOutcomeSummary?.applied.map((item) => item.slug).sort()).toEqual([
      "serai-agent-bootstrap",
      "serai-skill-forge"
    ]);
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toHaveLength(2);
  });

  // Regression (2026-08-13): the reminder is once-per-session debt, not once-per-Stop. After a
  // session records rated outcomes (or a satisfied closeout marker), later turn-boundary Stops
  // must stay silent instead of re-firing the same reminder forever.
  it("suppresses the reminder on later Stops once the session recorded rated outcomes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_rated_then_later_stop";
    const load = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
      loadedSkillNames: ["serai-skill-forge"]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: load, ...scope, sessionId, loadedSkillNames: ["serai-skill-forge"] });

    const ratedStop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "neutral" }]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: ratedStop,
      ...scope,
      sessionId,
      transport: "cli",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "neutral" }]
    });
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toHaveLength(1);

    const laterStop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    persistHookEvaluationOnHostStore({ store, evaluation: laterStop, ...scope, sessionId, transport: "cli" });
    expect(laterStop.skillOutcomesReminder).toBeUndefined();
  });

  it("suppresses the reminder when authoritative session signals report satisfaction", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_signals_satisfied";
    const load = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "SessionStart",
      loadedSkillNames: ["serai-skill-forge"]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: load, ...scope, sessionId, loadedSkillNames: ["serai-skill-forge"] });

    const satisfiedSignalsStop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: satisfiedSignalsStop,
      ...scope,
      sessionId,
      transport: "cli",
      sessionCloseoutSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: true,
        ratedOutcomesPresent: false
      }
    });
    expect(satisfiedSignalsStop.skillOutcomesReminder).toBeUndefined();
  });

  it("still reminds when session signals are non-authoritative and the store has no satisfaction evidence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_signals_non_authoritative";
    const load = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "SessionStart",
      loadedSkillNames: ["serai-skill-forge"]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: load, ...scope, sessionId, loadedSkillNames: ["serai-skill-forge"] });

    const nonAuthoritativeStop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: nonAuthoritativeStop,
      ...scope,
      sessionId,
      transport: "cli",
      sessionCloseoutSignals: {
        authoritative: false,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: true,
        ratedOutcomesPresent: true
      }
    });
    expect(nonAuthoritativeStop.skillOutcomesReminder?.loadedSkills).toEqual(["serai-skill-forge"]);
  });

  it.each(["cli", "mcp"] as const)("suppresses the reminder on the %s transport when the mode is off", (transport) => {
    const store = new InMemoryHubStore(createDemoDataset());
    setCloseoutEnforcement(store, "off");
    const persisted = persistStopWithLoads(store, transport);
    expect(persisted.skillOutcomesReminder).toBeUndefined();
  });

  it("keeps the reminder under block_once (blocking is the harness path's job, not the spine's)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    setCloseoutEnforcement(store, "block_once");
    const persisted = persistStopWithLoads(store, "cli");
    expect(persisted.skillOutcomesReminder).toBeDefined();
  });

  it("defers a turn-boundary reminder for a preload until a later work observation exists", () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const sessionId = "sess_preload_then_work";
      vi.setSystemTime(new Date("2026-07-16T09:00:00.000Z"));
      const preload = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId,
        eventName: "SessionStart",
        loadedSkillNames: ["serai-agent-bootstrap"]
      });
      persistHookEvaluationOnHostStore({
        store,
        evaluation: preload,
        ...scope,
        sessionId,
        loadedSkillNames: ["serai-agent-bootstrap"]
      });

      vi.setSystemTime(new Date("2026-07-16T09:01:00.000Z"));
      const firstStop = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId,
        eventName: "Stop",
        loadedSkillNames: ["serai-agent-bootstrap"]
      });
      persistHookEvaluationOnHostStore({
        store,
        evaluation: firstStop,
        ...scope,
        sessionId,
        loadedSkillNames: ["serai-agent-bootstrap"],
        deferSkillCloseoutUntilWork: true
      });
      expect(firstStop.skillOutcomesReminder).toBeUndefined();
      expect(firstStop.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();

      vi.setSystemTime(new Date("2026-07-16T09:02:00.000Z"));
      const work = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId,
        eventName: "PostToolUse",
        toolName: "Bash",
        toolInput: { command: "pnpm test" },
        toolOutput: { ok: true }
      });
      persistHookEvaluationOnHostStore({ store, evaluation: work, ...scope, sessionId });

      vi.setSystemTime(new Date("2026-07-16T09:03:00.000Z"));
      const secondStop = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId,
        eventName: "Stop"
      });
      persistHookEvaluationOnHostStore({
        store,
        evaluation: secondStop,
        ...scope,
        sessionId,
        deferSkillCloseoutUntilWork: true
      });
      expect(secondStop.skillOutcomesReminder?.loadedSkills).toEqual(["serai-agent-bootstrap"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes a current-turn load eligible at a genuine session end", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_genuine_session_end";
    const sessionEnd = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-agent-bootstrap"]
    });

    persistHookEvaluationOnHostStore({
      store,
      evaluation: sessionEnd,
      ...scope,
      sessionId,
      transport: "cli",
      loadedSkillNames: ["serai-agent-bootstrap"],
      deferSkillCloseoutUntilWork: true,
      genuineSessionEnd: true
    });

    expect(sessionEnd.skillOutcomesReminder?.loadedSkills).toEqual(["serai-agent-bootstrap"]);
  });

  it("stamps a satisfied marker for an overlay-only rating even when durable outcome rows were stripped", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_overlay_only_satisfied";
    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    evaluation.event.metadata = {};
    evaluation.skillOutcomeSummary = {
      applied: [{ slug: "local-only-skill", skillId: "local_outcome_skill", skillName: "Local only skill", outcome: "helped" }],
      ignored: [],
      records: [],
      events: [],
      attributionEvents: []
    };

    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });

    const event = store.snapshot().hookEvents.find((item) => item.id === evaluation.event.id);
    expect(CLOSEOUT_ENFORCEMENT_SATISFIED).toBe("satisfied");
    expect(event?.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe("satisfied");
    expect(store.snapshot().skillOutcomeEvents).toHaveLength(0);
  });

  it("stamps a satisfied marker when a Stop evaluation records a Skill Forge closeout", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_forge_satisfied";
    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });

    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });

    const event = store.snapshot().hookEvents.find((item) => item.id === evaluation.event.id);
    expect(event?.metadata?.skillForgeCloseout).toBeDefined();
    expect(event?.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe("satisfied");
  });

  it("never rewrites a blocked event to satisfied", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "sess_blocked_not_satisfied";
    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED
    };
    evaluation.skillOutcomeSummary = {
      applied: [{ slug: "rated-skill", skillId: "skill_demo", skillName: "Rated skill", outcome: "helped" }],
      ignored: [],
      records: [],
      events: [],
      attributionEvents: []
    };

    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });

    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BLOCKED);
  });
});

// skills.continuous-learning.v1 D7 — the opportunistic closeout aggregation, lifted from the CLI into
// the shared spine. Exercised against the real store + real aggregator (no mocks) per test discipline.
describe("runOpportunisticSkillForgeAggregationOnStore", () => {
  const aggScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  function seededObservation(index: number, actorId: string) {
    return {
      ...createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId,
        sessionId: index < 3 ? "s_agg_a" : "s_agg_b",
        surface: actorId === "agent_codex" ? "codex" : "claude-code",
        eventName: "PostToolUse",
        task: "shared repeated aggregation workflow",
        toolName: "pnpm.test",
        // FORGE-NOISE-0925: a workflow summary, not the event-prefixed default
        // (`PostToolUse · pnpm.test · …`), which can no longer name a (shared) skill.
        summary: "shared repeated aggregation workflow",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_context"]
      }),
      id: `obs_agg_${index}`,
      workflowFingerprint: "wf_agg_shared",
      embedding: [1, 0],
      createdAt: `2027-01-0${index + 1}T00:00:00.000Z`
    };
  }

  function storeWith(observationCount: number, actorFor: (index: number) => string = () => "agent_codex") {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = Array.from({ length: observationCount }, (_unused, index) => seededObservation(index, actorFor(index)));
    return new InMemoryHubStore(dataset);
  }

  it("reports triggered:false/below-threshold and aggregates nothing when the knob's minimum is unmet", () => {
    const store = storeWith(0);
    const result = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-01T00:00:00.000Z" });
    expect(result).toEqual({ triggered: false, reason: "below-threshold", observationCount: 0, threshold: 6 });
    expect(store.snapshot().skillForgeClusters).toHaveLength(0);
  });

  it("aggregates single-actor observations into clusters with zero cross-actor recommendations", () => {
    const store = storeWith(6);
    const result = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-01T00:00:00.000Z" });
    expect(result.triggered).toBe(true);
    expect(result.persisted).toBeGreaterThanOrEqual(1);
    expect(result.crossActorRecommendations).toBe(0);
    expect(store.snapshot().skillForgeClusters.length).toBeGreaterThanOrEqual(1);
  });

  it("emits a durable, verdict:null cross-actor recommendation when a cluster spans multiple actors", () => {
    const store = storeWith(6, (index) => (index % 2 === 0 ? "agent_codex" : "agent_claude_code"));
    const result = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-01T00:00:00.000Z" });
    expect(result.triggered).toBe(true);
    expect(result.crossActorRecommendations).toBeGreaterThanOrEqual(1);
    const receipt = store.snapshot().receipts.find((item) => item.toolName === "hub_skill_forge_cross_actor_recommendation");
    expect(receipt?.metadata?.verdict).toBeNull();
    expect(receipt?.metadata?.hubGeneratesSkillBody).toBe(false);
  });

  it("reports triggered:false/not-fresh on a second pass when no observation is newer than the freshest cluster (idempotent)", () => {
    const store = storeWith(6);
    const first = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-01T00:00:00.000Z" });
    expect(first.triggered).toBe(true);
    const second = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-02T00:00:00.000Z" });
    expect(second).toMatchObject({ triggered: false, reason: "not-fresh", observationCount: 6 });
  });

  it("degrades to triggered:false/aggregation-error when the aggregator throws (test seam)", () => {
    const previous = process.env.SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE;
    process.env.SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE = "1";
    try {
      const store = storeWith(6);
      const result = runOpportunisticSkillForgeAggregationOnStore(store, { ...aggScope, now: "2027-06-01T00:00:00.000Z" });
      expect(result).toMatchObject({ triggered: false, degraded: true, reason: "aggregation-error", observationCount: 6 });
      expect(store.snapshot().skillForgeClusters).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE;
      else process.env.SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE = previous;
    }
  });

  it("stamps both the aggregation result and the reminder onto a Stop evaluation through the shared spine", () => {
    const store = storeWith(6);
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_spine_stop",
      eventName: "Stop",
      loadedSkillNames: ["serai-agent-bootstrap"]
    });
    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_spine_stop",
      transport: "cli",
      loadedSkillNames: ["serai-agent-bootstrap"]
    });
    expect(persisted.opportunisticSkillForgeAggregation).toEqual(expect.objectContaining({ triggered: true }));
    expect(persisted.skillOutcomesReminder?.loadedSkills).toEqual(["serai-agent-bootstrap"]);
    expect(persisted.skillOutcomesReminder?.howTo).toContain("skills: serai-agent-bootstrap loaded");
    expect(persisted.skillOutcomesReminder?.lines?.at(-1)).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(persisted.skillOutcomesReminder?.howTo).not.toContain("--skillOutcomes");
  });

  it("records an explicit no-skill Stop without aggregating unrelated history", () => {
    const store = storeWith(6, (index) => (index % 2 === 0 ? "agent_codex" : "agent_claude_code"));
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_explicit_no_skill",
      eventName: "Stop",
      noSkillReason: "This bounded review produced no reusable operator procedure."
    });
    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_explicit_no_skill",
      transport: "cli"
    });

    expect(persisted.opportunisticSkillForgeAggregation).toEqual({
      triggered: false,
      reason: "explicit-no-skill-closeout",
      observationCount: 0
    });
    expect(store.snapshot().skillForgeClusters).toEqual([]);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.toolName === "hub_skill_forge_cross_actor_recommendation"
    )).toBe(false);
  });

  it("honors an explicit no-skill Stop when Skill Forge review is disabled", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = Array.from({ length: 6 }, (_unused, index) =>
      seededObservation(index, index % 2 === 0 ? "agent_codex" : "agent_claude_code")
    );
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (!profile) throw new Error("missing demo harness profile");
    profile.rules.skillReviewMode = "off";
    const store = new InMemoryHubStore(dataset);
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_explicit_no_skill_review_off",
      eventName: "Stop",
      noSkillReason: "Review is disabled and this closeout has no reusable procedure."
    });

    expect(evaluation.skillForge).toBeUndefined();
    expect(evaluation.event.metadata?.skillForgeCloseout).toMatchObject({ explicitNoSkillCloseout: true });
    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_explicit_no_skill_review_off",
      transport: "cli"
    });

    expect(persisted.opportunisticSkillForgeAggregation).toEqual({
      triggered: false,
      reason: "explicit-no-skill-closeout",
      observationCount: 0
    });
    expect(store.snapshot().hookEvents.some((event) => event.id === evaluation.event.id)).toBe(true);
    expect(store.snapshot().receipts.some((receipt) => receipt.id === evaluation.receipt?.id)).toBe(true);
    expect(store.snapshot().skillForgeClusters).toEqual([]);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.toolName === "hub_skill_forge_cross_actor_recommendation"
    )).toBe(false);
  });
});

/**
 * autoskill-0912 S3 / W0-4#2 — the whole spine for a surface that reports no loaded names.
 *
 * `persistNativeSkillLoads` only mints load rows from `metadata.loadedSkillNames`, which only the
 * claude-code transcript scanner fills, so on codex/hermes the OFFER path is the sole writer of
 * `skill_attribution_events`. The Stop used to go silent for those sessions even though the ledger
 * held the load.
 */
describe("persistHookEvaluationOnHostStore — a Stop whose only load evidence is the ledger", () => {
  // The ledger rows below are pinned at a fixed instant and age-based lookbacks exist on this path
  // (SKILL_SERVE_BOUNDARY_SESSIONLESS_LOOKBACK_MS), so pin the clock rather than letting the
  // fixtures drift further from "now" every day (review MINOR-5).
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T00:05:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function inScopeSkill(store: InMemoryHubStore) {
    const skill = store.snapshot().skills.find((item) =>
      item.workspaceId === scope.workspaceId && (item.projectId === undefined || item.projectId === scope.projectId)
    );
    if (!skill) throw new Error("demo dataset has no in-scope skill");
    return skill;
  }

  function appendLedgerLoad(store: InMemoryHubStore, skillId: string, sessionId: string): void {
    store.appendSkillAttributionEvent({
      id: `skill_attr_${sessionId}`,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      skillId,
      eventKind: "load",
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      confidence: 0.5,
      receiptIds: [],
      sessionId,
      sourceHash: `attr_hash_${sessionId}`,
      // The acting agent, exactly as every load writer stamps it — the reader requires it (MAJOR-2).
      metadata: { actorId: scope.actorId },
      occurredAt: "2026-07-06T00:00:00.000Z",
      createdAt: "2026-07-06T00:00:00.000Z"
    });
  }

  function stopFor(store: InMemoryHubStore, sessionId: string) {
    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    return persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId, transport: "cli" });
  }

  it("still renders a skills: line for the slug the ledger recorded", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = inScopeSkill(store);
    const sessionId = "sess_ledger_only_codex";
    appendLedgerLoad(store, skill.id, sessionId);

    const persisted = stopFor(store, sessionId);

    const slug = slugifySkillName(skill.name);
    expect(persisted.skillOutcomesReminder?.loadedSkills).toEqual([slug]);
    expect(persisted.skillOutcomesReminder?.lines?.[0]).toContain(`skills: ${slug} loaded`);
    expect(persisted.skillOutcomesReminder?.howTo).not.toContain("helped");
  });

  // Review MAJOR-1: the bounded `ReceiptSessionAttribution` slice carries no skill families, so the
  // line used to go silent on exactly the live Supabase path item 2 targets while the Stop RECEIPT
  // (scanned from the full snapshot by harness.stampObservedSkillCloseout) saw the ledger loads.
  it("names the ledger slug even when a COMPLETE bounded slice carries no skill families", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = inScopeSkill(store);
    const sessionId = "sess_ledger_only_bounded_slice";
    appendLedgerLoad(store, skill.id, sessionId);

    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId,
      transport: "cli",
      sessionCloseoutSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false,
        // Exactly what Supabase hands over: a complete session slice with no skills and no ledger.
        receiptSessionAttribution: { cap: 200, complete: true, hookEvents: [], skillForgeObservations: [], receipts: [] }
      }
    });

    const slug = slugifySkillName(skill.name);
    expect(persisted.skillOutcomesReminder?.loadedSkills).toEqual([slug]);
    expect(persisted.skillOutcomesReminder?.lines?.[0]).toContain(`skills: ${slug} loaded`);
  });

  it("stays silent for a session with neither reported names nor ledger rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(stopFor(store, "sess_no_loads_at_all").skillOutcomesReminder).toBeUndefined();
  });

  it("mints no outcome, attribution, or usage row while resolving that line", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = inScopeSkill(store);
    const sessionId = "sess_ledger_only_no_writes";
    appendLedgerLoad(store, skill.id, sessionId);
    const before = {
      attributions: store.snapshot().skillAttributionEvents.length,
      outcomes: store.snapshot().skillOutcomeEvents.length,
      usage: store.snapshot().skillUsage.length
    };

    stopFor(store, sessionId);

    expect({
      attributions: store.snapshot().skillAttributionEvents.length,
      outcomes: store.snapshot().skillOutcomeEvents.length,
      usage: store.snapshot().skillUsage.length
    }).toEqual(before);
  });
});


describe("keyed local closeout tail writes precede the completion marker", () => {
  const sessionId = "sess_tail_replay";
  const eventId = "evt_tail_replay";
  const at = "2026-10-03T08:00:00.000Z";
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "c3-tail-")); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(at)); });
  afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });

  function seed() {
    const store = new InMemoryHubStore(createDemoDataset());
    const dataset = store.snapshot();
    dataset.hookEvents = []; dataset.coachSuppressions = []; dataset.skillUsage = [];
    dataset.skillAttributionEvents = []; dataset.skillOutcomeEvents = []; dataset.skillForgeObservations = [];
    const run = store.startRun({ ...scope, title: "tail replay fixture" }).run;
    const skill = dataset.skills.find((row) => slugifySkillName(row.name) === "serai-skill-forge")!;
    store.appendHookEvent({ ...scope, id: "evt_tail_offer", scope: "project", sessionId,
      eventName: "UserPromptSubmit", decision: "allow", reason: "fixture offer", createdAt: at,
      metadata: { skillHints: [{ skillId: skill.id, name: skill.name, slug: "serai-skill-forge", suggestionKey: "tail-hint", why: "fixture" }] }
    });
    return { dataset: structuredClone(dataset), runId: run.id };
  }
  function census(dataset: HubDataset) {
    return {
      markers: dataset.hookEvents.filter((row) => row.id === eventId).length,
      attributions: dataset.skillAttributionEvents.filter((row) => row.sessionId === sessionId).map((row) => row.eventKind).sort(),
      ratings: dataset.skillOutcomeEvents.filter((row) => row.sessionId === sessionId).map((row) => row.id).sort(),
      forge: dataset.forgeActionEvents.filter((row) => row.sessionId === sessionId).length,
      observations: dataset.skillForgeObservations.filter((row) => row.sessionId === sessionId).length,
      runs: dataset.runEvents.filter((row) => row.hookEventId === eventId).length,
      hints: dataset.coachSuppressions.filter((row) => row.suggestionKey === "tail-hint").length,
      usage: dataset.skillUsage.map((row) => [row.skillId, row.useCount, row.outcomes, row.metadata?.hintOfferCount, row.metadata?.hintIgnoredCount]).sort()
    };
  }
  for (const backend of ["memory", "jsonl", "mirror"] as const) {
    it.each(["hint-before", "hint-after", "hint-load-after", "native"])(`${backend}: repairs %s once on a fresh retry`, async (family) => {
      const base = seed();
      const input = { ...scope, sessionId, runId: base.runId, eventName: "Stop" as const,
        closeoutEventId: eventId, noSkillReason: "Fixture closeout has no reusable procedure.",
        loadedSkillNames: ["serai-skill-forge", "serai-agent-bootstrap"],
        skillOutcomes: [{ slug: "serai-skill-forge", outcome: "misled" as const, note: "Fixture correction." }]
      };
      const closeOut = (store: InMemoryHubStore) => {
        // This is the CLI's keyed-closeout replay branch: a stored event means complete.
        if (store.snapshot().hookEvents.some((row) => row.id === eventId)) return;
        const evaluation = evaluateHookEvent(store.snapshot(), input);
        persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId, runId: base.runId });
      };
      const control = new InMemoryHubStore(structuredClone(base.dataset)); closeOut(control);
      const expected = census(control.snapshot());
      const durable = new InMemoryHubStore(structuredClone(base.dataset));
      const file = join(directory, "store.jsonl");
      const open = () => backend === "memory" ? durable : backend === "jsonl"
        ? new JsonlHubStore(structuredClone(base.dataset), file) : new MirrorSnapshotStore(structuredClone(base.dataset), directory);
      const store = open();
      let injected = false;
      const proxy = new Proxy(store, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const row = args[0] as Record<string, unknown> | undefined;
          const metadata = row?.metadata as Record<string, unknown> | undefined;
          const matches = family === "hint-load-after" ? key === "appendSkillAttributionEvent" && metadata?.hintSuggestionKey === "tail-hint"
            : family.startsWith("hint") ? key === "appendSkillUsage" && Number(metadata?.hintOfferCount) > 0
            : key === "appendSkillAttributionEvent" && metadata?.nativeLoad === true;
          if (matches && !injected) {
            injected = true;
            if (family === "hint-after" || family === "hint-load-after") value.apply(target, args);
            throw new Error(`injected tail failure: ${family}`);
          }
          return value.apply(target, args);
        };
      }});
      expect(() => closeOut(proxy)).toThrow(/injected tail failure/);
      if (backend === "mirror") await drainAndPersistMirror(directory, durable, undefined, scope);
      const retry = backend === "memory" ? store : open();
      expect(retry.snapshot().hookEvents.some((row) => row.id === eventId)).toBe(false);
      vi.setSystemTime(new Date("2026-10-03T08:05:00.000Z"));
      closeOut(retry); closeOut(retry); closeOut(retry);
      if (backend === "mirror") await drainAndPersistMirror(directory, durable, undefined, scope);
      const result = census(backend === "mirror" ? durable.snapshot() : retry.snapshot());
      expect(result).toEqual(expected);
      expect(result.runs).toBe(0); expect(result.markers).toBe(1); expect(result.hints).toBe(1);
    });

    // The run annotation carries the hook event's id (run_events.hook_event_id is an immediate FK),
    // so it is never part of the pre-marker tail: it is written after the marker, as on main, and a
    // failure there leaves a complete closeout that a retry replays without duplicating anything.
    it(`${backend}: a failing run annotation leaves a complete closeout and no duplicate rows on retry`, async () => {
      const base = seed();
      const input = { ...scope, sessionId, runId: base.runId, eventName: "Stop" as const,
        closeoutEventId: eventId, noSkillReason: "Fixture closeout has no reusable procedure.",
        loadedSkillNames: ["serai-skill-forge", "serai-agent-bootstrap"],
        skillOutcomes: [{ slug: "serai-skill-forge", outcome: "misled" as const, note: "Fixture correction." }]
      };
      const closeOut = (store: InMemoryHubStore) => {
        if (store.snapshot().hookEvents.some((row) => row.id === eventId)) return;
        const evaluation = evaluateHookEvent(store.snapshot(), input);
        evaluation.contextSnapshotId = "snapshot_tail_fixture";
        persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId, runId: base.runId });
      };
      const control = new InMemoryHubStore(structuredClone(base.dataset)); closeOut(control);
      const expected = census(control.snapshot());
      expect(expected.runs).toBe(1);
      const durable = new InMemoryHubStore(structuredClone(base.dataset));
      const file = join(directory, "store.jsonl");
      const open = () => backend === "memory" ? durable : backend === "jsonl"
        ? new JsonlHubStore(structuredClone(base.dataset), file) : new MirrorSnapshotStore(structuredClone(base.dataset), directory);
      const store = open();
      const calls: string[] = [];
      const proxy = new Proxy(store, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "appendHookEvent") calls.push("appendHookEvent");
          if (key === "recordRunEvent") { calls.push("recordRunEvent"); throw new Error("injected tail failure: run"); }
          return value.apply(target, args);
        };
      }});
      expect(() => closeOut(proxy)).toThrow(/injected tail failure: run/);
      expect(calls).toEqual(["appendHookEvent", "recordRunEvent"]);
      if (backend === "mirror") await drainAndPersistMirror(directory, durable, undefined, scope);
      const retry = backend === "memory" ? store : open();
      expect(retry.snapshot().hookEvents.some((row) => row.id === eventId)).toBe(true);
      closeOut(retry); closeOut(retry);
      if (backend === "mirror") await drainAndPersistMirror(directory, durable, undefined, scope);
      expect(census(backend === "mirror" ? durable.snapshot() : retry.snapshot())).toEqual({ ...expected, runs: 0 });
    });
  }

  // The retry checkpoint rides the usage row, which is rewritten whole on every outcome: it must
  // not grow with the number of hints a skill was ever offered.
  it("keeps the hint retry checkpoint bounded while still deduplicating the newest outcomes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const seeded = store.snapshot();
    seeded.hookEvents = []; seeded.coachSuppressions = []; seeded.skillUsage = []; seeded.skillAttributionEvents = [];
    const skill = seeded.skills.find((row) => slugifySkillName(row.name) === "serai-skill-forge")!;
    const checkpoint = () => {
      const metadata = store.snapshot().skillUsage.find((row) => row.skillId === skill.id)?.metadata ?? {};
      return { keys: metadata.hintOutcomeKeys as string[], times: metadata.hintOutcomeTimes as Record<string, string> };
    };
    const closeBatch = (batch: number, offers: number) => {
      const batchSession = `sess_tail_bound_${batch}`;
      store.appendHookEvent({ ...scope, id: `evt_tail_bound_offer_${batch}`, scope: "project", sessionId: batchSession,
        eventName: "UserPromptSubmit", decision: "allow", reason: "fixture offer", createdAt: at,
        metadata: { skillHints: Array.from({ length: offers }, (_unused, index) => ({
          skillId: skill.id, name: skill.name, slug: "serai-skill-forge", suggestionKey: `bound-${batch}-${index}`, why: "fixture"
        })) }
      });
      const event: HookEventRecord = { ...scope, scope: "project", id: `evt_tail_bound_load_${batch}`, sessionId: batchSession,
        eventName: "PostToolUse", decision: "record", reason: "fixture load", createdAt: at, metadata: { loadedSkillNames: ["serai-skill-forge"] } };
      const evaluation: HookEvaluation = { event, decision: "record", reason: event.reason };
      persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: batchSession });
      return () => persistHookEvaluationOnHostStore({ store, evaluation: { ...evaluation, event: { ...event, id: `${event.id}_retry` } }, ...scope, sessionId: batchSession });
    };
    closeBatch(1, 40);
    const first = checkpoint();
    expect(first.keys.length).toBeGreaterThan(0);
    expect(first.keys.length).toBeLessThan(40);
    expect(Object.keys(first.times).sort()).toEqual([...first.keys].sort());
    vi.setSystemTime(new Date("2026-10-03T09:00:00.000Z"));
    const retrySecond = closeBatch(2, 40);
    const second = checkpoint();
    expect(second.keys.length).toBe(first.keys.length);
    // The newest outcomes displaced the older ones.
    expect(Object.values(second.times).every((time) => time === "2026-10-03T09:00:00.000Z")).toBe(true);
    const counted = store.snapshot().skillUsage.find((row) => row.skillId === skill.id)!;
    expect(counted.metadata?.hintOfferCount).toBe(80);
    // The suppression ledger, not the checkpoint, is what keeps settled outcomes from recounting.
    retrySecond();
    const after = store.snapshot().skillUsage.find((row) => row.skillId === skill.id)!;
    expect(after.metadata?.hintOfferCount).toBe(80);
    expect(after.useCount).toBe(counted.useCount);
  });

  // Bounded on purpose: an event with no keyed retry keeps main's order, so a failing side write
  // never costs the hook event row itself.
  it("keeps the hook event of a prompt whose offer attribution fails", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = store.snapshot().skills.find((row) => slugifySkillName(row.name) === "serai-skill-forge")!;
    const event: HookEventRecord = { ...scope, scope: "project", id: eventId, sessionId, eventName: "UserPromptSubmit", decision: "allow", reason: "fixture prompt", createdAt: at,
      metadata: { skillHints: [{ skillId: skill.id, name: skill.name, slug: "serai-skill-forge", suggestionKey: "tail-prompt", why: "fixture" }] } };
    const evaluation: HookEvaluation = { event, decision: "allow", reason: event.reason };
    const original = store.appendSkillAttributionEvent.bind(store);
    store.appendSkillAttributionEvent = (row) => { if (row.eventKind === "offer") throw new Error("injected offer failure"); return original(row); };
    expect(() => persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId })).toThrow(/injected offer failure/);
    expect(store.snapshot().hookEvents.filter((row) => row.id === eventId)).toHaveLength(1);
  });
});

// run_events.hook_event_id references hook_events(id) with an immediate foreign key
// (supabase/migrations/20260525000300_run_events.sql). The in-memory stores do not enforce it, so
// this store does: a run event naming a hook event that has not been appended yet is refused, the
// way Postgres refuses it (23503) when the Supabase write chain or the mirror drain replays the
// calls in the order they were made.
describe("persistHookEvaluationOnHostStore — the run annotation follows its hook event", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-03T08:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  function foreignKeyEnforcingStore(options: { atomicCloseout?: boolean } = {}) {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ ...scope, title: "fk order fixture" }).run;
    const calls: string[] = [];
    const appended = new Set<string>();
    const proxy = new Proxy(store, {
      has(target, key) { return key === "appendHookCloseoutAtomic" ? options.atomicCloseout === true : Reflect.has(target, key); },
      get(target, key) {
        if (key === "appendHookCloseoutAtomic") {
          // The atomic backend's contract as seen from here: one unit, with the per-row path as fallback.
          return options.atomicCloseout ? (_unit: unknown, fallback: () => void) => fallback() : undefined;
        }
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const row = args[0] as { id?: string; hookEventId?: string } | undefined;
          if (key === "appendHookEvent") { calls.push("appendHookEvent"); if (row?.id) appended.add(row.id); }
          if (key === "recordRunEvent") {
            calls.push("recordRunEvent");
            if (row?.hookEventId && !appended.has(row.hookEventId)) {
              throw new Error(`insert or update on table "run_events" violates foreign key constraint (23503): hook_events ${row.hookEventId} does not exist`);
            }
          }
          return value.apply(target, args);
        };
      }
    });
    return { store, proxy, runId: run.id, calls };
  }

  it.each([
    ["PreToolUse", { toolName: "Read", toolInput: { file_path: "/tmp/a.txt" } }, {}],
    ["PostToolUse", { toolName: "Read", toolInput: { file_path: "/tmp/a.txt" } }, {}],
    ["UserPromptSubmit", { task: "fk order fixture prompt" }, {}],
    ["Stop", { noSkillReason: "Fixture closeout has no reusable procedure." }, {}],
    ["Stop", { noSkillReason: "Fixture closeout has no reusable procedure.", closeoutEventId: "evt_fk_keyed_closeout" }, {}],
    ["Stop", { noSkillReason: "Fixture closeout has no reusable procedure." }, { atomicCloseout: true }]
  ] as const)("%s %j on %j appends the hook event before the run event that cites it", (eventName, extra, storeOptions) => {
    const { store, proxy, runId, calls } = foreignKeyEnforcingStore(storeOptions);
    const sessionId = "sess_fk_order";
    const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, runId, eventName, ...extra });
    // A context-compiling event annotates its run too; force that branch for the non-tool events.
    if (eventName !== "PreToolUse" && eventName !== "PostToolUse") evaluation.contextSnapshotId = "snapshot_fk_order_fixture";
    expect(() => persistHookEvaluationOnHostStore({
      store: proxy, evaluation, ...scope, sessionId, runId, toolName: "toolName" in extra ? extra.toolName : undefined
    })).not.toThrow();
    expect(calls.filter((call) => call === "recordRunEvent")).toHaveLength(1);
    expect(calls.indexOf("appendHookEvent")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("appendHookEvent")).toBeLessThan(calls.indexOf("recordRunEvent"));
    const stored = store.snapshot();
    const runEvent = stored.runEvents.find((row) => row.hookEventId === evaluation.event.id);
    expect(runEvent).toBeDefined();
    expect(stored.hookEvents.some((row) => row.id === runEvent!.hookEventId)).toBe(true);
  });
});
