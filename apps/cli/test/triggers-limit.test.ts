import { afterEach, describe, it, expect, vi } from "vitest";
import { handleTriggersCommand } from "../src/handlers/triggers.js";
import { createDemoDataset, createTriggerRegistration, InMemoryHubStore, sha256 } from "@serai/core";

const WS = "ws_demo";
const ACTOR = "agent_codex";
const NOW = "2026-06-10T12:00:00.000Z";
afterEach(() => vi.useRealTimers());

describe("handleTriggersCommand limit handling", () => {
  it("exposes an outcome for each returned event and keeps unavailable evidence unresolved", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
    const store = new InMemoryHubStore(createDemoDataset());
    const registration = store.registerTrigger({ workspaceId: WS, actorId: ACTOR, kind: "webhook", managedBy: "code",
      name: "outcome-cli", sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "fixture.read" }).registration;
    const input = { workspaceId: WS, actorId: ACTOR, surface: "codex" as const, triggerId: registration.id,
      sourceProvider: "fixture", sourceEvent: "arrived", now: NOW };
    store.recordInboundEvent({ ...input, externalEventId: "pending" });
    const dispatched = store.recordInboundEventAndDispatch({ ...input, externalEventId: "dispatched" });
    const read = () => handleTriggersCommand({ command: "inbound-events", flags: { triggerId: registration.id },
      runtimeStore: store, workspaceId: WS, actorId: ACTOR });
    expect(await read()).toMatchObject({ outcomeTrail: { coverage: "returned-events-only", fullStoreCoverage: "not-established",
      observedEventCount: 2, counts: { pending: 1, dispatched: 1, rejected: 0, unresolved: 0 },
      outcomes: expect.arrayContaining([expect.objectContaining({ eventId: dispatched.event.id, state: "dispatched",
        task: expect.objectContaining({ status: "waiting_agent" }) })]) } });
    store.snapshot().receipts = [];
    expect(await read()).toMatchObject({ outcomeTrail: { observedEventCount: 2,
      counts: { pending: 0, dispatched: 0, rejected: 0, unresolved: 2 } } });
  });

  it.each([undefined, 0, 1, 16])("lists inbound events with limit %s", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().inboundEvents = [];
    for (const id of ["event-1", "event-2"]) {
      store.appendInboundEvent({
        id, workspaceId: WS, actorId: ACTOR, surface: "web", sourceProvider: "test", sourceEvent: "event",
        status: "received", orphaned: true, receivedAt: NOW,
        idempotencyKey: id, payloadHash: sha256(id), safePayload: { id }
      });
    }
    const result = await handleTriggersCommand({
      command: "inbound-events", flags: { limit }, runtimeStore: store, workspaceId: WS, actorId: ACTOR
    }) as { inboundEvents: unknown[] };
    expect(result.inboundEvents).toHaveLength(limit === undefined ? 2 : Math.min(2, limit));
  });

  it.each([undefined, 0, 1, 16])("lists trigger registrations with limit %s", async (limit) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().triggerRegistrations = [];
    for (const id of ["trigger-1", "trigger-2"]) {
      store.appendTriggerRegistration(createTriggerRegistration({
        id, workspaceId: WS, actorId: ACTOR, ownerId: "user_avenox", kind: "webhook", managedBy: "ui",
        name: id, sourceProvider: "test", sourceEvent: "event", now: NOW
      }));
    }
    const result = await handleTriggersCommand({
      command: "triggers", flags: { limit }, runtimeStore: store, workspaceId: WS, actorId: ACTOR
    }) as { triggers: unknown[] };
    expect(result.triggers).toHaveLength(limit === undefined ? 2 : Math.min(2, limit));
  });
});
