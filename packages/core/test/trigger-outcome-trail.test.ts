import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { createReceipt, hashReceipt, manualReceiptMetadata } from "../src/receipt.js";
import { deterministicUuid } from "../src/ids.js";
import { inboundEventOutcomeTrail, readInboundEventOutcome, reconcileCodeManagedTriggerOrphans,
  reconcileInboundDispatchResult, deriveTriggerDispatchTaskIdempotencyKey, triggerCodeKey,
  recordInboundEventDispatchInterruptionOnStore } from "../src/triggers.js";
import type { InboundEventRecord, WorkflowTask } from "../src/types.js";

const NOW = "2026-10-09T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const roots: string[] = [];
const sqliteStores: SqliteHubStore[] = [];

function fixture(kind: "webhook" | "gardener-pass" = "webhook") {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  const store = new InMemoryHubStore(createDemoDataset());
  const registration = store.registerTrigger({ ...SCOPE, kind, managedBy: "code",
    name: "outcome-trail", sourceProvider: "fixture", sourceEvent: "arrived",
    targetToolName: kind === "webhook" ? "hub.get_context" : undefined, now: NOW }).registration;
  const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
    externalEventId: "delivery-one", safePayload: { action: "opened" }, now: NOW };
  return { store, registration, input };
}

afterEach(() => {
  vi.useRealTimers();
  for (const store of sqliteStores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("trigger outcome regressions", () => {
  it.each(["memory", "sqlite", "jsonl"] as const)("%s diagnostic callers retain dispatched lifecycle after a stale queued view", (backend) => {
    const { store: memory, registration, input } = fixture();
    const root = mkdtempSync(join(tmpdir(), "serai-trigger-stale-queued-")); roots.push(root);
    const file = join(root, backend === "sqlite" ? "hub.sqlite" : "hub.jsonl");
    const createLocal = () => backend === "sqlite" ? new SqliteHubStore(createDemoDataset(), file)
      : new JsonlHubStore(createDemoDataset(), file);
    const reader = backend === "memory" ? memory : createLocal();
    if (reader instanceof SqliteHubStore) sqliteStores.push(reader);
    reader.appendTriggerRegistration(registration);
    const stale = structuredClone(reader.recordInboundEvent({ ...input, status: "queued" }).event);
    const redeliveryReader = backend === "memory" ? reader : createLocal();
    if (redeliveryReader instanceof SqliteHubStore) sqliteStores.push(redeliveryReader);
    const writer = backend === "memory" ? reader : createLocal();
    if (writer instanceof SqliteHubStore) sqliteStores.push(writer);
    const dispatched = writer.recordInboundEventAndDispatch(input);
    expect(dispatched.dispatched).toBe(true);
    const before = structuredClone(dispatched.event);
    const tasks = structuredClone(writer.snapshot().workflowTasks);
    // Interruption receives the actual stale object; retainEventDiagnostic must
    // obtain the latest event before appending it. Disk stores also catch up peers.
    const interrupted = recordInboundEventDispatchInterruptionOnStore(reader, stale);
    const interruption = reader.snapshot().receipts.find((receipt) => receipt.toolName === "hub_trigger_dispatch_interrupted")!;
    const withInterruption = { ...before, metadata: { ...before.metadata, triggerDiagnosticReceiptIds: [interruption.id] } };
    expect(interrupted).toEqual(withInterruption);
    expect(reader.snapshot().workflowTasks).toEqual(tasks);
    const replay = redeliveryReader.recordInboundEvent({ ...input, status: "queued", safePayload: { action: "replacement" } });
    const expected = { ...before, metadata: { ...before.metadata,
      triggerDiagnosticReceiptIds: [interruption.id, replay.rejectionReceipt!.id] } };
    expect(replay.event).toEqual(expected);
    expect(redeliveryReader.snapshot().workflowTasks).toEqual(tasks);
    if (backend !== "memory") {
      const reopened = createLocal();
      if (reopened instanceof SqliteHubStore) sqliteStores.push(reopened);
      expect(reopened.snapshot().inboundEvents.filter((event) => event.id === before.id)).toEqual([expected]);
      expect(reopened.snapshot().workflowTasks).toEqual(tasks);
    }
  });

  it.each(["received", "queued", "dispatched", "failed"] as const)("SQLite received redelivery preserves accepted %s bytes and lifecycle across reopen", (status) => {
    const { registration, input } = fixture();
    const root = mkdtempSync(join(tmpdir(), "serai-trigger-redelivery-")); roots.push(root);
    const path = join(root, "hub.sqlite");
    const store = new SqliteHubStore(createDemoDataset(), path); sqliteStores.push(store);
    store.appendTriggerRegistration(registration);
    const first = status === "dispatched" ? store.recordInboundEventAndDispatch(input)
      : store.recordInboundEvent({ ...input, status });
    const before = structuredClone(first.event);
    const tasks = structuredClone(store.snapshot().workflowTasks);
    const receiptCount = store.snapshot().receipts.length;
    const replay = store.recordInboundEvent({ ...input, status: "received", safePayload: { action: "replacement" } });
    const expected = status === "failed" ? before : { ...before, metadata: {
      ...before.metadata, triggerDiagnosticReceiptIds: [replay.rejectionReceipt!.id]
    } };
    expect(replay.replayConflict).toBe("payload-conflict");
    expect(replay.event).toEqual(expected);
    expect(store.snapshot().workflowTasks).toEqual(tasks);
    expect(store.snapshot().receipts).toHaveLength(receiptCount + (status === "failed" ? 0 : 1));
    store.close(); sqliteStores.splice(sqliteStores.indexOf(store), 1);
    const reopened = new SqliteHubStore(createDemoDataset(), path, { createIfMissing: false }); sqliteStores.push(reopened);
    expect(reopened.snapshot().inboundEvents.filter((event) => event.id === before.id)).toEqual([expected]);
    expect(reopened.snapshot().workflowTasks).toEqual(tasks);
  });

  it("does not turn a caller-asserted dispatched status into dispatch proof on replay", () => {
    const { store, input } = fixture();
    const first = store.recordInboundEventAndDispatch({ ...input, status: "dispatched" });
    const replay = store.recordInboundEventAndDispatch(input);
    expect(first.dispatched).toBe(false);
    expect(replay.dispatched).toBe(false);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(0);
  });

  it("does not report a disabled no-target gardener as dispatched", () => {
    const { store, input } = fixture("gardener-pass");
    const result = store.recordInboundEventAndDispatch(input);
    expect(result.dispatched).toBe(false);
    expect(result.event.status).not.toBe("dispatched");
  });

  it("does not redirect an accepted event when its registration changes target", () => {
    const { store, registration, input } = fixture();
    store.recordInboundEvent(input);
    store.appendTriggerRegistration({ ...registration, targetToolName: "hub.invoke_tool", updatedAt: NOW });
    const result = store.recordInboundEventAndDispatch(input);
    expect(result.dispatched).toBe(false);
    expect(result.outcome).toMatchObject({ state: "unresolved", reason: "target-binding-changed", targetDrift: true });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(0);
  });

  it("refuses an explicit row id collision before overwriting accepted input in any scope", () => {
    const { store, input } = fixture();
    const first = store.recordInboundEvent({ ...input, id: "fixed-inbound-row" }).event;
    for (const other of [{ externalEventId: "another-input" }, { projectId: undefined }, { workspaceId: "ws_foreign" }]) {
      expect(() => store.recordInboundEvent({ ...input, ...other, id: first.id })).toThrow("already bound");
      expect(store.snapshot().inboundEvents.find((event) => event.id === first.id)).toEqual(first);
    }
  });

  it("refuses an occupied generated row id before replacing another accepted input", () => {
    const { store, input } = fixture();
    const probe = new InMemoryHubStore(store.snapshot());
    const generatedId = probe.recordInboundEvent(input).event.id;
    const reserved = store.recordInboundEvent({ ...input, id: generatedId, externalEventId: "another-input" }).event;
    const receiptCount = store.snapshot().receipts.length;

    expect(() => store.recordInboundEvent(input)).toThrow("already bound");
    expect(store.snapshot().inboundEvents).toEqual([reserved]);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it.each([
    { name: "oversized safe text", safePayload: { text: "a".repeat(6_000) } },
    { name: "caller truncation marker", safePayload: { truncatedFields: [] } }
  ])("recognizes materialization after task sanitization of $name", ({ safePayload }) => {
    const { store, input } = fixture();
    const delivery = { ...input, safePayload };
    const result = store.recordInboundEventAndDispatch(delivery);
    expect(result).toMatchObject({ dispatched: true, event: { status: "dispatched" },
      outcome: { state: "dispatched", reason: "task-materialized", linkRepairRequired: false } });
    if ("text" in safePayload) {
      expect(result.task?.safeInput.text).toBe(result.event.safePayload.text);
      expect(result.task?.safeInput.truncatedFields).toEqual([
        expect.objectContaining({ path: "text" })
      ]);
    } else {
      expect(result.event.safePayload).toEqual({ truncatedFields: [] });
      expect(result.task?.safeInput).not.toHaveProperty("truncatedFields");
    }
    const replay = store.recordInboundEventAndDispatch(delivery);
    expect(replay).toMatchObject({ dispatched: true, idempotent: true,
      outcome: { state: "dispatched", reason: "task-materialized" } });
    expect(replay.task?.id).toBe(result.task?.id);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it.each([
    { dispatched: false, explicitKey: false }, { dispatched: false, explicitKey: true },
    { dispatched: true, explicitKey: false }, { dispatched: true, explicitKey: true }
  ])("retains the first input across trigger UUID casing (dispatched=$dispatched, explicit key=$explicitKey)", ({ dispatched, explicitKey }) => {
    const { store, registration, input } = fixture();
    const canonical = { ...registration, id: "abcaabcd-1234-4bbb-8abc-abcabcabcabc" };
    store.appendTriggerRegistration(canonical);
    const delivery = { ...input, triggerId: canonical.id,
      ...(explicitKey ? { idempotencyKey: "case-variant-delivery" } : {}) };
    const first = dispatched ? store.recordInboundEventAndDispatch(delivery) : store.recordInboundEvent(delivery);
    const replacement = { ...delivery, triggerId: canonical.id.toUpperCase(), safePayload: { action: "replacement" } };
    if (!explicitKey) {
      const before = structuredClone(store.snapshot());
      expect(() => store.recordInboundEventAndDispatch(replacement)).toThrow(/original idempotency key/);
      expect(store.snapshot()).toEqual(before);
    }
    const replay = store.recordInboundEventAndDispatch({ ...replacement, idempotencyKey: first.event.idempotencyKey });

    expect(replay).toMatchObject({ dispatched: true, idempotent: true, replayConflict: "payload-conflict",
      event: { id: first.event.id, triggerId: canonical.id, safePayload: { action: "opened" } },
      outcome: { state: "dispatched", reason: "task-materialized" } });
    expect(replay.ingressReceipt?.id).toBe(first.ingressReceipt?.id);
    expect(replay.outcome?.rejectedReplayReceiptIds).toEqual([replay.rejectionReceipt!.id]);
    expect(replay.task?.safeInput.action).toBe("opened");
    if (dispatched) expect(replay.task?.id).toBe(first.event.workflowTaskId);
    expect(store.snapshot().inboundEvents).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_trigger_ingress")).toHaveLength(1);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it("keeps an explicit code-managed pause through missing and restored code", () => {
    const { registration } = fixture();
    const paused = { ...registration, status: "paused" as const };
    const missing = reconcileCodeManagedTriggerOrphans([paused], [], NOW);
    expect(missing[0]?.status).toBe("paused");
    expect(reconcileCodeManagedTriggerOrphans(missing, [triggerCodeKey(paused)], NOW)[0]?.status).toBe("paused");
  });
});

describe("accepted event outcome trail", () => {
  it("reports unavailable acceptance actor distinctly for seatless ingress without a registration agent", () => {
    const { store, registration, input } = fixture();
    const { actorId: _actor, ...withoutActor } = registration;
    store.appendTriggerRegistration(withoutActor);
    const recorded = store.recordInboundEvent({ ...input, actorId: "user_reader" });
    expect(recorded.event.actorId).toBeUndefined();
    expect(recorded.ingressReceipt).toBeUndefined();
    expect(readInboundEventOutcome(store.snapshot(), recorded.event)).toMatchObject({ state: "unresolved",
      reason: "acceptance-actor-unavailable", acceptance: "legacy-or-unavailable" });
    expect(store.recordInboundEventAndDispatch(input)).toMatchObject({ dispatched: false,
      outcome: { reason: "acceptance-actor-unavailable" } });
  });

  it("redacts task status and run identity from outcome trails for an unrelated non-admin actor", () => {
    const { store, input } = fixture();
    const dispatched = store.recordInboundEventAndDispatch(input);
    const snapshot = store.snapshot();
    snapshot.actors.push({ ...snapshot.actors[0]!, id: "unrelated-reader", ownerId: "user_reader" });
    const projected = inboundEventOutcomeTrail(snapshot, [dispatched.event], { actorId: "unrelated-reader" }).outcomes[0]!;
    expect(projected.state).toBe("dispatched");
    expect(projected.task).toBeUndefined();
    expect(projected.observedTaskIds).toEqual([]);
    expect(inboundEventOutcomeTrail(snapshot, [dispatched.event], { actorId: SCOPE.actorId }).outcomes[0]!.task?.id).toBe(dispatched.task!.id);
  });

  it("retains task readouts for the assigned delegate and a seatless authenticated owner", () => {
    const { store, input } = fixture();
    const dispatched = store.recordInboundEventAndDispatch(input);
    const snapshot = store.snapshot();
    const actor = { ...snapshot.actors[0]!, id: "assigned-reader", ownerId: "user_reader" };
    snapshot.actors.push(actor);
    store.appendWorkflowTask({ ...dispatched.task!, assignedActorId: actor.id });
    expect(inboundEventOutcomeTrail(snapshot, [dispatched.event], { actorId: actor.id }).outcomes[0]!.task?.id).toBe(dispatched.task!.id);
    expect(inboundEventOutcomeTrail(snapshot, [dispatched.event], { userId: snapshot.workspaces[0]!.ownerId }).outcomes[0]!.task?.id).toBe(dispatched.task!.id);
  });

  it.each(["wrong-scope", "bad-hash", "manual", "wrong-status", "wrong-input", "wrong-identity"])(
    "treats an invalid diagnostic reference as incomplete evidence (%s)", (invalid) => {
      const { store, input } = fixture();
      store.recordInboundEvent(input);
      const replay = store.recordInboundEvent({ ...input, safePayload: { action: "replacement" } });
      const dataset = structuredClone(store.snapshot());
      const receipt = dataset.receipts.find((row) => row.id === replay.rejectionReceipt!.id)!;
      if (invalid === "wrong-scope") receipt.projectId = "foreign-project";
      if (invalid === "bad-hash") receipt.receiptHash = "altered";
      if (invalid === "manual") receipt.metadata = { ...receipt.metadata, origin: "manual" };
      if (invalid === "wrong-status") receipt.status = "executed";
      if (invalid === "wrong-input") receipt.inputHash = "altered";
      if (invalid === "wrong-identity") receipt.metadata = { ...receipt.metadata, eventIdentity: "altered" };
      if (invalid !== "bad-hash") { const { receiptHash: _hash, ...body } = receipt; receipt.receiptHash = hashReceipt(body); }
      const event = { ...replay.event, metadata: { ...replay.event.metadata, triggerDiagnosticReceiptIds: [receipt.id] } };
      expect(readInboundEventOutcome(dataset, event)).toMatchObject({ state: "unresolved",
        reason: "diagnostic-evidence-unavailable", diagnosticCoverage: "incomplete", rejectedReplayReceiptIds: [] });
    });

  it("bounds diagnostic references while disclosing truncated history", () => {
    const { store, input } = fixture();
    store.recordInboundEvent(input);
    for (let attempt = 0; attempt < 33; attempt += 1) {
      store.recordInboundEvent({ ...input, safePayload: { attempt } });
    }
    const event = store.snapshot().inboundEvents[0]!;
    expect(event.metadata?.triggerDiagnosticReceiptIds).toHaveLength(32);
    expect(event.metadata?.triggerDiagnosticReceiptsTruncated).toBe(true);
    expect(readInboundEventOutcome(store.snapshot(), event)).toMatchObject({ state: "pending",
      reason: "awaiting-dispatch", diagnosticCoverage: "incomplete" });
    const retry = store.recordInboundEventAndDispatch(input);
    expect(retry).toMatchObject({ dispatched: true, task: { safeInput: { action: "opened" } },
      outcome: { state: "dispatched", diagnosticCoverage: "incomplete" } });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it("keeps an over-bound valid rejection list as coverage loss without blocking accepted work", () => {
    const { store, input } = fixture();
    store.recordInboundEvent(input);
    const references = Array.from({ length: 33 }, (_, attempt) =>
      store.recordInboundEvent({ ...input, safePayload: { attempt } }).rejectionReceipt!.id);
    const event = store.snapshot().inboundEvents[0]!;
    store.appendInboundEvent({ ...event, metadata: { ...event.metadata, triggerDiagnosticReceiptIds: references } });
    expect(store.recordInboundEventAndDispatch(input)).toMatchObject({ dispatched: true,
      outcome: { state: "dispatched", diagnosticCoverage: "incomplete" } });
  });

  it.each([{ references: "malformed" }, { references: ["not-a-receipt-id"] }])(
    "retains malformed diagnostic history across retries ($references)", ({ references }) => {
    const { store, input } = fixture();
    const accepted = store.recordInboundEvent(input);
    store.appendInboundEvent({ ...accepted.event, metadata: { ...accepted.event.metadata, triggerDiagnosticReceiptIds: references } });
    const replay = store.recordInboundEventAndDispatch({ ...input, safePayload: { action: "replacement" } });
    expect(replay).toMatchObject({ dispatched: false, outcome: { state: "unresolved",
      reason: "diagnostic-evidence-unavailable", diagnosticCoverage: "incomplete" } });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(0);
  });

  it("preserves per-registration delivery with the same explicit key and payload", () => {
    const { store, registration, input } = fixture();
    const other = store.registerTrigger({ ...SCOPE, kind: "webhook", managedBy: "code", name: "independent",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context", now: NOW }).registration;
    const first = store.recordInboundEventAndDispatch({ ...input, idempotencyKey: "same-explicit-key" });
    const second = store.recordInboundEventAndDispatch({ ...input, triggerId: other.id, idempotencyKey: "same-explicit-key" });
    expect(registration.id).not.toBe(other.id);
    expect(first.dispatched).toBe(true);
    expect(second.dispatched).toBe(true);
    expect(first.event.id).not.toBe(second.event.id);
    expect(first.task?.id).not.toBe(second.task?.id);
    expect(first.ingressReceipt?.id).not.toBe(second.ingressReceipt?.id);
    expect(store.snapshot().inboundEvents).toHaveLength(2);
  });

  it("rejects replacement bytes while recovery dispatches only the first accepted payload", () => {
    const { store, input } = fixture();
    const accepted = store.recordInboundEvent(input).event;
    const replay = store.recordInboundEventAndDispatch({ ...input, safePayload: { action: "poison-replacement" } });
    expect(replay.replayConflict).toBe("payload-conflict");
    expect(replay.dispatched).toBe(true);
    expect(replay.event.payloadHash).toBe(accepted.payloadHash);
    expect(replay.task?.safeInput.action).toBe("opened");
    expect(replay.outcome?.rejectedReplayReceiptIds).toHaveLength(1);
    expect(JSON.stringify(replay.outcome)).not.toContain("poison-replacement");
    const again = store.recordInboundEventAndDispatch({ ...input, safePayload: { action: "poison-replacement" } });
    expect(again.task?.id).toBe(replay.task?.id);
    expect(again.outcome?.rejectedReplayReceiptIds).toEqual(replay.outcome?.rejectedReplayReceiptIds);
  });

  it("rejects a changed explicit safe payload even when the provider payload is unchanged", () => {
    const { store, input } = fixture();
    const accepted = store.recordInboundEvent({ ...input, payload: { delivery: "raw-original" } }).event;
    const replay = store.recordInboundEventAndDispatch({ ...input, payload: { delivery: "raw-original" },
      safePayload: { action: "replacement-safe-bytes" } });
    expect(replay.replayConflict).toBe("payload-conflict");
    expect(replay.event.payloadHash).toBe(accepted.payloadHash);
    expect(replay.task?.safeInput.action).toBe("opened");
    expect(replay.outcome?.rejectedReplayReceiptIds).toHaveLength(1);
  });

  it.each([false, true])("quarantines altered stored safe payload (already dispatched=%s)", (dispatched) => {
    const { store, input } = fixture();
    const result = dispatched ? store.recordInboundEventAndDispatch(input) : store.recordInboundEvent(input);
    const changed = { ...result.event, safePayload: { action: "tampered" } };
    store.appendInboundEvent(changed);
    const outcome = readInboundEventOutcome(store.snapshot(), changed);
    expect(outcome).toMatchObject({ state: "unresolved", reason: "acceptance-content-mismatch", acceptance: "legacy-or-unavailable" });
    expect(store.recordInboundEventAndDispatch(input).dispatched).toBe(false);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(dispatched ? 1 : 0);
  });

  it("keeps paused accepted events pending and safely resumes the same target", () => {
    const { store, registration, input } = fixture();
    store.appendTriggerRegistration({ ...registration, status: "paused" });
    const first = store.recordInboundEventAndDispatch(input);
    expect(first.outcome).toMatchObject({ state: "pending", reason: "trigger-paused" });
    store.appendTriggerRegistration(registration);
    const resumed = store.recordInboundEventAndDispatch(input);
    expect(resumed.event.id).toBe(first.event.id);
    expect(resumed.dispatched).toBe(true);
  });

  it("keeps gardener repair work unresolved until its existing task evidence is available", () => {
    const { store, registration, input } = fixture("gardener-pass");
    const event = store.recordInboundEvent(input).event;
    const key = `${deriveTriggerDispatchTaskIdempotencyKey(event, registration)}:gardener-pass`;
    const receipt = store.appendReceipt(createReceipt({ ...SCOPE, toolName: "hub_gardener_run", status: "executed", riskLevel: "write",
      idempotencyKey: `${key}:hub_gardener_run`, input: { recommendationCount: 1 }, metadata: { recommendationCount: 1 } }));
    expect(store.recordInboundEventAndDispatch(input).outcome).toMatchObject({ state: "unresolved", reason: "gardener-repair-evidence-unavailable" });
    const repair = store.createWorkflowTask({ ...SCOPE, kind: "delegation", title: "Repair recommendations",
      sourceReceiptIds: [receipt.id], idempotencyKey: `${key}:gardener-delegation:workflow-task`,
      metadata: { kind: "gardener-pass" }, requiresApproval: false });
    const replay = store.recordInboundEventAndDispatch(input);
    expect(replay.dispatched).toBe(true);
    expect(replay.event.workflowTaskId).toBe(repair.task.id);
    expect(replay.outcome?.task).toMatchObject({ id: repair.task.id, status: "waiting_agent" });
    expect(store.snapshot().workflowTasks.filter((task) => task.sourceReceiptIds.includes(receipt.id))).toHaveLength(1);
  });

  it("keeps an orphan explicitly unresolved when a target later appears", () => {
    const { store, registration, input } = fixture();
    const orphanInput = { ...input, triggerId: "absent-registration" };
    const first = store.recordInboundEventAndDispatch(orphanInput);
    expect(first.outcome).toMatchObject({ state: "unresolved", reason: "registration-unresolved" });
    store.appendTriggerRegistration({ ...registration, id: orphanInput.triggerId });
    const retry = store.recordInboundEventAndDispatch(orphanInput);
    expect(retry.event.id).toBe(first.event.id);
    expect(retry.dispatched).toBe(false);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(0);
  });

  it("requires receipt evidence instead of caller or legacy metadata assertions", () => {
    const { store, input } = fixture();
    const recorded = store.recordInboundEvent({ ...input, metadata: {
      triggerIngressReceiptId: "forged", triggerDispatchReceiptId: "forged", triggerOutcome: { state: "dispatched" },
      triggerDiagnosticReceiptIds: ["forged"], triggerDiagnosticReceiptsTruncated: true,
      triggerDispatchObservation: { reason: "success" }, workflowTaskIdempotencyKey: "forged" } });
    expect(recorded.event.metadata).toEqual({ triggerIngressReceiptId: recorded.ingressReceipt!.id });
    expect(recorded.ingressReceipt!.id).not.toBe("forged");
    const legacy = structuredClone(store.snapshot());
    legacy.receipts = [];
    expect(readInboundEventOutcome(legacy, recorded.event)).toMatchObject({ state: "unresolved", reason: "acceptance-evidence-unavailable" });
    const fake = createReceipt({ ...SCOPE, toolName: "hub_trigger_ingress", riskLevel: "read", status: "executed",
      idempotencyKey: recorded.ingressReceipt!.idempotencyKey, input: { eventIdentity: recorded.ingressReceipt!.metadata!.eventIdentity,
        target: recorded.ingressReceipt!.metadata!.target }, metadata: manualReceiptMetadata("fixture", recorded.ingressReceipt!.metadata) });
    legacy.receipts.push(fake);
    expect(readInboundEventOutcome(legacy, recorded.event).acceptance).toBe("legacy-or-unavailable");
  });

  it("does not infer task success from dispatch and never loses late task evidence after retargeting", () => {
    const { store, registration, input } = fixture();
    const dispatched = store.recordInboundEventAndDispatch(input);
    expect(dispatched.outcome?.task?.status).toBe("waiting_agent");
    store.appendTriggerRegistration({ ...registration, targetToolName: "hub.invoke_tool", status: "archived" });
    store.appendWorkflowTask({ ...dispatched.task!, status: "failed", updatedAt: NOW });
    const replay = store.recordInboundEventAndDispatch(input);
    expect(replay.task?.id).toBe(dispatched.task?.id);
    expect(replay.outcome).toMatchObject({ state: "dispatched", targetDrift: true, task: { status: "failed" } });
  });

  it.each(["failed", "discarded"] as const)("keeps %s rows unresolved when a task pointer or partial task remains", (status) => {
    const { store, input } = fixture();
    const rejected = store.recordInboundEvent({ ...input, status }).event;
    expect(readInboundEventOutcome(store.snapshot(), rejected).state).toBe("rejected");
    const pointed = { ...rejected, workflowTaskId: "missing-task" };
    expect(readInboundEventOutcome(store.snapshot(), pointed)).toMatchObject({ state: "unresolved", reason: "dispatch-evidence-unavailable" });
    const materialized = store.recordInboundEventAndDispatch({ ...input, externalEventId: "another-task" });
    store.appendWorkflowTask({ ...materialized.task!, receiptId: undefined, inboundEventId: rejected.id });
    const outcome = readInboundEventOutcome(store.snapshot(), rejected);
    expect(outcome).toMatchObject({ state: "unresolved", reason: "dispatch-evidence-unavailable" });
    expect(outcome.observedTaskIds).toEqual([materialized.task!.id]);
    expect(store.recordInboundEventAndDispatch(input).dispatched).toBe(false);
  });

  it("will not repair a contradictory backlink or recreate a task whose receipt is unavailable", () => {
    const { store, input } = fixture();
    const result = store.recordInboundEventAndDispatch(input);
    store.appendWorkflowTask({ ...result.task!, inboundEventId: "a-different-event" });
    expect(store.recordInboundEventAndDispatch(input).outcome).toMatchObject({ state: "unresolved", reason: "dispatch-evidence-unavailable" });
    store.appendWorkflowTask({ ...result.task!, receiptId: undefined });
    const retry = store.recordInboundEventAndDispatch(input);
    expect(retry.dispatched).toBe(false);
    expect(retry.outcome?.observedTaskIds).toEqual([result.task!.id]);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it("does not credit a materialized task whose input differs from the accepted safe payload", () => {
    const { store, input } = fixture();
    const result = store.recordInboundEventAndDispatch(input);
    store.appendWorkflowTask({ ...result.task!, safeInput: { ...result.task!.safeInput, action: "changed" } });
    const replay = store.recordInboundEventAndDispatch(input);
    expect(replay).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason: "committed-payload-mismatch" } });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it("makes malformed poison inputs fail before recording acceptance", () => {
    const { store, input } = fixture();
    const before = store.snapshot().receipts.length;
    for (const fields of [{ sourceProvider: " " }, { sourceEvent: "" }, { now: "tomorrow" }, { status: "poison" }]) {
      expect(() => store.recordInboundEvent({ ...input, ...fields } as Parameters<typeof store.recordInboundEvent>[0])).toThrow();
    }
    expect(store.snapshot().inboundEvents).toHaveLength(0);
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("counts each returned event once and exposes missing receipt coverage", () => {
    const { store, input } = fixture();
    store.recordInboundEvent(input);
    store.recordInboundEventAndDispatch({ ...input, externalEventId: "done" });
    store.recordInboundEvent({ ...input, externalEventId: "reject", status: "discarded" });
    store.recordInboundEvent({ ...input, externalEventId: "orphan", triggerId: "missing" });
    const snapshot = store.snapshot();
    const trail = inboundEventOutcomeTrail(snapshot, snapshot.inboundEvents);
    expect(trail).toMatchObject({ coverage: "returned-events-only", fullStoreCoverage: "not-established", observedEventCount: 4,
      counts: { pending: 1, dispatched: 1, rejected: 1, unresolved: 1 } });
    const window = { ...snapshot, receipts: [] };
    expect(inboundEventOutcomeTrail(window, snapshot.inboundEvents).counts).toEqual({ pending: 0, dispatched: 0, rejected: 1, unresolved: 3 });
  });
});

describe("interrupted dispatch recovery", () => {
  it("quarantines a changed payload after a preparatory receipt survives a failed event append", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
    class InterruptedEventStore extends InMemoryHubStore {
      interrupt = true;
      override appendInboundEvent(event: InboundEventRecord): InboundEventRecord {
        if (this.interrupt) { this.interrupt = false; throw new Error("fixture event append interrupted"); }
        return super.appendInboundEvent(event);
      }
    }
    const store = new InterruptedEventStore(createDemoDataset());
    const registration = store.registerTrigger({ ...SCOPE, kind: "webhook", managedBy: "code", name: "poison-after-interruption",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context" }).registration;
    const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
      idempotencyKey: "poison-after-interruption", safePayload: { action: "original" }, now: NOW };
    expect(() => store.recordInboundEventAndDispatch(input)).toThrow("fixture event append interrupted");
    expect(store.snapshot().inboundEvents).toHaveLength(0);
    const replacement = { ...input, safePayload: { action: "replacement" } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const replay = store.recordInboundEventAndDispatch(replacement);
      expect(replay).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason: "acceptance-content-mismatch" } });
      expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(0);
    }
  });

  it("treats a receipt without an event as preparatory and recovers its original binding on replay", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
    class InterruptedEventStore extends InMemoryHubStore {
      interrupt = true;
      override appendInboundEvent(event: InboundEventRecord): InboundEventRecord {
        if (this.interrupt) { this.interrupt = false; throw new Error("fixture event append interrupted"); }
        return super.appendInboundEvent(event);
      }
    }
    const store = new InterruptedEventStore(createDemoDataset());
    const registration = store.registerTrigger({ ...SCOPE, kind: "webhook", managedBy: "code", name: "event-interrupted",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context" }).registration;
    const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived", idempotencyKey: "event-interrupted", now: NOW };
    expect(() => store.recordInboundEventAndDispatch(input)).toThrow("fixture event append interrupted");
    expect(store.snapshot().inboundEvents).toHaveLength(0);
    const receipt = store.snapshot().receipts.find((row) => row.toolName === "hub_trigger_ingress")!;
    expect(receipt).toBeDefined();
    store.appendTriggerRegistration({ ...registration, targetToolName: "hub.invoke_tool" });
    const replay = store.recordInboundEventAndDispatch(input);
    expect(replay).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason: "target-binding-changed" } });
    expect(replay.ingressReceipt?.id).toBe(receipt.id);
    store.appendTriggerRegistration(registration);
    const recovered = store.recordInboundEventAndDispatch(input);
    expect(recovered.dispatched).toBe(true);
    expect(store.snapshot().inboundEvents).toHaveLength(1);
    expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_trigger_ingress")).toHaveLength(1);
  });

  it.each([false, true])("preserves accepted input when a task append interrupts (committed=%s)", (committed) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
    class InterruptedStore extends InMemoryHubStore {
      interrupt = true;
      override appendWorkflowTask(task: WorkflowTask): WorkflowTask {
        if (task.kind === "triggered-run" && this.interrupt) {
          this.interrupt = false;
          if (committed) super.appendWorkflowTask(task);
          throw new Error("fixture transport secret must not appear in diagnostics");
        }
        return super.appendWorkflowTask(task);
      }
    }
    const store = new InterruptedStore(createDemoDataset());
    const registration = store.registerTrigger({ ...SCOPE, kind: "webhook", managedBy: "code", name: "interrupted",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context" }).registration;
    const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
      externalEventId: "interrupt", safePayload: { value: "original" }, now: NOW };
    const first = store.recordInboundEventAndDispatch(input);
    expect(first.outcome?.interruptedReceiptIds).toHaveLength(1);
    expect(first.outcome?.state).toBe(committed ? "dispatched" : "unresolved");
    if (committed) expect(first.outcome?.linkRepairRequired).toBe(true);
    expect(JSON.stringify(first.outcome)).not.toContain("fixture transport secret");
    const originalTaskId = store.snapshot().workflowTasks.find((task) => task.kind === "triggered-run")?.id;
    const retry = store.recordInboundEventAndDispatch(input);
    expect(retry.dispatched).toBe(true);
    expect(retry.event.id).toBe(first.event.id);
    expect(retry.outcome?.linkRepairRequired).toBe(false);
    if (originalTaskId) expect(retry.task?.id).toBe(originalTaskId);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });

  it("retains acceptance and recovers only one task after reopening SQLite", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-trigger-outcomes-")); roots.push(root);
    const path = join(root, "hub.sqlite");
    const first = new SqliteHubStore(createDemoDataset(), path);
    const registration = first.registerTrigger({ ...SCOPE, kind: "webhook", managedBy: "code", name: "durable",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context" }).registration;
    const input = { ...SCOPE, triggerId: registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
      externalEventId: "cold-retry", safePayload: { action: "opened" }, now: NOW };
    const accepted = first.recordInboundEvent(input); first.close();
    const second = new SqliteHubStore(createDemoDataset(), path);
    const dispatched = second.recordInboundEventAndDispatch(input); second.close();
    const third = new SqliteHubStore(createDemoDataset(), path); sqliteStores.push(third);
    const replay = third.recordInboundEventAndDispatch(input);
    expect(replay.dispatched).toBe(true);
    expect(replay.event.id).toBe(accepted.event.id);
    expect(replay.task?.id).toBe(dispatched.task?.id);
    expect(replay.ingressReceipt?.id).toBe(accepted.ingressReceipt?.id);
    expect(third.snapshot().workflowTasks.filter((task) => task.kind === "triggered-run")).toHaveLength(1);
  });
});

describe("committed outcome projection", () => {
  it.each([
    { callerId: "generated-registration-alias", durableId: deterministicUuid("trigger-registration:generated-registration-alias"), materialized: false },
    { callerId: "generated-registration-alias", durableId: deterministicUuid("trigger-registration:generated-registration-alias"), materialized: true },
    { callerId: "10000000-0000-4000-8000-00000000ABCD", durableId: "10000000-0000-4000-8000-00000000abcd", materialized: false },
    { callerId: "10000000-0000-4000-8000-00000000ABCD", durableId: "10000000-0000-4000-8000-00000000abcd", materialized: true }
  ])("preserves the generated key for original spelling $callerId after hydration (materialized=$materialized)", ({ callerId, durableId, materialized }) => {
    const { store, registration, input } = fixture();
    const original = { ...registration, id: callerId };
    store.appendTriggerRegistration(original);
    const dispatchInput = { ...input, triggerId: callerId };
    const first = materialized ? store.recordInboundEventAndDispatch(dispatchInput) : store.recordInboundEvent(dispatchInput);
    const snapshot = store.snapshot();
    const cold = new InMemoryHubStore({ ...snapshot, triggerRegistrations: [{ ...original, id: durableId }],
      inboundEvents: [{ ...first.event, triggerId: durableId }],
      workflowTasks: snapshot.workflowTasks.map((task) => task.triggerId === callerId ? { ...task, triggerId: durableId } : task) });

    const replay = cold.recordInboundEventAndDispatch(dispatchInput);
    expect(replay).toMatchObject({ idempotent: true, dispatched: true,
      event: { id: first.event.id, triggerId: durableId, idempotencyKey: first.event.idempotencyKey } });
    expect(replay.ingressReceipt?.id).toBe(first.ingressReceipt?.id);
    if (materialized) expect(replay.task?.id).toBe(first.event.workflowTaskId);
    const replacement = cold.recordInboundEventAndDispatch({ ...dispatchInput, safePayload: { action: "replacement" } });
    expect(replacement).toMatchObject({ idempotent: true, dispatched: true, replayConflict: "payload-conflict",
      event: { id: first.event.id, safePayload: { action: "opened" } } });
    expect(replacement.task?.id).toBe(replay.task?.id);
    expect(cold.snapshot().inboundEvents).toHaveLength(1);
    expect(cold.snapshot().workflowTasks).toHaveLength(1);
    expect(cold.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_trigger_ingress")).toHaveLength(1);
  });

  it.each([
    ["caller-registration-alias", deterministicUuid("trigger-registration:caller-registration-alias")],
    ["10000000-0000-4000-8000-00000000ABCD", "10000000-0000-4000-8000-00000000abcd"]
  ])("preserves accepted bytes when the original caller spelling %s is retried after hydration", (alias, durableId) => {
    const { store, registration, input } = fixture();
    const original = { ...registration, id: alias! };
    store.appendTriggerRegistration(original);
    const dispatchInput = { ...input, triggerId: original.id, idempotencyKey: "original-spelling-delivery" };
    const first = store.recordInboundEventAndDispatch(dispatchInput);
    const dataset = { ...store.snapshot(), triggerRegistrations: [{ ...original, id: durableId! }],
      inboundEvents: [{ ...first.event, triggerId: durableId }], workflowTasks: [{ ...first.task!, triggerId: durableId }] };
    const cold = new InMemoryHubStore(dataset);
    const replay = cold.recordInboundEventAndDispatch({ ...dispatchInput, safePayload: { action: "replacement" } });
    expect(replay.event.safePayload).toEqual({ action: "opened" });
    expect(replay).toMatchObject({ replayConflict: "payload-conflict", dispatched: true });
    expect(replay.task?.id).toBe(first.task?.id);
    expect(cold.snapshot().inboundEvents).toHaveLength(1);
    expect(cold.snapshot().workflowTasks).toHaveLength(1);
  });

  it.each(["registration-alias", "00000000-0000-0000-0000-000000000000"])("keeps acceptance bound when alias %s becomes its durable id", (id) => {
    const { store, registration, input } = fixture();
    const alias = { ...registration, id };
    store.appendTriggerRegistration(alias);
    const recorded = store.recordInboundEvent({ ...input, triggerId: alias.id });
    const durableId = deterministicUuid(`trigger-registration:${alias.id}`);
    const event = { ...recorded.event, triggerId: durableId };
    const dataset = { ...store.snapshot(), triggerRegistrations: [{ ...alias, id: durableId }], inboundEvents: [event] };
    expect(readInboundEventOutcome(dataset, event)).toMatchObject({ acceptance: "receipted", state: "pending", targetDrift: false });
    expect(reconcileInboundDispatchResult(dataset, { ...recorded, event, dispatched: false }, recorded.event).outcome?.reason).toBe("awaiting-dispatch");
  });

  it("recovers the signed original dispatch key after a registration alias becomes a durable id", () => {
    const { store, registration, input } = fixture();
    const alias = { ...registration, id: "dispatch-registration-alias" };
    store.appendTriggerRegistration(alias);
    const result = store.recordInboundEventAndDispatch({ ...input, triggerId: alias.id, idempotencyKey: "alias-delivery" });
    const durableId = deterministicUuid(`trigger-registration:${alias.id}`);
    const event = { ...result.event, triggerId: durableId, status: "received" as const, workflowTaskId: undefined };
    const task = { ...result.task!, triggerId: durableId, inboundEventId: undefined };
    const dataset = { ...store.snapshot(), triggerRegistrations: [{ ...alias, id: durableId }], inboundEvents: [event], workflowTasks: [task] };
    const coldStore = new InMemoryHubStore(dataset);
    const replay = coldStore.recordInboundEventAndDispatch({ ...input, triggerId: durableId, idempotencyKey: "alias-delivery" });
    expect(replay).toMatchObject({ dispatched: true, outcome: { acceptance: "receipted", targetDrift: false, linkRepairRequired: false } });
    expect(replay.task?.id).toBe(task.id);
    expect(replay.task?.idempotencyKey).toBe(task.idempotencyKey);
    expect(coldStore.snapshot().workflowTasks).toHaveLength(1);
  });

  it("exposes a different committed registration rather than borrowing its verdict", () => {
    const { store, input } = fixture();
    const result = store.recordInboundEventAndDispatch(input);
    const expected: InboundEventRecord = { ...result.event, triggerId: "other-registration" };
    const mismatch = reconcileInboundDispatchResult(store.snapshot(), result, expected);
    expect(mismatch).toMatchObject({ dispatched: false, outcome: { state: "unresolved", reason: "committed-input-mismatch" } });
    expect(reconcileInboundDispatchResult(store.snapshot(), mismatch).dispatched).toBe(false);
  });
});
