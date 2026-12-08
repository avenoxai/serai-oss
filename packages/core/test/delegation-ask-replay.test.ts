import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askDelegationQuestionOnStore } from "../src/delegation-messages.js";
import { delegateTaskOnStore } from "../src/delegation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

// Earning `safeToRetry: true` on `hub task ask`.
//
// rev-task-ask-fk.md §8.3 proved the flag was unsound in both directions: the minted key was
// never echoed to the caller, AND a keyed replay THREW when the question row had landed but its
// receipt/run event had not — the exact shape a partial failure leaves behind. A verdict the
// caller cannot act on is worse than no verdict, so the replay path must converge:
//   - never post a second question for the same key
//   - repair whichever half of (receipt, run event) is missing, through their own idempotent
//     primitives, so the replay ends with the full durable set

const NOW = "2026-08-15T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function seedTask(store: InMemoryHubStore) {
  const delegated = delegateTaskOnStore(store, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions: "Exercise the keyed ask replay."
  });
  return delegated.task;
}

function ask(store: InMemoryHubStore, taskId: string, idempotencyKey: string) {
  return askDelegationQuestionOnStore(store, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    taskId,
    body: "Which of the three options should this lane take?",
    options: ["pause", "amend", "proceed"],
    proposedDefault: "pause",
    idempotencyKey
  });
}

function questionsFor(store: InMemoryHubStore, taskId: string) {
  return store.snapshot().delegationMessages.filter(
    (message) => message.taskId === taskId && message.kind === "question"
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("keyed task-ask replay converges instead of double-posting", () => {
  it("returns the SAME question on a clean replay and never posts a second one", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);

    const first = ask(store, task.id, "replay-key-1");
    const second = ask(store, task.id, "replay-key-1");

    expect(second.existing).toBe(true);
    expect(second.message.id).toBe(first.message.id);
    expect(questionsFor(store, task.id)).toHaveLength(1);
  });

  it("repairs a missing request receipt instead of throwing, keeping one question", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);
    const first = ask(store, task.id, "replay-key-2");

    // The partial-failure shape: the question row landed, its receipt did not.
    const dataset = store.snapshot();
    const receiptIndex = dataset.receipts.findIndex((item) => item.id === first.receipt.id);
    expect(receiptIndex).toBeGreaterThanOrEqual(0);
    dataset.receipts.splice(receiptIndex, 1);

    // Pre-fix: "Delegation question <id> exists but its receipt/run event is missing." — the
    // retrier had nowhere to go, so no envelope could honestly advertise safeToRetry.
    const replay = ask(store, task.id, "replay-key-2");

    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(replay.receipt.toolName).toBe("hub_ask_delegation");
    // Repaired on the SAME durable ledger key, so the durable store dedupes rather than
    // stacking a second receipt for one question.
    expect(replay.receipt.idempotencyKey).toBe("replay-key-2:hub_ask_delegation");
    expect(questionsFor(store, task.id)).toHaveLength(1);
    // The message's OWN audit edge is repaired too. Without this the arm half-repairs: the
    // receipt is restored but the question still names the id that went missing, leaving the
    // repaired receipt an orphan nothing points at (rev-task-ask-fk-r2.md F4).
    expect(replay.message.requestReceiptId).toBe(replay.receipt.id);
    expect(questionsFor(store, task.id)[0]?.requestReceiptId).toBe(replay.receipt.id);
  });

  it("repairs a missing run event instead of throwing, keeping one question", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);
    const first = ask(store, task.id, "replay-key-3");

    const dataset = store.snapshot();
    const eventIndex = dataset.runEvents.findIndex((item) => item.id === first.runEvent.id);
    expect(eventIndex).toBeGreaterThanOrEqual(0);
    dataset.runEvents.splice(eventIndex, 1);

    const replay = ask(store, task.id, "replay-key-3");

    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(replay.runEvent.eventType).toBe("DelegationQuestionAsked");
    expect(replay.runEvent.idempotencyKey).toBe(`delegation-question:${first.message.id}:asked`);
    expect(questionsFor(store, task.id)).toHaveLength(1);
  });

  it("repairs BOTH halves when the whole tail of the write was lost", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);
    const first = ask(store, task.id, "replay-key-4");

    const dataset = store.snapshot();
    dataset.receipts.splice(dataset.receipts.findIndex((item) => item.id === first.receipt.id), 1);
    dataset.runEvents.splice(dataset.runEvents.findIndex((item) => item.id === first.runEvent.id), 1);

    const replay = ask(store, task.id, "replay-key-4");

    expect(replay.message.id).toBe(first.message.id);
    expect(replay.receipt.idempotencyKey).toBe("replay-key-4:hub_ask_delegation");
    expect(replay.runEvent.idempotencyKey).toBe(`delegation-question:${first.message.id}:asked`);
    expect(questionsFor(store, task.id)).toHaveLength(1);
    // The repaired run event points at the repaired receipt — the audit edge is restored, not
    // merely tolerated.
    expect(replay.runEvent.receiptId).toBe(replay.receipt.id);
    expect(replay.message.requestReceiptId).toBe(replay.receipt.id);
  });

  it("re-enters appendReceipt on every replay so the write prerequisite is re-armed", () => {
    // rev-task-ask-fk-r2.md F3: short-circuiting appendReceipt on a dataset hit left the
    // repaired run event and the re-linked message enqueued against an INERT dependency from a
    // settled drain, so a later drain attempted them and died on the FK. Counting the calls on a
    // real subclass (no mocking — every call still runs the real primitive) pins that the replay
    // always routes through appendReceipt, which is what re-arms the prerequisite.
    class CountingStore extends InMemoryHubStore {
      appendReceiptCalls = 0;
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        this.appendReceiptCalls += 1;
        return super.appendReceipt(receipt);
      }
    }
    const store = new CountingStore(createDemoDataset());
    const task = seedTask(store);
    ask(store, task.id, "replay-key-rearm");
    const afterFirst = store.appendReceiptCalls;

    // Nothing is missing here — the clean-replay path must STILL re-enter appendReceipt.
    const replay = ask(store, task.id, "replay-key-rearm");

    expect(replay.existing).toBe(true);
    expect(store.appendReceiptCalls).toBe(afterFirst + 1);
    // Idempotent on the full ledger key, so re-entering does not stack a second receipt.
    const askReceipts = store.snapshot().receipts.filter(
      (item) => item.idempotencyKey === "replay-key-rearm:hub_ask_delegation"
    );
    expect(askReceipts).toHaveLength(1);
    expect(replay.receipt.id).toBe(askReceipts[0]?.id);
    expect(questionsFor(store, task.id)).toHaveLength(1);
  });

  it("still posts a distinct question under a DIFFERENT key", () => {
    // The dedupe must key on the replay key, not on the task: two genuinely different
    // escalations on one task are not duplicates.
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);

    const first = ask(store, task.id, "replay-key-5a");
    const second = ask(store, task.id, "replay-key-5b");

    expect(second.existing).toBeUndefined();
    expect(second.message.id).not.toBe(first.message.id);
    expect(questionsFor(store, task.id)).toHaveLength(2);
  });

  it("keeps an unkeyed ask out of the replay path entirely", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = seedTask(store);

    ask(store, task.id, "replay-key-6");
    const unkeyed = askDelegationQuestionOnStore(store, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      body: "An unkeyed follow-up question."
    });

    expect(unkeyed.existing).toBeUndefined();
    expect(questionsFor(store, task.id)).toHaveLength(2);
  });
});
