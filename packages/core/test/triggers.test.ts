import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import {
  createTriggerRegistration,
  deriveInboundEventIdempotencyKey,
  deriveInboundEventPayloadHash,
  deriveTriggerDispatchTaskIdempotencyKey,
  listInboundEvents,
  listTriggerRegistrations,
  recordInboundEventAndDispatchViaStore,
  reconcileCodeManagedTriggerOrphans,
  triggerCodeKey
} from "../src/triggers.js";
import { repairWorkflowTaskCreationReceipt } from "../src/workflow-runs.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER = "user_avenox";
const ACTOR = "agent_hermes";

describe("trigger registrations", () => {
  it("creates a scoped, safe trigger registration", () => {
    const trigger = createTriggerRegistration({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "github-pr-opened",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      codePath: "workflows/github.ts",
      codeSymbol: "onPullRequestOpened",
      safeConfig: {
        repository: "avenox/serai",
        secret: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      }
    });

    expect(trigger).toMatchObject({
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      surface: "hermes",
      managedBy: "code",
      status: "active",
      manualOverrideEnabled: false,
      safeConfig: { repository: "avenox/serai" }
    });
    expect(triggerCodeKey(trigger)).toBe("github:pull_request.opened:workflows/github.ts:onPullRequestOpened");
  });

  it("registers idempotently in the store by trigger identity", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes" as const,
      kind: "webhook" as const,
      managedBy: "code" as const,
      name: "linear-issue-created",
      sourceProvider: "linear",
      sourceEvent: "issue.created",
      codePath: "workflows/linear.ts",
      codeSymbol: "onIssueCreated"
    };

    const first = store.registerTrigger(input);
    const second = store.registerTrigger(input);

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.registration.id).toBe(first.registration.id);
    expect(store.snapshot().triggerRegistrations).toHaveLength(1);
  });

  it("refuses a whitespace-only name, provider or event and trims padded ones, like the web route", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = {
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes" as const,
      kind: "webhook" as const,
      managedBy: "code" as const,
      name: "linear-issue-created",
      sourceProvider: "linear",
      sourceEvent: "issue.created"
    };
    for (const field of ["name", "sourceProvider", "sourceEvent"] as const) {
      for (const blank of ["", "   ", "\t", "\n"]) {
        expect(() => store.registerTrigger({ ...base, [field]: blank })).toThrow(
          "name, sourceProvider, and sourceEvent are required."
        );
      }
    }
    expect(store.snapshot().triggerRegistrations).toHaveLength(0);

    const padded = store.registerTrigger({
      ...base,
      name: "  linear-issue-created ",
      sourceProvider: " linear ",
      sourceEvent: "\tissue.created\n"
    });
    expect(padded.registration.name).toBe("linear-issue-created");
    expect(padded.registration.sourceProvider).toBe("linear");
    expect(padded.registration.sourceEvent).toBe("issue.created");
    expect(store.registerTrigger(base).idempotent).toBe(true);
  });

  it("lists trigger registrations by scope, provider, status, and newest update first", () => {
    const dataset = createDemoDataset();
    dataset.triggerRegistrations = [
      createTriggerRegistration({
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "code",
        status: "paused",
        name: "github-pr-opened",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        now: "2026-05-22T10:00:00.000Z"
      }),
      createTriggerRegistration({
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        surface: "hermes",
        kind: "app-event",
        managedBy: "ui",
        status: "active",
        name: "linear-issue-created",
        sourceProvider: "linear",
        sourceEvent: "issue.created",
        now: "2026-05-22T10:05:00.000Z"
      }),
      createTriggerRegistration({
        workspaceId: WS,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "ui",
        status: "active",
        name: "workspace-webhook",
        sourceProvider: "custom",
        sourceEvent: "received",
        now: "2026-05-22T10:10:00.000Z"
      })
    ];

    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT }).map((item) => item.name)).toEqual([
      "linear-issue-created",
      "github-pr-opened"
    ]);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, sourceProvider: "github" })).toHaveLength(1);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, status: "active" })).toHaveLength(1);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, surface: "hermes" }).map((item) => item.name)).toEqual(["linear-issue-created"]);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, surface: "web" }).map((item) => item.name)).toEqual(["github-pr-opened"]);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS })).toHaveLength(1);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, limit: 0 })).toHaveLength(0);
    expect(listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT, limit: Number.NaN })).toHaveLength(0);
  });

  it("uses trigger id as a stable tie-breaker when updatedAt timestamps match", () => {
    const triggers = [
      createTriggerRegistration({
        id: "trigger_z",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "code",
        name: "z-trigger",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        now: "2026-05-22T10:00:00.000Z"
      }),
      createTriggerRegistration({
        id: "trigger_a",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "code",
        name: "a-trigger",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        now: "2026-05-22T10:00:00.000Z"
      }),
      createTriggerRegistration({
        id: "trigger_m",
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "code",
        name: "m-trigger",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        now: "2026-05-22T10:00:00.000Z"
      })
    ];
    const firstDataset = { ...createDemoDataset(), triggerRegistrations: triggers };
    const secondDataset = { ...createDemoDataset(), triggerRegistrations: [triggers[2]!, triggers[0]!, triggers[1]!] };

    const first = listTriggerRegistrations(firstDataset, { workspaceId: WS, projectId: PROJECT }).map((item) => item.id);
    const second = listTriggerRegistrations(secondDataset, { workspaceId: WS, projectId: PROJECT }).map((item) => item.id);

    expect(first).toEqual(["trigger_a", "trigger_m", "trigger_z"]);
    expect(second).toEqual(first);
  });

  it("marks missing code-managed triggers orphaned and restores them when code returns", () => {
    const trigger = createTriggerRegistration({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      kind: "webhook",
      managedBy: "code",
      name: "github-pr-opened",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      codePath: "workflows/github.ts",
      codeSymbol: "onPullRequestOpened",
      now: "2026-05-22T10:00:00.000Z"
    });

    const orphaned = reconcileCodeManagedTriggerOrphans([], [], "2026-05-22T10:05:00.000Z");
    expect(orphaned).toEqual([]);

    const missing = reconcileCodeManagedTriggerOrphans([trigger], [], "2026-05-22T10:05:00.000Z");
    expect(missing[0]).toMatchObject({ status: "orphaned", orphanedAt: "2026-05-22T10:05:00.000Z" });

    const restored = reconcileCodeManagedTriggerOrphans(missing, [triggerCodeKey(trigger)], "2026-05-22T10:10:00.000Z");
    expect(restored[0]).toMatchObject({ status: "active", updatedAt: "2026-05-22T10:10:00.000Z" });
    expect(restored[0]!.orphanedAt).toBeUndefined();
  });
});

describe("inbound event ingestion", () => {
  it("derives stable idempotency from provider event ids", () => {
    const payloadHash = deriveInboundEventPayloadHash({ payload: { action: "opened" } });
    const first = deriveInboundEventIdempotencyKey({
      workspaceId: WS,
      projectId: PROJECT,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_123",
      payloadHash
    });
    const second = deriveInboundEventIdempotencyKey({
      workspaceId: WS,
      projectId: PROJECT,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_123",
      payloadHash: deriveInboundEventPayloadHash({ payload: { action: "changed" } })
    });
    expect(second).toBe(first);
  });

  it("persists a safe inbound event before dispatch and deduplicates replays", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "github-pr-opened",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      codePath: "workflows/github.ts",
      codeSymbol: "onPullRequestOpened"
    }).registration;

    const first = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_123",
      payload: {
        action: "opened",
        repository: "avenox/serai",
        headers: { authorization: "Bearer secret" },
        body: { raw: "do not store" }
      },
      safePayload: {
        action: "opened",
        repository: "avenox/serai",
        input: "raw"
      }
    });
    const second = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_123",
      payload: { action: "opened again" }
    });

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    expect(first.event).toMatchObject({
      actorId: ACTOR,
      surface: "hermes",
      status: "received",
      orphaned: false,
      safePayload: { action: "opened", repository: "avenox/serai" }
    });
    expect(JSON.stringify(store.snapshot().inboundEvents)).not.toContain("secret");
    expect(JSON.stringify(store.snapshot().inboundEvents)).not.toContain("do not store");
    expect(store.snapshot().inboundEvents).toHaveLength(1);
  });

  it("keeps orphaned inbound events inspectable when the trigger binding is gone", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: "missing_trigger",
      sourceProvider: "slack",
      sourceEvent: "message.created",
      externalEventId: "slack_evt_1",
      safePayload: { channel: "ops" }
    });

    expect(result.event).toMatchObject({
      triggerId: "missing_trigger",
      orphaned: true,
      safePayload: { channel: "ops" }
    });
  });

  it("binds unqualified inbound events to one active matching trigger and orphans unmatched events", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "github-pr-opened",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened"
    }).registration;

    const matched = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_unqualified_match"
    });
    expect(matched.event).toMatchObject({
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      orphaned: false
    });

    const unmatched = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      sourceProvider: "slack",
      sourceEvent: "message.created",
      externalEventId: "evt_unqualified_missing"
    });
    expect(unmatched.event).toMatchObject({
      triggerId: undefined,
      orphaned: true
    });
  });

  it("lists inbound events by trigger, provider, status, orphan flag, and newest receipt first", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      kind: "webhook",
      managedBy: "ui",
      name: "webhook",
      sourceProvider: "custom",
      sourceEvent: "received"
    }).registration;
    const oldEvent = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      sourceProvider: "custom",
      sourceEvent: "received",
      externalEventId: "evt_1",
      surface: "hermes",
      status: "queued",
      now: "2026-05-22T10:00:00.000Z"
    }).event;
    const newEvent = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: "missing",
      sourceProvider: "custom",
      sourceEvent: "received",
      externalEventId: "evt_2",
      surface: "openclaw",
      status: "received",
      now: "2026-05-22T10:05:00.000Z"
    }).event;

    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT }).map((item) => item.id)).toEqual([
      newEvent.id,
      oldEvent.id
    ]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, triggerId: trigger.id })).toEqual([oldEvent]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: "hermes" })).toEqual([oldEvent]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: "openclaw" })).toEqual([newEvent]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, status: "queued" })).toEqual([oldEvent]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, orphaned: true })).toEqual([newEvent]);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, limit: 0 })).toHaveLength(0);
    expect(listInboundEvents(store.snapshot(), { workspaceId: WS, projectId: PROJECT, limit: Number.NaN })).toHaveLength(0);
  });

  it("uses inbound event id as a stable tie-breaker when receivedAt timestamps match", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const events = ["inbound_z", "inbound_a", "inbound_m"].map((id) =>
      store.recordInboundEvent({
        id,
        workspaceId: WS,
        projectId: PROJECT,
        sourceProvider: "custom",
        sourceEvent: "received",
        externalEventId: id,
        now: "2026-05-22T10:00:00.000Z"
      }).event
    );
    const firstDataset = { ...createDemoDataset(), inboundEvents: events };
    const secondDataset = { ...createDemoDataset(), inboundEvents: [events[2]!, events[0]!, events[1]!] };

    const first = listInboundEvents(firstDataset, { workspaceId: WS, projectId: PROJECT }).map((item) => item.id);
    const second = listInboundEvents(secondDataset, { workspaceId: WS, projectId: PROJECT }).map((item) => item.id);

    expect(first).toEqual(["inbound_a", "inbound_m", "inbound_z"]);
    expect(second).toEqual(first);
  });

  it("replays trigger registrations and inbound events across JSONL store instances", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-triggers-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const trigger = first.registerTrigger({
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        kind: "webhook",
        managedBy: "ui",
        name: "manual-webhook",
        sourceProvider: "custom",
        sourceEvent: "manual.received"
      }).registration;
      const inbound = first.recordInboundEvent({
        workspaceId: WS,
        projectId: PROJECT,
        triggerId: trigger.id,
        sourceProvider: "custom",
        sourceEvent: "manual.received",
        externalEventId: "evt_jsonl",
        safePayload: { ok: true }
      }).event;

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().triggerRegistrations.some((item) => item.id === trigger.id)).toBe(true);
      expect(second.snapshot().inboundEvents.some((item) => item.id === inbound.id)).toBe(true);
      expect(second.recordInboundEvent({
        workspaceId: WS,
        projectId: PROJECT,
        triggerId: trigger.id,
        sourceProvider: "custom",
        sourceEvent: "manual.received",
        externalEventId: "evt_jsonl"
      }).idempotent).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("recordInboundEventAndDispatch (P4.R1 — materialize, never execute)", () => {
  const NOW = "2026-05-30T12:00:00.000Z";

  function activeTrigger(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
    return store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "github-pr-opened",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      codePath: "workflows/github.ts",
      codeSymbol: "onPullRequestOpened",
      targetToolName: "my_governed_tool",
      ...overrides
    }).registration;
  }

  function fireEvent(store: InMemoryHubStore, trigger: { id: string }, externalEventId: string) {
    return store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId,
      safePayload: { action: "opened", repository: "avenox/serai" },
      now: NOW
    });
  }

  it("materializes a waiting_agent task carrying the target, and the hub does NOT execute the tool", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);

    const result = fireEvent(store, trigger, "evt_dispatch_1");

    expect(result.dispatched).toBe(true);
    expect(result.task?.kind).toBe("triggered-run");
    expect(result.task?.status).toBe("waiting_agent");
    expect(result.task?.targetToolName).toBe("my_governed_tool");
    // Assigned to the trigger's actor so it is claimable via the assignee inbox.
    expect(result.task?.assignedActorId).toBe(ACTOR);
    expect(result.task?.inboundEventId).toBe(result.event.id);
    expect(result.task?.triggerId).toBe(trigger.id);
    expect(result.task?.sourceReceiptIds).toContain(result.event.id);
    expect(result.task?.idempotencyKey).toBe(deriveTriggerDispatchTaskIdempotencyKey(result.event, trigger));
    expect(result.task?.idempotencyKey).not.toBe(`trigger:${result.event.id}`);
    // The inbound event is marked dispatched and back-links to the materialized task.
    expect(result.event.status).toBe("dispatched");
    expect(result.event.dispatchedAt).toBe(NOW);
    expect(result.event.workflowTaskId).toBe(result.task?.id);
    expect(result.event.metadata?.workflowTaskIdempotencyKey).toBe(result.task?.idempotencyKey);

    // HARD INVARIANT: the hub materializes a claimable task — it NEVER executes the target.
    expect(store.snapshot().receipts.filter((r) => r.toolName === "my_governed_tool" && r.status === "executed")).toHaveLength(0);
    expect(result.receipt?.status).toBe("planned");
    expect(store.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(1);
  });

  it("skips dispatch for an orphaned event (trigger binding gone)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: "missing_trigger",
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "slack",
      sourceEvent: "message.created",
      externalEventId: "slack_evt_1",
      safePayload: { channel: "ops" },
      now: NOW
    });
    expect(result.dispatched).toBe(false);
    expect(result.event.orphaned).toBe(true);
    expect(result.task).toBeUndefined();
    expect(store.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(0);
  });

  it("retains an explicitly discarded event without materializing a task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const tasksBefore = store.snapshot().workflowTasks.length;

    const result = store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_discarded",
      safePayload: { action: "opened", repository: "avenox/serai" },
      status: "discarded",
      now: NOW
    });

    expect(result.dispatched).toBe(false);
    expect(result.task).toBeUndefined();
    expect(result.event.status).toBe("discarded");
    expect(store.snapshot().inboundEvents.find((event) => event.id === result.event.id)?.status).toBe("discarded");
    expect(store.snapshot().workflowTasks.length - tasksBefore).toBe(0);
  });

  it.each(["discarded", "failed"] as const)("never dispatches a %s event on replay, whatever status the replay claims", (status) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const tasksBefore = store.snapshot().workflowTasks.length;
    const receiptsBefore = store.snapshot().receipts.length;
    const base = {
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes" as const,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: `evt_${status}_replay`,
      safePayload: { action: "opened", repository: "avenox/serai" },
      now: NOW
    };

    const first = store.recordInboundEventAndDispatch({ ...base, status });
    expect(first.dispatched).toBe(false);
    expect(first.idempotent).toBe(false);

    for (const replayStatus of [undefined, "received", "queued", "dispatched", status] as const) {
      const replay = store.recordInboundEventAndDispatch({ ...base, ...(replayStatus ? { status: replayStatus } : {}) });
      expect(replay.idempotent).toBe(true);
      expect(replay.dispatched).toBe(false);
      expect(replay.task).toBeUndefined();
      expect(replay.event.id).toBe(first.event.id);
      expect(replay.event.status).toBe(status);
      expect(replay.event.workflowTaskId).toBeUndefined();
    }
    // The record-only path replays the same stored row too.
    expect(store.recordInboundEvent({ ...base, status: "received" }).event.status).toBe(status);

    const snapshot = store.snapshot();
    expect(snapshot.inboundEvents.filter((event) => event.externalEventId === base.externalEventId)).toHaveLength(1);
    expect(snapshot.workflowTasks.length - tasksBefore).toBe(0);
    expect(snapshot.receipts.length - receiptsBefore).toBe(0);
  });

  it("never runs a no-target gardener pass for a discarded event, first delivery or replay", () => {
    const dataset = createDemoDataset();
    dataset.workspaces[0]!.settings = {
      ...(dataset.workspaces[0]!.settings ?? {}),
      gardener: { enabled: true, intervalHours: 24, minIdleHours: 0 }
    };
    const store = new InMemoryHubStore(dataset, { clone: false });
    const trigger = activeTrigger(store, {
      kind: "gardener-pass",
      name: "gardener-discarded",
      targetToolName: undefined,
      targetWorkflowId: undefined
    });
    const receiptsBefore = store.snapshot().receipts.length;
    const tasksBefore = store.snapshot().workflowTasks.length;
    const input = {
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes" as const,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_gardener_discarded",
      safePayload: { action: "opened" },
      now: NOW
    };

    expect(store.recordInboundEventAndDispatch({ ...input, status: "discarded" }).dispatched).toBe(false);
    const replay = store.recordInboundEventAndDispatch(input);
    expect(replay.dispatched).toBe(false);
    expect(replay.receipt).toBeUndefined();
    expect(replay.event.status).toBe("discarded");

    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_gardener_run")).toBe(false);
    expect(store.snapshot().workflowTasks).toHaveLength(tasksBefore);
  });

  it("still dispatches an event recorded as queued", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const result = store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_queued",
      safePayload: { action: "opened" },
      status: "queued",
      now: NOW
    });
    expect(result.dispatched).toBe(true);
    expect(result.event.status).toBe("dispatched");
    expect(result.task?.status).toBe("waiting_agent");
  });

  it("skips dispatch for a trigger with no target and for a paused trigger", () => {
    const noTargetStore = new InMemoryHubStore(createDemoDataset());
    const noTarget = activeTrigger(noTargetStore, { targetToolName: undefined, targetWorkflowId: undefined });
    const noTargetResult = fireEvent(noTargetStore, noTarget, "evt_no_target");
    expect(noTargetResult.dispatched).toBe(false);
    expect(noTargetStore.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(0);

    const pausedStore = new InMemoryHubStore(createDemoDataset());
    const paused = activeTrigger(pausedStore, { status: "paused" });
    const pausedResult = fireEvent(pausedStore, paused, "evt_paused");
    expect(pausedResult.dispatched).toBe(false);
    expect(pausedStore.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(0);
  });

  it("does not dispatch when the inbound source does not match the trigger binding", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);

    const result = store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "slack",
      sourceEvent: "message.created",
      externalEventId: "slack_evt_mismatch",
      safePayload: { channel: "ops" },
      now: NOW
    });

    expect(result.dispatched).toBe(false);
    expect(result.event.orphaned).toBe(true);
    expect(result.task).toBeUndefined();
    expect(store.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(0);
  });

  it("dispatches the same provider event id once per matching trigger registration", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const triageTrigger = activeTrigger(store, {
      name: "github-pr-opened-triage",
      targetToolName: "triage_tool"
    });
    const notifyTrigger = activeTrigger(store, {
      name: "github-pr-opened-notify",
      targetToolName: "notify_tool"
    });

    const first = fireEvent(store, triageTrigger, "evt_shared_provider_id");
    const second = fireEvent(store, notifyTrigger, "evt_shared_provider_id");

    expect(first.dispatched).toBe(true);
    expect(second.dispatched).toBe(true);
    expect(second.idempotent).toBe(false);
    expect(first.event.triggerId).toBe(triageTrigger.id);
    expect(second.event.triggerId).toBe(notifyTrigger.id);
    expect(first.task?.targetToolName).toBe("triage_tool");
    expect(second.task?.targetToolName).toBe("notify_tool");
    expect(store.snapshot().inboundEvents.filter((event) => event.externalEventId === "evt_shared_provider_id")).toHaveLength(2);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(2);
  });

  it("dispatches no-target gardener-pass triggers as gardener receipts", () => {
    const dataset = createDemoDataset();
    dataset.workspaces[0]!.settings = {
      ...(dataset.workspaces[0]!.settings ?? {}),
      gardener: { enabled: true, intervalHours: 24, minIdleHours: 0 }
    };
    const store = new InMemoryHubStore(dataset, { clone: false });
    const trigger = activeTrigger(store, {
      kind: "gardener-pass",
      targetToolName: undefined,
      targetWorkflowId: undefined
    });

    const result = fireEvent(store, trigger, "evt_gardener_pass");

    expect(result.dispatched).toBe(true);
    expect(result.event.status).toBe("dispatched");
    expect(result.receipt?.toolName).toBe("hub_gardener_run");
    expect(result.task).toBeUndefined();
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt?.id)).toBe(true);
  });

  it("is idempotent — a replay of the same event does not materialize a second task", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);

    const first = fireEvent(store, trigger, "evt_replay");
    const second = fireEvent(store, trigger, "evt_replay");

    expect(first.dispatched).toBe(true);
    expect(second.idempotent).toBe(true);
    expect(second.dispatched).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    expect(second.task?.id).toBe(first.task?.id);
    expect(store.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(1);
  });

  it("routes through an atomic dispatch backend when one is available", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    let atomicCalls = 0;
    const atomicStore = Object.assign(store, {
      recordInboundEventAndDispatchAtomic: async (input: Parameters<InMemoryHubStore["recordInboundEventAndDispatch"]>[0]) => {
        atomicCalls += 1;
        return store.recordInboundEventAndDispatch(input);
      }
    });

    const result = await recordInboundEventAndDispatchViaStore(atomicStore, {
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_atomic_route",
      safePayload: { action: "opened" },
      now: NOW
    });

    expect(atomicCalls).toBe(1);
    expect(result.dispatched).toBe(true);
    expect(result.task?.idempotencyKey).toBe(deriveTriggerDispatchTaskIdempotencyKey(result.event, trigger));
    expect(store.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(1);
  });

  it("retries a partially-dispatched inbound replay with the same stable task key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const received = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId: "evt_partial",
      safePayload: { action: "opened" },
      now: NOW
    }).event;

    const retry = fireEvent(store, trigger, "evt_partial");

    expect(retry.idempotent).toBe(true);
    expect(retry.dispatched).toBe(true);
    expect(retry.event.id).toBe(received.id);
    expect(retry.task?.idempotencyKey).toBe(deriveTriggerDispatchTaskIdempotencyKey(received, trigger));
    expect(retry.event.workflowTaskId).toBe(retry.task?.id);
    expect(store.snapshot().workflowTasks.filter((t) => t.idempotencyKey === retry.task?.idempotencyKey)).toHaveLength(1);
  });

  it("derives the same dispatch task key for stale workers with different local inbound ids", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const first = fireEvent(store, trigger, "evt_concurrent");
    const replayWithDifferentLocalId = {
      ...first.event,
      id: "locally-minted-peer-event-row",
      workflowTaskId: undefined
    };

    expect(deriveTriggerDispatchTaskIdempotencyKey(replayWithDifferentLocalId, trigger)).toBe(first.task?.idempotencyKey);
  });

  // T1-14: the dispatch triad must be consistent IN THE DATASET (not just the return value),
  // since a reloaded UI/API reads the snapshot. The in-memory store is the projection a durable
  // backend has to round-trip.
  it("projects the dispatch triad into the dataset snapshot (event <-> task back-links)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = activeTrigger(store);
    const result = fireEvent(store, trigger, "evt_triad");

    const snapEvent = store.snapshot().inboundEvents.find((e) => e.id === result.event.id);
    const snapTask = store.snapshot().workflowTasks.find((t) => t.id === result.task?.id);
    expect(snapEvent?.status).toBe("dispatched");
    expect(snapEvent?.dispatchedAt).toBe(NOW);
    expect(snapEvent?.workflowTaskId).toBe(snapTask?.id);
    expect(snapTask?.inboundEventId).toBe(snapEvent?.id);
    expect(snapTask?.triggerId).toBe(trigger.id);
  });

  // T1-14 durability: a durable backend (here the JSONL store) must round-trip the triad AND
  // the dispatched status across a reload, and still dedupe a redelivery to a single row+task.
  it("round-trips the dispatch triad and dispatched status across JSONL store instances", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-dispatch-"));
    const filePath = join(tempDir, "dispatch.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const trigger = first.registerTrigger({
        workspaceId: WS,
        projectId: PROJECT,
        ownerId: OWNER,
        actorId: ACTOR,
        surface: "hermes",
        kind: "webhook",
        managedBy: "code",
        name: "github-pr-opened",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        codePath: "workflows/github.ts",
        codeSymbol: "onPullRequestOpened",
        targetToolName: "my_governed_tool"
      }).registration;
      const dispatch = first.recordInboundEventAndDispatch({
        workspaceId: WS,
        projectId: PROJECT,
        triggerId: trigger.id,
        actorId: ACTOR,
        surface: "hermes",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        externalEventId: "evt_dispatch_jsonl",
        safePayload: { action: "opened" },
        now: NOW
      });
      expect(dispatch.dispatched).toBe(true);

      // Reload from disk — the durable persist/hydrate path must reconstruct the triad.
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const reloadedEvent = second.snapshot().inboundEvents.find((e) => e.id === dispatch.event.id);
      const reloadedTask = second.snapshot().workflowTasks.find((t) => t.id === dispatch.task?.id);
      expect(reloadedEvent?.status, "dispatched status must survive reload").toBe("dispatched");
      expect(reloadedEvent?.dispatchedAt).toBe(NOW);
      expect(reloadedEvent?.workflowTaskId).toBe(reloadedTask?.id);
      expect(reloadedTask?.inboundEventId).toBe(reloadedEvent?.id);
      expect(reloadedTask?.triggerId).toBe(trigger.id);

      // A redelivery against the reloaded store still dedupes — one event row, one task.
      const replay = second.recordInboundEventAndDispatch({
        workspaceId: WS,
        projectId: PROJECT,
        triggerId: trigger.id,
        actorId: ACTOR,
        surface: "hermes",
        sourceProvider: "github",
        sourceEvent: "pull_request.opened",
        externalEventId: "evt_dispatch_jsonl",
        safePayload: { action: "opened" },
        now: NOW
      });
      expect(replay.idempotent).toBe(true);
      expect(replay.dispatched).toBe(true);
      expect(replay.task?.id).toBe(dispatch.task?.id);
      expect(second.snapshot().workflowTasks.filter((t) => t.kind === "triggered-run")).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("triggered run carries the target's registered risk (w8-task-risk-live)", () => {
  const NOW = "2026-05-30T12:00:00.000Z";
  const RISKS = ["read", "write", "external", "destructive"] as const;

  function storeWithProbeTools() {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.workspaceId === WS && (!tool.projectId || tool.projectId === PROJECT));
    if (!template) throw new Error("demo catalog has no tool in scope");
    for (const risk of RISKS) {
      dataset.tools.push({ ...template, id: `tool_trigger_risk_probe_${risk}`, name: `trigger_risk_probe.${risk}_target`, riskLevel: risk, requiresApproval: risk !== "read" });
    }
    // A read row listed before the destructive row of the same name must not win.
    dataset.tools.unshift({ ...template, id: "tool_trigger_risk_probe_shadow", name: "trigger_risk_probe.destructive_target", riskLevel: "read", requiresApproval: false });
    dataset.tools.push(
      { ...template, id: "tool_trigger_risk_probe_other_ws", workspaceId: "ws_other", name: "trigger_risk_probe.foreign", riskLevel: "destructive" },
      { ...template, id: "tool_trigger_risk_probe_other_project", scope: "project", projectId: "proj_other", name: "trigger_risk_probe.foreign", riskLevel: "destructive" }
    );
    return new InMemoryHubStore(dataset);
  }

  function dispatch(store: InMemoryHubStore, target: { targetToolName?: string; targetWorkflowId?: string }, externalEventId: string) {
    const trigger = store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: `risk-probe-${externalEventId}`,
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      codePath: "workflows/github.ts",
      codeSymbol: `onRiskProbe_${externalEventId}`,
      ...target
    }).registration;
    return store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      externalEventId,
      safePayload: { action: "opened" },
      now: NOW
    });
  }

  function creationReceipt(store: InMemoryHubStore, taskId: string) {
    const task = store.snapshot().workflowTasks.find((item) => item.id === taskId)!;
    return store.snapshot().receipts.find((receipt) => receipt.id === task.receiptId)!;
  }

  it.each([
    { target: "trigger_risk_probe.read_target", expected: "write" },
    { target: "trigger_risk_probe.write_target", expected: "write" },
    { target: "trigger_risk_probe.external_target", expected: "external" },
    { target: "trigger_risk_probe.destructive_target", expected: "destructive" },
    { target: "trigger_risk_probe.never_registered", expected: "write" },
    { target: "trigger_risk_probe.foreign", expected: "write" }
  ])("stamps $expected for $target and leaves the task claimable without an approval", ({ target, expected }) => {
    const store = storeWithProbeTools();

    const result = dispatch(store, { targetToolName: target }, "evt_risk_probe");

    expect(result.dispatched).toBe(true);
    expect(result.task?.status).toBe("waiting_agent");
    expect(result.task?.approvalId).toBeUndefined();
    expect(result.receipt?.toolName).toBe("hub_create_workflow_task");
    expect(result.receipt?.status).toBe("planned");
    expect(result.receipt?.riskLevel).toBe(expected);
    expect(creationReceipt(store, result.task!.id).riskLevel).toBe(expected);
    expect(store.snapshot().approvals.some((approval) => approval.toolName === target)).toBe(false);
    const claimed = store.claimWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: result.task!.id, now: NOW });
    expect(claimed.task.status).toBe("running");
  });

  it("stamps read for a trigger that names a workflow and no tool", () => {
    const store = storeWithProbeTools();

    const result = dispatch(store, { targetWorkflowId: "workflow_risk_probe" }, "evt_risk_probe_workflow");

    expect(result.dispatched).toBe(true);
    expect(result.task?.status).toBe("waiting_agent");
    expect(result.receipt?.riskLevel).toBe("read");
  });

  it.each(["trigger_risk_probe.external_target", "trigger_risk_probe.destructive_target", "trigger_risk_probe.read_target"])(
    "a repaired creation receipt for %s equals the live one",
    (target) => {
      const store = storeWithProbeTools();
      const result = dispatch(store, { targetToolName: target }, "evt_risk_probe_repair");
      const live = creationReceipt(store, result.task!.id);
      const receipts = store.snapshot().receipts;
      receipts.splice(receipts.findIndex((receipt) => receipt.id === live.id), 1);
      const task = store.snapshot().workflowTasks.find((item) => item.id === result.task!.id)!;

      const repaired = repairWorkflowTaskCreationReceipt(store, task);

      expect(repaired.id).toBe(live.id);
      expect(repaired.metadata).toMatchObject({ creationReceiptRepair: true });
      expect(repaired.riskLevel).toBe(live.riskLevel);
    }
  );
});

// w9-trigger-principal (review finding A-1): a trigger registered by a bare user principal (the
// web session path for a member with no agent seat) carries no actor. Its readers must treat the
// absent actor as "none configured", never as an agent identity.
describe("actor-less trigger registration (user principal)", () => {
  const NOW = "2026-05-30T12:00:00.000Z";
  const EDITOR_USER = "user_ayse";

  function userPrincipalTrigger(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
    return store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: EDITOR_USER,
      surface: "web",
      kind: "webhook",
      managedBy: "ui",
      name: "seatless-member-trigger",
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      targetToolName: "my_governed_tool",
      ...overrides
    }).registration;
  }

  it("registers with the member as owner and no actor", () => {
    const dataset = createDemoDataset();
    expect(dataset.actors.some((actor) => actor.id === EDITOR_USER)).toBe(false);
    const store = new InMemoryHubStore(dataset);

    const trigger = userPrincipalTrigger(store);

    expect(trigger.ownerId).toBe(EDITOR_USER);
    expect(trigger.actorId).toBeUndefined();
    expect(listTriggerRegistrations(store.snapshot(), { workspaceId: WS, projectId: PROJECT }).map((item) => item.id)).toContain(trigger.id);
  });

  it("dispatch assigns the materialized task to the dispatching actor, never to the user id", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = userPrincipalTrigger(store);

    const result = store.recordInboundEventAndDispatch({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      actorId: ACTOR,
      surface: "hermes",
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId: "evt_actorless_dispatch",
      safePayload: { action: "opened" },
      now: NOW
    });

    expect(result.dispatched).toBe(true);
    expect(result.task?.status).toBe("waiting_agent");
    expect(result.task?.assignedActorId).toBe(ACTOR);
    expect(result.task?.assignedActorId).not.toBe(EDITOR_USER);
    expect(result.event.actorId).toBe(ACTOR);
    expect(result.event.triggerId).toBe(trigger.id);
  });

  it("an inbound event recorded without an actor inherits none from the trigger", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = userPrincipalTrigger(store);

    const recorded = store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      triggerId: trigger.id,
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId: "evt_actorless_record",
      now: NOW
    });

    expect(recorded.event.orphaned).toBe(false);
    expect(recorded.event.actorId).toBeUndefined();
    expect(recorded.event.surface).toBe("web");
  });
});

// w10-inbound-actor: `inbound_events.actor_id` references agent identities. The web session path
// records as a bare user id when the signed-in member holds no agent seat; that id is the human
// who recorded the event and is never the event's actor.
describe("inbound event recorded by a user principal", () => {
  const NOW = "2026-05-30T12:00:00.000Z";
  const EDITOR_USER = "user_ayse";
  const RECORDED_BY = "recordedByUserId";

  function record(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
    return store.recordInboundEvent({
      workspaceId: WS,
      projectId: PROJECT,
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId: "evt_user_principal",
      surface: "web",
      now: NOW,
      ...overrides
    }).event;
  }

  it.each([
    ["an active editor member", EDITOR_USER],
    ["the workspace owner", OWNER]
  ])("stores no actor for %s and names the member in metadata", (_label, userId) => {
    const dataset = createDemoDataset();
    expect(dataset.actors.some((actor) => actor.id === userId)).toBe(false);
    const store = new InMemoryHubStore(dataset);

    const event = record(store, { actorId: userId, metadata: { source: "serai-web" } });

    expect(event.actorId).toBeUndefined();
    expect(event.metadata).toEqual({ source: "serai-web", [RECORDED_BY]: userId });
    expect(store.snapshot().inboundEvents.find((item) => item.id === event.id)?.actorId).toBeUndefined();
  });

  it("names the member even when the caller sent no metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const event = record(store, { actorId: EDITOR_USER });

    expect(event.actorId).toBeUndefined();
    expect(event.metadata).toEqual({ [RECORDED_BY]: EDITOR_USER });
  });

  it("falls back to the matched trigger's agent identity, exactly like an event with no actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const trigger = store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "actor-backed-trigger",
      sourceProvider: "github",
      sourceEvent: "issues.opened"
    }).registration;
    expect(trigger.actorId).toBe(ACTOR);

    const event = record(store, { actorId: EDITOR_USER, triggerId: trigger.id });

    expect(event.actorId).toBe(ACTOR);
    expect(event.metadata?.[RECORDED_BY]).toBe(EDITOR_USER);
  });

  it("keeps an agent identity as the actor and never lets the caller claim a recorder", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const event = record(store, { actorId: ACTOR, metadata: { source: "cli", [RECORDED_BY]: OWNER } });

    expect(event.actorId).toBe(ACTOR);
    expect(event.metadata).toEqual({ source: "cli", triggerIngressReceiptId:
      store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_trigger_ingress")!.id });
  });

  it("replaces a caller-claimed recorder with the member who actually recorded", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const event = record(store, { actorId: EDITOR_USER, metadata: { [RECORDED_BY]: OWNER } });

    expect(event.metadata).toEqual({ [RECORDED_BY]: EDITOR_USER });
  });

  it.each([
    ["an invited member", "invited" as const],
    ["a disabled member", "disabled" as const]
  ])("does not name %s as the recorder", (_label, status) => {
    const dataset = createDemoDataset();
    const member = dataset.members.find((item) => item.userId === EDITOR_USER)!;
    member.status = status;
    const store = new InMemoryHubStore(dataset);

    const event = record(store, { actorId: EDITOR_USER });

    expect(event.metadata?.[RECORDED_BY]).toBeUndefined();
  });

  it("does not treat a member of another workspace as this workspace's recorder", () => {
    const dataset = createDemoDataset();
    const member = dataset.members.find((item) => item.userId === EDITOR_USER)!;
    member.workspaceId = "ws_other";
    const store = new InMemoryHubStore(dataset);

    const event = record(store, { actorId: EDITOR_USER });

    expect(event.metadata?.[RECORDED_BY]).toBeUndefined();
  });

  it("passes an id it knows neither as identity nor as member through unchanged (current behaviour)", () => {
    // The hydrated actor list is a window, so absence does not prove the identity does not exist.
    const store = new InMemoryHubStore(createDemoDataset());

    const event = record(store, { actorId: "agent_outside_window" });

    expect(event.actorId).toBe("agent_outside_window");
    expect(event.metadata).toEqual({ triggerIngressReceiptId:
      store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_trigger_ingress")!.id });
  });

  it("stores no metadata when there is neither an actor nor caller metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const event = record(store);

    expect(event.actorId).toBeUndefined();
    expect(event.metadata).toBeUndefined();
  });

  it("does not change the idempotency key: a member replay converges on the first event", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const first = store.recordInboundEvent({
      workspaceId: WS, projectId: PROJECT, actorId: EDITOR_USER, sourceProvider: "github",
      sourceEvent: "issues.opened", externalEventId: "evt_member_replay", now: NOW
    });
    const second = store.recordInboundEvent({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sourceProvider: "github",
      sourceEvent: "issues.opened", externalEventId: "evt_member_replay", now: NOW
    });

    expect(second.idempotent).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    expect(store.snapshot().inboundEvents.filter((item) => item.externalEventId === "evt_member_replay")).toHaveLength(1);
  });

  it("sorts trigger registrations and inbound events by ISO instant across differing timezone offsets", () => {
    const dataset = createDemoDataset();
    const trigEarly = createTriggerRegistration({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "trig-early",
      sourceProvider: "github",
      sourceEvent: "issues.opened"
    });
    trigEarly.id = "trig-early";
    trigEarly.updatedAt = "2026-06-12T13:00:00+03:00"; // 10:00Z

    const trigLate = createTriggerRegistration({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "trig-late",
      sourceProvider: "github",
      sourceEvent: "issues.opened"
    });
    trigLate.id = "trig-late";
    trigLate.updatedAt = "2026-06-12T11:00:00.000Z"; // 11:00Z

    dataset.triggerRegistrations = [trigEarly, trigLate];
    const sorted = listTriggerRegistrations(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(sorted.map((t) => t.id)).toEqual(["trig-late", "trig-early"]);
    dataset.inboundEvents = [
      { id: "event-early", workspaceId: WS, projectId: PROJECT, surface: "hermes", sourceProvider: "github", sourceEvent: "issues.opened", idempotencyKey: "early", payloadHash: "early", safePayload: {}, status: "received", orphaned: false, receivedAt: trigEarly.updatedAt },
      { id: "event-late", workspaceId: WS, projectId: PROJECT, surface: "hermes", sourceProvider: "github", sourceEvent: "issues.opened", idempotencyKey: "late", payloadHash: "late", safePayload: {}, status: "received", orphaned: false, receivedAt: trigLate.updatedAt }
    ];
    expect(listInboundEvents(dataset, { workspaceId: WS, projectId: PROJECT }).map((event) => event.id)).toEqual(["event-late", "event-early"]);
  });
});

// A workspace member recording without an agent seat is not an agent identity. The event already
// fell back to the trigger's agent; the materialized task and its creation receipt must use the
// same rule. InMemoryHubStore.recordInboundEventAndDispatch is the function the Supabase atomic
// path plans through (on an in-memory clone) before it persists the planned task and receipt.
describe("dispatch of an inbound event recorded by a user principal", () => {
  const NOW = "2026-05-30T12:00:00.000Z";
  const EDITOR_USER = "user_ayse";
  const OTHER_AGENT = "agent_codex";

  function trigger(store: InMemoryHubStore, overrides: Record<string, unknown> = {}) {
    return store.registerTrigger({
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: OWNER,
      actorId: ACTOR,
      surface: "hermes",
      kind: "webhook",
      managedBy: "code",
      name: "user-principal-dispatch",
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      targetToolName: "my_governed_tool",
      ...overrides
    }).registration;
  }

  function fireInput(triggerId: string, actorId: string, externalEventId: string) {
    return {
      workspaceId: WS,
      projectId: PROJECT,
      triggerId,
      actorId,
      surface: "web" as const,
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId,
      safePayload: { action: "opened" },
      now: NOW
    };
  }

  it.each([
    ["an active editor member", EDITOR_USER],
    ["the workspace owner", OWNER]
  ])("creates the task and its receipt as the trigger's agent for %s", (_label, userId) => {
    const dataset = createDemoDataset();
    expect(dataset.actors.some((actor) => actor.id === userId)).toBe(false);
    const store = new InMemoryHubStore(dataset);
    const registration = trigger(store);

    const result = store.recordInboundEventAndDispatch(fireInput(registration.id, userId, "evt_member_dispatch"));

    expect(result.dispatched).toBe(true);
    expect(result.event.actorId).toBe(ACTOR);
    expect(result.task?.actorId).toBe(ACTOR);
    expect(result.task?.assignedActorId).toBe(ACTOR);
    expect(result.receipt?.actorId).toBe(ACTOR);
    // The durable rows agree with the returned ones, and no task or receipt names the member.
    const snapshot = store.snapshot();
    expect(snapshot.workflowTasks.find((task) => task.id === result.task?.id)?.actorId).toBe(ACTOR);
    expect(snapshot.receipts.find((receipt) => receipt.id === result.receipt?.id)?.actorId).toBe(ACTOR);
    expect(snapshot.workflowTasks.some((task) => task.actorId === userId || task.assignedActorId === userId)).toBe(false);
    expect(snapshot.receipts.some((receipt) => receipt.actorId === userId)).toBe(false);
    // The human who recorded it stays named on the event.
    expect(result.event.metadata).toMatchObject({ recordedByUserId: userId });
  });

  it("gives the atomic route the same agent actor, because it plans through the same function", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const registration = trigger(store);
    const planned: Array<{ taskActorId?: string; receiptActorId?: string }> = [];
    const atomicStore = Object.assign(store, {
      recordInboundEventAndDispatchAtomic: async (input: Parameters<InMemoryHubStore["recordInboundEventAndDispatch"]>[0]) => {
        // The shape of the durable path: plan on a clone, then persist what the plan says.
        const plan = new InMemoryHubStore(structuredClone(store.snapshot())).recordInboundEventAndDispatch(input);
        planned.push({ taskActorId: plan.task?.actorId, receiptActorId: plan.receipt?.actorId });
        return store.recordInboundEventAndDispatch(input);
      }
    });

    const result = await recordInboundEventAndDispatchViaStore(atomicStore, fireInput(registration.id, EDITOR_USER, "evt_member_atomic"));

    expect(planned).toEqual([{ taskActorId: ACTOR, receiptActorId: ACTOR }]);
    expect(result.task?.actorId).toBe(ACTOR);
    expect(result.receipt?.actorId).toBe(ACTOR);
  });

  it("keeps a recording agent as the actor and still assigns the task to the trigger's agent", () => {
    const dataset = createDemoDataset();
    expect(dataset.actors.some((actor) => actor.id === OTHER_AGENT)).toBe(true);
    const store = new InMemoryHubStore(dataset);
    const registration = trigger(store);

    const result = store.recordInboundEventAndDispatch(fireInput(registration.id, OTHER_AGENT, "evt_agent_dispatch"));

    expect(result.dispatched).toBe(true);
    expect(result.event.actorId).toBe(OTHER_AGENT);
    expect(result.task?.actorId).toBe(OTHER_AGENT);
    expect(result.receipt?.actorId).toBe(OTHER_AGENT);
    expect(result.task?.assignedActorId).toBe(ACTOR);
  });

  it("records but does not dispatch when neither the recorder nor the trigger is an agent identity", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Registered by the member: the trigger carries no actor.
    const registration = trigger(store, { ownerId: undefined, actorId: EDITOR_USER, surface: "web", managedBy: "ui", codePath: undefined, codeSymbol: undefined });
    expect(registration.actorId).toBeUndefined();
    const before = store.snapshot();

    const result = store.recordInboundEventAndDispatch(fireInput(registration.id, EDITOR_USER, "evt_no_identity"));

    expect(result.dispatched).toBe(false);
    expect(result.task).toBeUndefined();
    expect(result.receipt).toBeUndefined();
    expect(result.event.status).toBe("received");
    expect(result.event.actorId).toBeUndefined();
    expect(result.event.metadata).toMatchObject({ recordedByUserId: EDITOR_USER });
    const after = store.snapshot();
    expect(after.workflowTasks).toHaveLength(before.workflowTasks.length);
    expect(after.receipts).toHaveLength(before.receipts.length);
    expect(after.inboundEvents.find((event) => event.id === result.event.id)?.status).toBe("received");

    // A replay by the same member converges on the stored event and still creates nothing.
    const replay = store.recordInboundEventAndDispatch(fireInput(registration.id, EDITOR_USER, "evt_no_identity"));
    expect(replay).toMatchObject({ idempotent: true, dispatched: false, event: { id: result.event.id } });
    expect(store.snapshot().workflowTasks).toHaveLength(before.workflowTasks.length);
  });
});

describe("batch6 trigger binary tie boundaries", () => {
  const at = "2026-06-10T12:00:00.000500Z";
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-10T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  it.each(["memory", "jsonl"] as const)("keeps bounded registration ties binary after real %s admission and replay", (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-trigger-ties-"));
    try {
      for (const [index, suffixes] of [["é", "a", "z", "A"], ["A", "z", "a", "é"]].entries()) {
        const file = join(dir, `registration-${index}.jsonl`);
        const dataset = createDemoDataset();
        dataset.triggerRegistrations = [];
        let store = backend === "memory" ? new InMemoryHubStore(dataset) : new JsonlHubStore(dataset, file);
        for (const [position, suffix] of suffixes.entries()) {
          const result = store.registerTrigger({ id: `trigger_${suffix}`, workspaceId: WS, projectId: PROJECT,
            actorId: ACTOR, ownerId: OWNER, surface: "hermes", kind: "webhook", managedBy: "ui",
            name: `Unique registration ${position}`, sourceProvider: "custom", sourceEvent: "received", now: at });
          expect(result.idempotent).toBe(false);
          expect(result.registration.id).toBe(`trigger_${suffix}`);
        }
        if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
        expect(store.snapshot().triggerRegistrations.map((row) => row.id).sort()).toEqual(["trigger_A", "trigger_a", "trigger_z", "trigger_é"]);
        const input = { workspaceId: WS, projectId: PROJECT, sourceProvider: "custom", status: "active" as const };
        expect(listTriggerRegistrations(store.snapshot(), input).map((row) => row.id)).toEqual(["trigger_A", "trigger_a", "trigger_z", "trigger_é"]);
        expect(listTriggerRegistrations(store.snapshot(), { ...input, limit: 2 }).map((row) => row.id)).toEqual(["trigger_A", "trigger_a"]);
        store.registerTrigger({ id: "trigger_0_newest", workspaceId: WS, projectId: PROJECT,
          actorId: ACTOR, ownerId: OWNER, kind: "webhook", managedBy: "ui", name: "Newer registration",
          sourceProvider: "custom", sourceEvent: "received", now: "2026-06-10T14:00:00.000900+02:00" });
        store.appendTriggerRegistration(createTriggerRegistration({ id: "trigger_foreign", workspaceId: WS,
          projectId: "proj_avenoxos", ownerId: OWNER, kind: "webhook", managedBy: "ui", name: "Foreign registration",
          sourceProvider: "custom", sourceEvent: "received", now: "2026-06-11T00:00:00Z" }));
        const before = structuredClone(store.snapshot());
        expect(listTriggerRegistrations(store.snapshot(), { ...input, limit: 2.9 }).map((row) => row.id)).toEqual(["trigger_0_newest", "trigger_A"]);
        expect(listTriggerRegistrations(store.snapshot(), { ...input, limit: 0 })).toEqual([]);
        expect(listTriggerRegistrations(store.snapshot(), { ...input, limit: NaN })).toEqual([]);
        expect(store.snapshot()).toEqual(before);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["memory", "jsonl"] as const)("keeps bounded inbound ties binary after real %s admission and replay", (backend) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-inbound-ties-"));
    try {
      for (const [index, suffixes] of [["é", "a", "z", "A"], ["A", "z", "a", "é"]].entries()) {
        const file = join(dir, `inbound-${index}.jsonl`);
        const dataset = createDemoDataset();
        dataset.inboundEvents = [];
        let store = backend === "memory" ? new InMemoryHubStore(dataset) : new JsonlHubStore(dataset, file);
        const input = { workspaceId: WS, projectId: PROJECT, sourceProvider: "custom", sourceEvent: "received" };
        for (const suffix of suffixes) {
          const result = store.recordInboundEvent({ ...input, id: `inbound_${suffix}`, externalEventId: `delivery_${suffix}`, now: at });
          expect(result.idempotent).toBe(false);
          expect(result.event.id).toBe(`inbound_${suffix}`);
        }
        if (backend === "jsonl") store = new JsonlHubStore(createDemoDataset(), file);
        expect(store.snapshot().inboundEvents.map((row) => row.id).sort()).toEqual(["inbound_A", "inbound_a", "inbound_z", "inbound_é"]);
        expect(listInboundEvents(store.snapshot(), input).map((row) => row.id)).toEqual(["inbound_A", "inbound_a", "inbound_z", "inbound_é"]);
        expect(listInboundEvents(store.snapshot(), { ...input, limit: 2 }).map((row) => row.id)).toEqual(["inbound_A", "inbound_a"]);
        const newer = store.recordInboundEvent({ ...input, id: "inbound_0_newest", externalEventId: "delivery_newest",
          now: "2026-06-10T14:00:00.000900+02:00" });
        expect(store.recordInboundEvent({ ...input, id: "different_replay_id", externalEventId: "delivery_newest",
          now: at }).event.id).toBe(newer.event.id);
        store.recordInboundEvent({ ...input, projectId: "proj_avenoxos", id: "inbound_foreign", externalEventId: "foreign_delivery", now: "2026-06-11T00:00:00Z" });
        const before = structuredClone(store.snapshot());
        expect(listInboundEvents(store.snapshot(), { ...input, limit: 2.9 }).map((row) => row.id)).toEqual(["inbound_0_newest", "inbound_A"]);
        expect(listInboundEvents(store.snapshot(), { ...input, limit: 0 })).toEqual([]);
        expect(listInboundEvents(store.snapshot(), { ...input, limit: NaN })).toEqual([]);
        expect(store.snapshot()).toEqual(before);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
