import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDelegationWatchSignal } from "../src/delegation-watch.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const NOW = "2026-06-10T12:00:00.000Z";
const BEFORE_EXPIRY = "2026-06-10T12:04:00.000Z";
const LATER = "2026-06-10T12:06:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";

type ParityStore = InMemoryHubStore;
type Summary = ReturnType<typeof summarize>;

interface Backend {
  name: string;
  make(): { store: ParityStore; reopen?: () => ParityStore };
}

let tempDir: string;
let sequence = 0;
const sqliteStores = new Set<SqliteHubStore>();

function backends(): Backend[] {
  return [
    {
      name: "InMemoryHubStore",
      make: () => ({ store: new InMemoryHubStore(createDemoDataset()) })
    },
    {
      name: "JsonlHubStore",
      make: () => {
        const file = join(tempDir, `delegation-${sequence++}.jsonl`);
        return {
          store: new JsonlHubStore(createDemoDataset(), file),
          reopen: () => new JsonlHubStore(createDemoDataset(), file)
        };
      }
    },
    {
      name: "SqliteHubStore",
      make: () => {
        const file = join(tempDir, `delegation-${sequence++}.sqlite`);
        const track = (store: SqliteHubStore): SqliteHubStore => {
          sqliteStores.add(store);
          return store;
        };
        return {
          store: track(new SqliteHubStore(createDemoDataset(), file)),
          reopen: () => track(new SqliteHubStore(createDemoDataset(), file))
        };
      }
    }
  ];
}

function delegate(store: ParityStore) {
  return store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Compare delegation dialogue persistence across local stores.",
    source: "behavioral-parity",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    now: NOW
  });
}

function watch(store: ParityStore, now: string) {
  const signal = computeDelegationWatchSignal(store.snapshot(), {
    ...SCOPE,
    actorId: ORCHESTRATOR,
    now
  });
  return {
    attention: signal.attention,
    reason: signal.reason,
    pendingCount: signal.pendingQuestions.length,
    pendingStatuses: signal.pendingQuestions.map((message) => message.status)
  };
}

function summarize(store: ParityStore, taskId: string) {
  const dataset = store.snapshot();
  const messages = dataset.delegationMessages
    .filter((message) => message.taskId === taskId)
    .map((message) => ({
      body: message.body,
      status: message.status,
      answer: message.answer,
      resolution: message.resolution,
      hasRequestReceipt: Boolean(message.requestReceiptId),
      hasResolutionReceipt: Boolean(message.resolutionReceiptId)
    }));
  const receiptIds = new Set<string>();
  for (const message of dataset.delegationMessages.filter((item) => item.taskId === taskId)) {
    if (message.requestReceiptId) receiptIds.add(message.requestReceiptId);
    if (message.resolutionReceiptId) receiptIds.add(message.resolutionReceiptId);
  }
  const receipts = dataset.receipts
    .filter((receipt) => receiptIds.has(receipt.id))
    .map((receipt) => ({ toolName: receipt.toolName, status: receipt.status }))
    .sort((left, right) => left.toolName.localeCompare(right.toolName));
  const runEvents = dataset.runEvents
    .filter((event) => event.safePayload?.taskId === taskId && event.eventType.startsWith("DelegationQuestion"))
    .map((event) => event.eventType);
  return { messages, receipts, runEvents };
}

function ask(store: ParityStore, taskId: string, body: string) {
  return store.askDelegationQuestion({
    ...SCOPE,
    actorId: DELEGATE,
    surface: "codex",
    taskId,
    body,
    options: ["keep", "change"],
    proposedDefault: "keep",
    ttlMinutes: 5,
    now: NOW
  });
}

function answeredScenario(store: ParityStore) {
  const task = delegate(store).task;
  const asked = ask(store, task.id, "Keep the current retry policy?");
  const pendingWatch = watch(store, NOW);
  store.answerDelegationQuestion({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    messageId: asked.message.id,
    answer: "change",
    ownerOverride: true,
    now: BEFORE_EXPIRY
  });
  let secondAnswerError = "";
  try {
    store.answerDelegationQuestion({ ...SCOPE, actorId: ORCHESTRATOR, messageId: asked.message.id, answer: "keep", ownerOverride: true, now: BEFORE_EXPIRY });
  } catch (error) {
    secondAnswerError = error instanceof Error ? error.message.replace(asked.message.id, "<message>") : String(error);
  }
  return { taskId: task.id, result: { pendingWatch, settledWatch: watch(store, BEFORE_EXPIRY), secondAnswerError, state: summarize(store, task.id) } };
}

function expiredScenario(store: ParityStore) {
  const task = delegate(store).task;
  const asked = ask(store, task.id, "Use the default formatter?");
  const pendingWatch = watch(store, NOW);
  store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: DELEGATE, messageId: asked.message.id, now: LATER });
  let lateAnswerError = "";
  try {
    store.answerDelegationQuestion({ ...SCOPE, actorId: ORCHESTRATOR, messageId: asked.message.id, answer: "change", ownerOverride: true, now: LATER });
  } catch (error) {
    lateAnswerError = error instanceof Error ? error.message.replace(asked.message.id, "<message>") : String(error);
  }
  return { taskId: task.id, result: { pendingWatch, settledWatch: watch(store, LATER), lateAnswerError, state: summarize(store, task.id) } };
}

type ScenarioResult = {
  pendingWatch: ReturnType<typeof watch>;
  settledWatch: ReturnType<typeof watch>;
  state: Summary;
  secondAnswerError?: string;
  lateAnswerError?: string;
};

function runScenario(backend: Backend, scenario: (store: ParityStore) => { taskId: string; result: ScenarioResult }): ScenarioResult {
  const opened = backend.make();
  const { taskId, result } = scenario(opened.store);
  if (opened.reopen) {
    if (opened.store instanceof SqliteHubStore) {
      opened.store.close();
      sqliteStores.delete(opened.store);
    }
    expect(summarize(opened.reopen(), taskId)).toEqual(result.state);
  }
  return result;
}

describe("delegation store behavioral parity", () => {
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-delegation-parity-")));
    sequence = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores) store.close();
    sqliteStores.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe.each([
    ["answer and reject a second answer", answeredScenario],
    ["expire to the default and reject a late answer", expiredScenario]
  ] as const)("%s", (_label, scenario) => {
    it.each(backends())("has substantive behavior on $name", (backend) => {
      const result = runScenario(backend, scenario);
      expect(result.pendingWatch).toEqual({ attention: true, reason: "question", pendingCount: 1, pendingStatuses: ["pending"] });
      expect(result.settledWatch).toEqual({ attention: false, reason: "none", pendingCount: 0, pendingStatuses: [] });
      expect(result.state.messages).toEqual([
        expect.objectContaining("secondAnswerError" in result
          ? {
              body: "Keep the current retry policy?",
              status: "answered",
              answer: "change",
              resolution: "answered",
              hasRequestReceipt: true,
              hasResolutionReceipt: true
            }
          : {
              body: "Use the default formatter?",
              status: "expired",
              answer: "keep",
              resolution: "expired-with-default",
              hasRequestReceipt: true,
              hasResolutionReceipt: true
            })
      ]);
      expect(result.state.receipts).toEqual([
        { toolName: "hub_answer_delegation", status: "executed" },
        { toolName: "hub_ask_delegation", status: "executed" }
      ]);
      expect(result.state.runEvents).toEqual([
        "DelegationQuestionAsked",
        "DelegationQuestionAnswered"
      ]);
      // Each scenario names its own terminal state: a second answer must not read as an expiry,
      // and a late answer must not read as a prior answer.
      if ("secondAnswerError" in result) {
        expect(result.secondAnswerError).toBe("Delegation question <message> is already answered.");
      } else {
        expect(result.lateAnswerError).toBe("Delegation question <message> already expired; the asker proceeded with its proposed default.");
      }
    });

    it("is identical on every backend", () => {
      const results = backends().map((backend) => runScenario(backend, scenario));
      expect(results.slice(1)).toEqual([results[0], results[0]]);
    });
  });
});
