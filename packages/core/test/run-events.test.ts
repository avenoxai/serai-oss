import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { listRunEventsFromDataset, listRunsFromDataset, runEventKinds } from "../src/run-events.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";

describe("run event spine", () => {
  it("starts a run with exactly one RunStarted event at sequence 1", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      title: "Batch 13",
      task: "Implement run spine"
    });

    expect(result.run.lastSequence).toBe(1);
    expect(result.event).toMatchObject({
      runId: result.run.id,
      sequence: 1,
      eventType: "RunStarted",
      status: "running"
    });
    expect(store.snapshot().runEvents.filter((event) => event.runId === result.run.id)).toHaveLength(1);
  });

  it("deduplicates start and event writes by idempotency key without burning sequence numbers", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      idempotencyKey: "run-b13"
    });
    const duplicateStart = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      idempotencyKey: "run-b13"
    });

    const firstEvent = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: first.run.id,
      eventType: "ContextCompiled",
      idempotencyKey: "ctx-1",
      safePayload: { contextSnapshotId: "snap_1" }
    });
    const duplicateEvent = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: first.run.id,
      eventType: "ContextCompiled",
      idempotencyKey: "ctx-1",
      safePayload: { contextSnapshotId: "snap_1" }
    });

    expect(duplicateStart.run.id).toBe(first.run.id);
    expect(duplicateStart.event.id).toBe(first.event.id);
    expect(firstEvent.id).toBe(duplicateEvent.id);
    expect(firstEvent.sequence).toBe(2);
    expect(store.snapshot().runEvents.filter((event) => event.runId === first.run.id)).toHaveLength(2);
    expect(store.snapshot().runs.find((run) => run.id === first.run.id)?.lastSequence).toBe(2);
  });

  it("keeps run event lists scoped to the requested project", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(store.listRunEvents({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id })).toHaveLength(1);
    expect(store.listRunEvents({ workspaceId: "ws_demo", projectId: "proj_avenoxos", runId: run.run.id })).toHaveLength(0);
    expect(() =>
      store.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        runId: run.run.id,
        eventType: "ToolRequested"
      })
    ).toThrow(/not found in scope/);
  });

  it("does not treat projectless run-event scope as a wildcard for project runs", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const projectRun = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_projectless_scope_regression",
      idempotencyKey: "project-run"
    });
    const globalRun = store.startRun({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_projectless_scope_regression",
      idempotencyKey: "global-run"
    });

    expect(() =>
      store.recordRunEvent({
        workspaceId: "ws_demo",
        runId: projectRun.run.id,
        eventType: "ToolRequested"
      })
    ).toThrow(/not found in scope/);

    const globalRuns = listRunsFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      sessionId: "session_projectless_scope_regression"
    }).map((run) => run.id);
    const globalEvents = listRunEventsFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      sessionId: "session_projectless_scope_regression"
    }).map((event) => event.runId);
    expect(globalRuns).toContain(globalRun.run.id);
    expect(globalRuns).not.toContain(projectRun.run.id);
    expect(globalEvents).toEqual([globalRun.run.id]);
  });

  it("redacts secret-bearing safe payload fields recursively", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      safeSummary: {
        visible: "ok",
        apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
        nested: { token: "secret", label: "kept" }
      }
    });
    const event = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "ToolRequested",
      safePayload: {
        toolName: "github.push_branch",
        toolInput: { branch: "main" },
        nested: [{ password: "pw" }, { label: "kept" }]
      }
    });

    expect(run.run.safeSummary).toEqual({ visible: "ok", nested: { label: "kept" } });
    expect(event.safePayload).toEqual({ toolName: "github.push_branch", nested: [{}, { label: "kept" }] });
  });

  it("redacts secret-bearing display strings before storing runs and timeline events", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const token = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const rawBlob = JSON.stringify({
      authorization: `Bearer ${token}`,
      input: { token },
      body: "x".repeat(140)
    });

    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      title: `deploy with ${token}`,
      task: rawBlob
    });
    store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "ToolRequested",
      title: `request ${token}`,
      safePayload: {
        rawOutput: rawBlob,
        label: `kept but ${token} redacted`
      }
    });

    const persisted = store.snapshot();
    const persistedRun = persisted.runs.find((item) => item.id === run.run.id);
    const persistedEvents = persisted.runEvents.filter((item) => item.runId === run.run.id);
    const timeline = store.getRunTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id });

    for (const value of [persistedRun, persistedEvents, timeline]) {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(rawBlob);
    }
    expect(persistedRun?.title).toMatch(/redacted/i);
    expect(persistedRun?.task).toBe("[redacted:structured-payload]");
    for (const title of timeline.items.map((item) => item.title)) {
      expect(title).toMatch(/redacted/i);
      expect(title).not.toContain(token);
    }
  });

  it("redacts secret-bearing run metadata when completing a run", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      metadata: {
        retained: "ok",
        nested: { token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
      }
    });

    const finished = store.finishRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      metadata: {
        completion: "done",
        note: "used sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx during finalization"
      }
    });

    expect(finished.run.metadata).toEqual({
      retained: "ok",
      nested: { token: "[REDACTED:openai-key]" },
      completion: "done",
      note: "used [REDACTED:openai-key] during finalization"
    });
  });

  it("replays runs and run events from the JSONL store", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-run-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const run = first.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        title: "Replay run"
      });
      first.finishRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: run.run.id,
        summary: "done"
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const timeline = second.getRunTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id });

      expect(timeline.items.map((item) => item.eventType)).toEqual(["RunStarted", "RunFinished"]);
      expect(timeline.cursors.latestSequence).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reloads the JSONL run timeline before assigning the next event sequence", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-run-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const seed = new JsonlHubStore(createDemoDataset(), filePath);
      const run = seed.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton"
      });

      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);
      firstProcess.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: run.run.id,
        eventType: "ContextCompiled",
        idempotencyKey: "first-process-event"
      });
      staleSecondProcess.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: run.run.id,
        eventType: "ToolRequested",
        idempotencyKey: "second-process-event"
      });

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(replayed.getRunTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id }).items.map((event) => event.sequence)).toEqual([1, 2, 3]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("serializes conflicting terminal decisions across JSONL writers", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-run-terminal-lock-")));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const seed = new JsonlHubStore(createDemoDataset(), filePath);
      const started = seed.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex"
      });
      const winner = new JsonlHubStore(createDemoDataset(), filePath);
      const staleWriter = new JsonlHubStore(createDemoDataset(), filePath);

      winner.finishRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id,
        summary: "winner"
      });

      expect(() => staleWriter.failRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id,
        summary: "stale loser"
      })).toThrow(`Run ${started.run.id} is already succeeded; cannot transition to failed.`);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const timeline = replayed.getRunTimeline({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id
      });
      expect(replayed.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("succeeded");
      expect(timeline.items.map((event) => event.eventType)).toEqual(["RunStarted", "RunFinished"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("projects governed tool invocations into a run timeline when runId is supplied", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });

    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      runId: run.run.id,
      toolName: "hub.get_context",
      toolInput: { task: "timeline projection" },
      idempotencyKey: "invoke-context"
    });

    const timeline = store.getRunTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id });
    expect(result.decision).toBe("executed");
    expect(timeline.items.map((item) => item.eventType)).toEqual([
      "RunStarted",
      "ToolRequested",
      "ToolInspectionCompleted",
      "ReceiptWritten",
      "ToolResult"
    ]);
    expect(timeline.items.at(-1)?.receiptId).toBe(result.receipt.id);
  });

  it("keeps successful tool results from terminaling the parent run", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });

    const first = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      runId: run.run.id,
      toolName: "hub.get_context",
      toolInput: { task: "first tool" },
      idempotencyKey: "run-tool-first"
    });
    const second = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      runId: run.run.id,
      toolName: "hub.get_agent_first_contract",
      toolInput: { surface: "codex" },
      idempotencyKey: "run-tool-second"
    });

    expect([first.decision, second.decision]).toEqual(["executed", "executed"]);
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("running");

    const finished = store.finishRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      summary: "two tools completed"
    });
    const timeline = store.getRunTimeline({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id });

    expect(finished.run.status).toBe("succeeded");
    expect(timeline.items.map((item) => item.eventType)).toEqual([
      "RunStarted",
      "ToolRequested",
      "ToolInspectionCompleted",
      "ReceiptWritten",
      "ToolResult",
      "ToolRequested",
      "ToolInspectionCompleted",
      "ReceiptWritten",
      "ToolResult",
      "RunFinished"
    ]);
  });

  it("rejects raw terminal event flips after a run is terminal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });
    const terminal = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "RunFinished",
      status: "succeeded",
      idempotencyKey: "terminal-run"
    });
    const duplicate = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "RunFinished",
      status: "succeeded",
      idempotencyKey: "terminal-run"
    });

    expect(duplicate.id).toBe(terminal.id);
    expect(() =>
      store.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: run.run.id,
        eventType: "RunFailed",
        status: "failed",
        idempotencyKey: "terminal-flip"
      })
    ).toThrow(/already succeeded; cannot append runfailed/i);
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("succeeded");
  });

  it("records the fleet linkage event kinds without changing parent run status (P3.R1/R2)", () => {
    // Group 1 foundations: BatchDelegationStarted (delegate_batch) and FanoutJoined
    // (join_fanout) are audit-only — they must hit recordRunEventOnStore's
    // status fall-through and leave the parent run running, never auto-advancing it.
    expect(runEventKinds).toContain("BatchDelegationStarted");
    expect(runEventKinds).toContain("FanoutJoined");

    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });

    const batch = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "BatchDelegationStarted",
      safePayload: { fanOutGroupId: "fog_g1", itemCount: 3 },
      idempotencyKey: "batch-g1"
    });
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("running");

    const joined = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.run.id,
      eventType: "FanoutJoined",
      safePayload: { fanOutGroupId: "fog_g1", joinPolicy: "all", childCount: 3 },
      idempotencyKey: "joined-g1"
    });
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("running");

    expect(batch.eventType).toBe("BatchDelegationStarted");
    expect(joined.eventType).toBe("FanoutJoined");
    const kinds = store.snapshot().runEvents.filter((event) => event.runId === run.run.id).map((event) => event.eventType);
    expect(kinds).toEqual(["RunStarted", "BatchDelegationStarted", "FanoutJoined"]);
  });

  it("records the proactive-autonomy event kinds without terminating the parent run (P4.R1/R6)", () => {
    // TriggerFired (trigger ingress) and RunLivenessEscalated (dead-man) are audit-only.
    // RunLivenessEscalated carries event status "blocked" but must NOT block/terminate the
    // RUN — only ToolResult+blocked changes run status; these hit the fall-through.
    expect(runEventKinds).toContain("TriggerFired");
    expect(runEventKinds).toContain("RunLivenessEscalated");

    const store = new InMemoryHubStore(createDemoDataset());
    const run = store.startRun({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" });

    store.recordRunEvent({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id, eventType: "TriggerFired", safePayload: { triggerId: "trg_1" }, idempotencyKey: "trig-1" });
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("running");

    store.recordRunEvent({ workspaceId: "ws_demo", projectId: "proj_serai", runId: run.run.id, eventType: "RunLivenessEscalated", status: "blocked", safePayload: { checkpointId: "ckpt_1" }, idempotencyKey: "live-1" });
    // The escalation event status is "blocked" but the RUN stays running (non-terminal).
    expect(store.snapshot().runs.find((item) => item.id === run.run.id)?.status).toBe("running");
  });
});

describe("listRunsFromDataset — P5.R5 status filter (single + set)", () => {
  function threeRuns() {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
    const running = store.startRun({ ...base, idempotencyKey: "r-running", title: "running run" }).run;
    const done = store.startRun({ ...base, idempotencyKey: "r-done", title: "done run" }).run;
    store.finishRun({ workspaceId: "ws_demo", projectId: "proj_serai", runId: done.id, actorId: "agent_codex", summary: "done" });
    const cancelled = store.startRun({ ...base, idempotencyKey: "r-cancel", title: "cancelled run" }).run;
    store.cancelRun({ workspaceId: "ws_demo", projectId: "proj_serai", runId: cancelled.id, actorId: "agent_codex", summary: "abandoned" });
    return { store, running, done, cancelled };
  }

  it("filters by a single status (back-compatible)", () => {
    const { store, running } = threeRuns();
    const result = listRunsFromDataset(store.snapshot(), { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", status: "running" });
    expect(result.map((r) => r.id)).toEqual([running.id]);
  });

  it("filters by a status SET, returning the union", () => {
    const { store, running, done } = threeRuns();
    const result = listRunsFromDataset(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      status: ["running", "succeeded"]
    });
    expect(result.map((r) => r.id).sort()).toEqual([running.id, done.id].sort());
  });

  it("returns all scoped runs when no status filter is given", () => {
    const { store } = threeRuns();
    const result = listRunsFromDataset(store.snapshot(), { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    expect(result.length).toBeGreaterThanOrEqual(3);
  });
});

describe("listRunsFromDataset — limit bounds", () => {
  function twoRuns() {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
    store.startRun({ ...base, idempotencyKey: "limit-a", title: "first" });
    store.startRun({ ...base, idempotencyKey: "limit-b", title: "second" });
    return store;
  }
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  it.each([-1, -1000])("treats a limit of %s as an empty page, not as everything but the oldest runs", (limit) => {
    const store = twoRuns();
    expect(listRunsFromDataset(store.snapshot(), scope).length).toBeGreaterThanOrEqual(2);
    expect(listRunsFromDataset(store.snapshot(), { ...scope, limit })).toEqual([]);
  });

  it("still pages with a positive limit", () => {
    const store = twoRuns();
    expect(listRunsFromDataset(store.snapshot(), { ...scope, limit: 1 })).toHaveLength(1);
  });
});
