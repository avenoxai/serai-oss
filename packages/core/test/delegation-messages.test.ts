import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import {
  DELEGATION_MESSAGE_ANSWER_MAX_CHARS,
  DELEGATION_MESSAGE_BODY_MAX_CHARS,
  DELEGATION_MESSAGE_DEFAULT_MAX_CHARS,
  DELEGATION_MESSAGE_OPTIONS_MAX,
  DELEGATION_MESSAGE_OPTION_MAX_CHARS,
  DELEGATION_PROGRESS_NOTE_MAX_CHARS,
  FLEET_SESSIONLESS_NO_SKILL_REASON,
  SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK,
  askDelegationQuestionOnStore,
  buildDelegationBrief,
  enforceDelegationAnswerSeparationOfDuties,
  listDelegationMessagesFromDataset,
  readDelegationMessageFromDataset,
  renderFleetSkillCloseoutCommand,
  resolveDelegationAnswerPrincipal,
  sweepExpiredDelegationQuestionsOnStore,
  type DelegationMessageStore
} from "../src/delegation-messages.js";
import { effectiveStatus } from "../src/delegation-messages-internal.js";
import { computeDelegationWatchSignal } from "../src/delegation-watch.js";
import { knobNumber } from "../src/tuning/index.js";
import { DEFAULT_CODEX_FLEET_MODEL } from "../src/fleet-lanes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { selectDelegationSkillPointers } from "../src/context.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { classifyWarRoomExecutionLogLevel } from "../src/war-room.js";
import type { DelegateTaskResult } from "../src/delegation.js";
import type { DelegationMessage, HubDataset } from "../src/types.js";

const NOW = "2026-06-10T12:00:00.000Z";

const WS = "ws_demo";
const PROJECT = "proj_serai";
// Demo seats: the orchestrator and the delegate are BOTH owned by user_avenox (the
// dogfood solo-owner reality), so cross-owner answers need agent_echo (user_ayse, editor).
const ORCHESTRATOR = "agent_claude_code";
const DELEGATE = "agent_codex";
const CROSS_OWNER_ANSWERER = "agent_echo";
const VIEWER_ACTOR = "agent_readonly";
const BYSTANDER = "agent_hermes";

const SCOPE = { workspaceId: WS, projectId: PROJECT };

function minutesAfter(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

function echoActor(): HubDataset["actors"][number] {
  return {
    id: CROSS_OWNER_ANSWERER,
    workspaceId: WS,
    projectId: PROJECT,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Echo",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Echo"
  };
}

function setup(): { store: InMemoryHubStore; delegated: DelegateTaskResult } {
  const store = new InMemoryHubStore(createDemoDataset());
  store.snapshot().actors.push(echoActor());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Port the retry helper into the new queue module and keep the public API stable.",
    source: "bridge-test",
    assignedActorId: DELEGATE,
    assignedSurface: "codex",
    laneClaims: ["packages/core/src/queue/**", "packages/core/test/queue/**"],
    now: NOW
  });
  return { store, delegated };
}

function setupUnassigned(): { store: InMemoryHubStore; delegated: DelegateTaskResult } {
  const store = new InMemoryHubStore(createDemoDataset());
  store.snapshot().actors.push(echoActor());
  const delegated = store.delegateTask({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    instructions: "Pick up the unassigned lane and report back through the bridge.",
    source: "bridge-test",
    now: NOW
  });
  return { store, delegated };
}

function askHappy(
  store: InMemoryHubStore,
  taskId: string,
  overrides: Partial<Parameters<InMemoryHubStore["askDelegationQuestion"]>[0]> = {}
) {
  return store.askDelegationQuestion({
    ...SCOPE,
    actorId: DELEGATE,
    surface: "codex",
    taskId,
    body: "Should the retry helper keep exponential backoff or switch to fixed intervals?",
    options: ["exponential", "fixed"],
    proposedDefault: "exponential",
    ttlMinutes: 30,
    now: NOW,
    ...overrides
  });
}

function adviseHappy(
  store: InMemoryHubStore,
  taskId: string,
  overrides: Partial<Parameters<InMemoryHubStore["issueDelegationGuidance"]>[0]> = {}
) {
  return store.issueDelegationGuidance({
    ...SCOPE,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    taskId,
    body: "Prefer the existing backoff util over a new dependency.",
    now: NOW,
    ...overrides
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("askDelegationQuestionOnStore", () => {
  it("creates a pending question with receipt, run event, and war-room emission", () => {
    const { store, delegated } = setup();
    const result = askHappy(store, delegated.task.id);

    expect(result.existing).toBeUndefined();
    expect(result.message.kind).toBe("question");
    expect(result.message.status).toBe("pending");
    expect(result.message.taskId).toBe(delegated.task.id);
    expect(result.message.runId).toBe(delegated.run.id);
    expect(result.message.delegationId).toBe(delegated.delegation.id);
    expect(result.message.authorActorId).toBe(DELEGATE);
    expect(result.message.authorSurface).toBe("codex");
    expect(result.message.options).toEqual(["exponential", "fixed"]);
    expect(result.message.proposedDefault).toBe("exponential");
    expect(result.message.expiresAt).toBe(minutesAfter(NOW, 30));
    expect(result.message.requestReceiptId).toBe(result.receipt.id);
    expect(result.message.safeBody).toBeDefined();
    expect(result.message.scope).toBe("project");

    expect(result.receipt.toolName).toBe("hub_ask_delegation");
    expect(result.receipt.riskLevel).toBe("read");
    expect(result.receipt.status).toBe("executed");

    expect(result.runEvent.eventType).toBe("DelegationQuestionAsked");
    expect(result.runEvent.runId).toBe(delegated.run.id);
    expect(result.runEvent.idempotencyKey).toBe(`delegation-question:${result.message.id}:asked`);
    expect(result.runEvent.receiptId).toBe(result.receipt.id);

    const warRoom = store.snapshot().warRoomEvents.filter((event) => event.eventType === "delegation_question_asked");
    expect(warRoom).toHaveLength(1);
    expect(warRoom[0]?.idempotencyKey).toBe(`delegation-question:${result.message.id}:asked`);
  });

  it("trims the body, options, and proposed default before persisting", () => {
    const { store, delegated } = setup();
    const result = askHappy(store, delegated.task.id, {
      body: "  Which lockfile do we honor?  ",
      options: [" pnpm ", " npm "],
      proposedDefault: " pnpm "
    });
    expect(result.message.body).toBe("Which lockfile do we honor?");
    expect(result.message.options).toEqual(["pnpm", "npm"]);
    expect(result.message.proposedDefault).toBe("pnpm");
  });

  it("works without options, default, or TTL (a free-form question)", () => {
    const { store, delegated } = setup();
    const result = askHappy(store, delegated.task.id, {
      options: undefined,
      proposedDefault: undefined,
      ttlMinutes: undefined
    });
    expect(result.message.options).toEqual([]);
    expect(result.message.proposedDefault).toBeUndefined();
    expect(result.message.expiresAt).toBeUndefined();
  });

  it("lets the task creator ask as well as the assigned delegate", () => {
    const { store, delegated } = setup();
    const result = askHappy(store, delegated.task.id, { actorId: ORCHESTRATOR, surface: "claude-code" });
    expect(result.message.authorActorId).toBe(ORCHESTRATOR);
  });

  it("lets a non-creator actor ask as the self-selected delegate on an unassigned task", () => {
    const { store, delegated } = setupUnassigned();
    const result = askHappy(store, delegated.task.id, { actorId: BYSTANDER, surface: "hermes" });
    expect(result.message.authorActorId).toBe(BYSTANDER);
  });

  it("rejects an empty question body", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { body: "   " })).toThrow(/question text is required/i);
  });

  it("rejects a body over the cap instead of truncating", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { body: "x".repeat(DELEGATION_MESSAGE_BODY_MAX_CHARS + 1) }))
      .toThrow(new RegExp(`exceeds ${DELEGATION_MESSAGE_BODY_MAX_CHARS} characters`));
  });

  it("rejects more options than the cap", () => {
    const { store, delegated } = setup();
    const options = Array.from({ length: DELEGATION_MESSAGE_OPTIONS_MAX + 1 }, (_unused, index) => `option-${index}`);
    expect(() => askHappy(store, delegated.task.id, { options, proposedDefault: "option-0" }))
      .toThrow(new RegExp(`capped at ${DELEGATION_MESSAGE_OPTIONS_MAX}`));
  });

  it("rejects an oversized option", () => {
    const { store, delegated } = setup();
    expect(() =>
      askHappy(store, delegated.task.id, {
        options: ["ok", "y".repeat(DELEGATION_MESSAGE_OPTION_MAX_CHARS + 1)],
        proposedDefault: "ok"
      })
    ).toThrow(new RegExp(`option exceeds ${DELEGATION_MESSAGE_OPTION_MAX_CHARS} characters`));
  });

  it("rejects blank options", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { options: ["ok", "  "], proposedDefault: "ok" }))
      .toThrow(/options must be non-empty/i);
  });

  it("rejects a proposedDefault outside the supplied options", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { proposedDefault: "carrier-pigeon" }))
      .toThrow(/proposedDefault must be one of the supplied options/);
  });

  it("rejects an oversized proposedDefault", () => {
    const { store, delegated } = setup();
    expect(() =>
      askHappy(store, delegated.task.id, {
        options: undefined,
        proposedDefault: "z".repeat(DELEGATION_MESSAGE_DEFAULT_MAX_CHARS + 1)
      })
    ).toThrow(new RegExp(`exceeds ${DELEGATION_MESSAGE_DEFAULT_MAX_CHARS} characters`));
  });

  it("requires a proposedDefault when a TTL is set — the asker must be able to proceed on expiry", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { options: undefined, proposedDefault: undefined, ttlMinutes: 10 }))
      .toThrow(/TTL requires a proposedDefault/);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("rejects non-positive/non-finite ttlMinutes (%s)", (ttlMinutes) => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { ttlMinutes })).toThrow(/ttlMinutes must be a positive number/);
  });

  it("rejects an actor that is neither the creator nor the assignee", () => {
    const { store, delegated } = setup();
    expect(() => askHappy(store, delegated.task.id, { actorId: BYSTANDER, surface: "hermes" }))
      .toThrow(/only the task creator or assigned actor may ask a question/);
  });

  it("rejects asking on a settled task", () => {
    const { store, delegated } = setup();
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, status: "succeeded", now: NOW });
    expect(() => askHappy(store, delegated.task.id)).toThrow(/is succeeded; cannot ask a question on a settled task/);
  });

  it("rejects asking on a finished run even while the task is open", () => {
    const { store, delegated } = setup();
    store.finishRun({ ...SCOPE, runId: delegated.run.id, actorId: ORCHESTRATOR, now: NOW });
    expect(() => askHappy(store, delegated.task.id)).toThrow(/cannot ask a question on a finished run/);
  });

  it("rejects an unknown task", () => {
    const { store } = setup();
    expect(() => askHappy(store, "task_missing")).toThrow(/Workflow task task_missing not found in scope/);
  });

  it("returns the existing message, receipt, and run event on an idempotent replay", () => {
    const { store, delegated } = setup();
    const first = askHappy(store, delegated.task.id, { idempotencyKey: "ask-once" });
    const replay = askHappy(store, delegated.task.id, { idempotencyKey: "ask-once" });

    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(replay.runEvent.id).toBe(first.runEvent.id);
    const questions = store.snapshot().delegationMessages.filter((message) => message.taskId === delegated.task.id);
    expect(questions).toHaveLength(1);
  });

  it("rejects a keyed replay whose decision semantics differ from the original question", () => {
    const { store, delegated } = setup();
    const idempotencyKey = "ask-semantic-contract";
    const first = askHappy(store, delegated.task.id, { idempotencyKey });

    expect(() => askHappy(store, delegated.task.id, {
      idempotencyKey,
      options: ["canary", "hard-cut"],
      proposedDefault: "canary",
      blocking: true,
      ttlMinutes: 60
    })).toThrow(/idempotency key replay.*decision semantics/i);

    const questions = store.snapshot().delegationMessages.filter((message) =>
      message.taskId === delegated.task.id && message.kind === "question"
    );
    expect(questions).toHaveLength(1);
    expect(questions[0]?.id).toBe(first.message.id);
    expect(questions[0]).toMatchObject({
      options: ["exponential", "fixed"],
      proposedDefault: "exponential"
    });
  });

  it("does not deduplicate a question against guidance that reused the same idempotency key", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id, {
      actorId: DELEGATE,
      surface: "codex",
      idempotencyKey: "shared-dialogue-key"
    });

    const question = askHappy(store, delegated.task.id, { idempotencyKey: "shared-dialogue-key" });

    expect(question.existing).toBeUndefined();
    expect(question.message.kind).toBe("question");
    expect(question.message.id).not.toBe(guidance.message.id);
    expect(store.snapshot().delegationMessages.filter((message) => message.taskId === delegated.task.id))
      .toHaveLength(2);
  });

  it("stays durable-spine-only when the store has no war-room emitter", () => {
    const { store, delegated } = setup();
    const bare: DelegationMessageStore = {
      snapshot: () => store.snapshot(),
      appendDelegationMessage: (message) => store.appendDelegationMessage(message),
      appendReceipt: (receipt) => store.appendReceipt(receipt),
      recordRunEvent: (input) => store.recordRunEvent(input)
    };
    const result = askDelegationQuestionOnStore(bare, {
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      body: "Proceed without realtime fanout?",
      now: NOW
    });
    expect(result.message.status).toBe("pending");
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "delegation_question_asked")).toHaveLength(0);
  });
});

describe("answerDelegationQuestionOnStore", () => {
  it("resolves a pending question via a cross-owner editor seat", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    const answered = store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      surface: "cli",
      messageId: asked.message.id,
      answer: "  exponential — keep parity with the gateway client  ",
      now: minutesAfter(NOW, 1)
    });

    expect(answered.message.status).toBe("answered");
    expect(answered.message.resolution).toBe("answered");
    expect(answered.message.answer).toBe("exponential — keep parity with the gateway client");
    expect(answered.message.resolvedByActorId).toBe(CROSS_OWNER_ANSWERER);
    expect(answered.message.resolvedByUserId).toBe("user_ayse");
    expect(answered.message.resolvedAt).toBe(minutesAfter(NOW, 1));
    expect(answered.message.resolutionReceiptId).toBe(answered.receipt.id);

    expect(answered.separationOfDuties.selfAnswer).toBe(false);
    expect(answered.separationOfDuties.overridden).toBe(false);
    expect(answered.receipt.toolName).toBe("hub_answer_delegation");
    expect(answered.receipt.riskLevel).toBe("write");
    expect(answered.receipt.metadata?.ownerOverride).toBeUndefined();

    expect(answered.runEvent?.eventType).toBe("DelegationQuestionAnswered");
    expect(answered.runEvent?.idempotencyKey).toBe(`delegation-question:${asked.message.id}:answered`);

    const warRoom = store.snapshot().warRoomEvents.filter((event) => event.eventType === "delegation_question_answered");
    expect(warRoom).toHaveLength(1);
  });

  it("rejects a double answer — first resolution wins", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      messageId: asked.message.id,
      answer: "exponential",
      now: minutesAfter(NOW, 1)
    });
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        messageId: asked.message.id,
        answer: "fixed",
        now: minutesAfter(NOW, 2)
      })
    ).toThrow(/is already answered/);
  });

  it("rejects an answer after the TTL passed — the asker has proceeded with its default", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        messageId: asked.message.id,
        answer: "fixed",
        now: minutesAfter(NOW, 6)
      })
    ).toThrow(/already expired; the asker proceeded with its proposed default/);
  });

  it("enforces separation of duties: the asker's owner cannot answer without an override", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    // agent_claude_code and agent_codex share user_avenox — a self-answer in SoD terms.
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: ORCHESTRATOR,
        messageId: asked.message.id,
        answer: "exponential",
        now: minutesAfter(NOW, 1)
      })
    ).toThrow(/Separation of duties: user user_avenox owns the actor that asked/);
  });

  it("permits a solo-owner self-answer via ownerOverride and records it on the receipt", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    const answered = store.answerDelegationQuestion({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      messageId: asked.message.id,
      answer: "exponential",
      ownerOverride: true,
      now: minutesAfter(NOW, 1)
    });
    expect(answered.message.status).toBe("answered");
    expect(answered.separationOfDuties.selfAnswer).toBe(true);
    expect(answered.separationOfDuties.overridden).toBe(true);
    expect(answered.receipt.metadata?.ownerOverride).toBe(true);
  });

  it.each([1, "true", {}, [true]])("requires literal true for a self-answer override (%j)", (ownerOverride) => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    expect(() => store.answerDelegationQuestion({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      messageId: asked.message.id,
      answer: "exponential",
      ownerOverride: ownerOverride as boolean,
      now: minutesAfter(NOW, 1)
    })).toThrow(/Separation of duties/);
  });

  it("requires write privilege — a viewer seat cannot answer", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: VIEWER_ACTOR,
        messageId: asked.message.id,
        answer: "exponential",
        now: minutesAfter(NOW, 1)
      })
    ).toThrow(/requires write privilege \(editor or above\)/);
  });

  it("rejects a decidedBy that does not own the acting actor", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        messageId: asked.message.id,
        answer: "exponential",
        decidedBy: "user_avenox",
        now: minutesAfter(NOW, 1)
      })
    ).toThrow(/decidedBy must match the acting actor owner/);
  });

  it("rejects answering guidance", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    expect(() =>
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        messageId: guidance.message.id,
        answer: "ack",
        now: minutesAfter(NOW, 1)
      })
    ).toThrow(/is guidance; acknowledge it instead of answering/);
  });

  it("rejects an empty answer and an oversized answer", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    const base = { ...SCOPE, actorId: CROSS_OWNER_ANSWERER, messageId: asked.message.id, now: minutesAfter(NOW, 1) };
    expect(() => store.answerDelegationQuestion({ ...base, answer: "  " })).toThrow(/answer text is required/i);
    expect(() => store.answerDelegationQuestion({ ...base, answer: "a".repeat(DELEGATION_MESSAGE_ANSWER_MAX_CHARS + 1) }))
      .toThrow(new RegExp(`exceeds ${DELEGATION_MESSAGE_ANSWER_MAX_CHARS} characters`));
  });

  it("still resolves the row when the run finished first, skipping only the timeline append", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    store.finishRun({ ...SCOPE, runId: delegated.run.id, actorId: ORCHESTRATOR, now: minutesAfter(NOW, 1) });
    const answered = store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      messageId: asked.message.id,
      answer: "exponential",
      now: minutesAfter(NOW, 2)
    });
    expect(answered.message.status).toBe("answered");
    expect(answered.runEvent).toBeUndefined();
  });

  it("rejects an unknown message", () => {
    const { store } = setup();
    expect(() =>
      store.answerDelegationQuestion({ ...SCOPE, actorId: CROSS_OWNER_ANSWERER, messageId: "msg_missing", answer: "x" })
    ).toThrow(/Delegation message msg_missing not found in scope/);
  });
});

describe("enforceDelegationAnswerSeparationOfDuties / resolveDelegationAnswerPrincipal", () => {
  it("passes for distinct owning users", () => {
    const { store } = setup();
    const context = enforceDelegationAnswerSeparationOfDuties(store.snapshot(), {
      messageId: "msg_x",
      askerWorkspaceId: WS,
      askerActorId: DELEGATE,
      answeredByUserId: "user_ayse"
    });
    expect(context).toEqual({ askerUserId: "user_avenox", selfAnswer: false, overridden: false });
  });

  it("fails closed when the asker cannot be resolved", () => {
    const { store } = setup();
    expect(() =>
      enforceDelegationAnswerSeparationOfDuties(store.snapshot(), {
        messageId: "msg_x",
        askerWorkspaceId: WS,
        answeredByUserId: "user_ayse"
      })
    ).toThrow(/cannot be resolved, so the answer cannot be confirmed as independent/);
  });

  it("records an override on an unresolved asker only when explicitly requested", () => {
    const { store } = setup();
    const context = enforceDelegationAnswerSeparationOfDuties(store.snapshot(), {
      messageId: "msg_x",
      askerWorkspaceId: WS,
      answeredByUserId: "user_ayse",
      ownerOverride: true
    });
    expect(context.selfAnswer).toBe(true);
    expect(context.overridden).toBe(true);
  });

  it("resolves the answering principal for an editor seat and rejects decidedBy mismatches", () => {
    const { store } = setup();
    expect(resolveDelegationAnswerPrincipal(store.snapshot(), { workspaceId: WS, actorId: CROSS_OWNER_ANSWERER })).toBe("user_ayse");
    expect(() =>
      resolveDelegationAnswerPrincipal(store.snapshot(), { workspaceId: WS, actorId: CROSS_OWNER_ANSWERER, decidedBy: "user_avenox" })
    ).toThrow(/decidedBy must match the acting actor owner/);
    expect(() => resolveDelegationAnswerPrincipal(store.snapshot(), { workspaceId: WS, actorId: VIEWER_ACTOR }))
      .toThrow(/requires write privilege/);
  });
});

describe("expireDelegationQuestionWithDefaultOnStore", () => {
  it("lets the asker self-resolve to its proposed default once the TTL passed", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const expired = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 6)
    });

    expect(expired.alreadyResolved).toBe(false);
    expect(expired.message.status).toBe("expired");
    expect(expired.message.resolution).toBe("expired-with-default");
    expect(expired.message.answer).toBe("exponential");
    expect(expired.message.resolvedByActorId).toBe(DELEGATE);
    expect(expired.message.resolutionReceiptId).toBe(expired.receipt?.id);

    expect(expired.receipt?.toolName).toBe("hub_answer_delegation");
    expect(expired.receipt?.metadata?.expired).toBe(true);
    expect(expired.runEvent?.eventType).toBe("DelegationQuestionAnswered");
    expect(expired.runEvent?.idempotencyKey).toBe(`delegation-question:${asked.message.id}:expired`);
  });

  it("rejects expiring before the TTL — the TTL is a contract", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 30 });
    expect(() =>
      store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: DELEGATE, messageId: asked.message.id, now: minutesAfter(NOW, 5) })
    ).toThrow(/does not expire until/);
  });

  it("rejects expiry by anyone but the asker", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    expect(() =>
      store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: ORCHESTRATOR, messageId: asked.message.id, now: minutesAfter(NOW, 6) })
    ).toThrow(/can only be expired by its asker \(agent_codex\)/);
  });

  it("rejects expiring a question without a TTL", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: undefined });
    expect(() =>
      store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: DELEGATE, messageId: asked.message.id, now: minutesAfter(NOW, 60) })
    ).toThrow(/has no TTL; it cannot be expired/);
  });

  it("returns the peer answer as alreadyResolved when an answer landed first", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      messageId: asked.message.id,
      answer: "fixed — the gateway retired backoff",
      now: minutesAfter(NOW, 4)
    });
    const expired = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: asked.message.id,
      now: minutesAfter(NOW, 6)
    });
    expect(expired.alreadyResolved).toBe(true);
    expect(expired.message.resolution).toBe("answered");
    expect(expired.message.answer).toBe("fixed — the gateway retired backoff");
    expect(expired.receipt).toBeUndefined();
    expect(expired.runEvent).toBeUndefined();
  });

  // PRM3-2: a durable compare-and-set may hand back the row a peer resolved first instead of
  // throwing. That row wins: the expiry receipt is voided as a lost race, the run and war-room
  // events say so, and the peer's resolution is never overwritten. Every local backend.
  const lostRaceBackends = [
    ["InMemoryHubStore", (dataset: HubDataset) => ({ store: new InMemoryHubStore(dataset), close: () => {} })],
    ["JsonlHubStore", (dataset: HubDataset) => {
      const dir = mkdtempSync(join(tmpdir(), "serai-expiry-race-jsonl-"));
      return { store: new JsonlHubStore(dataset, join(dir, "events.jsonl")) as InMemoryHubStore, close: () => rmSync(dir, { recursive: true, force: true }) };
    }],
    ["SqliteHubStore", (dataset: HubDataset) => {
      const dir = mkdtempSync(join(tmpdir(), "serai-expiry-race-sqlite-"));
      const sqlite = new SqliteHubStore(dataset, join(dir, "hub.sqlite"));
      return { store: sqlite as InMemoryHubStore, close: () => { sqlite.close(); rmSync(dir, { recursive: true, force: true }); } };
    }]
  ] as const;
  const peerResolutions = [
    ["a peer answer", (attempt: DelegationMessage): DelegationMessage => ({
      ...attempt,
      status: "answered",
      answer: "fixed — peer won the durable race",
      resolution: "answered",
      resolvedByActorId: CROSS_OWNER_ANSWERER,
      resolvedSurface: "cli",
      resolvedAt: minutesAfter(NOW, 5),
      resolutionReceiptId: "receipt_peer_answer",
      updatedAt: minutesAfter(NOW, 5)
    })],
    ["a peer expiry under its own receipt", (attempt: DelegationMessage): DelegationMessage => ({
      ...attempt,
      resolvedByActorId: ORCHESTRATOR,
      resolvedSurface: "claude-code",
      resolutionReceiptId: "receipt_peer_expiry"
    })]
  ] as const;

  it.each(lostRaceBackends.flatMap(([backend, open]) => peerResolutions.map(([peer, makePeer]) => ({ backend, open, peer, makePeer }))))(
    "$backend: voids and marks an expiry whose durable compare-and-set returns $peer",
    ({ open, makePeer }) => {
      const seeded = setup();
      const { store, close } = open(structuredClone(seeded.store.snapshot()));
      try {
        const asked = askHappy(store, seeded.delegated.task.id, { ttlMinutes: 5 });
        const append = store.appendDelegationMessage.bind(store);
        let peerRow: DelegationMessage | undefined;
        vi.spyOn(store, "appendDelegationMessage").mockImplementationOnce((attempt) => {
          peerRow = makePeer(attempt);
          append(peerRow);
          return peerRow;
        });

        const expired = store.expireDelegationQuestionWithDefault({
          ...SCOPE,
          actorId: DELEGATE,
          surface: "codex",
          messageId: asked.message.id,
          now: minutesAfter(NOW, 6)
        });

        expect(expired.alreadyResolved).toBe(true);
        expect(expired.message).toEqual(peerRow);
        const expiryReceipt = expired.receipt!;
        expect(expiryReceipt.status).toBe("executed");
        const voidReceipts = store.snapshot().receipts.filter((candidate) =>
          candidate.status === "failed" && candidate.metadata?.voids === expiryReceipt.id
        );
        expect(voidReceipts).toHaveLength(1);
        expect(voidReceipts[0]).toMatchObject({
          toolName: "hub_answer_delegation",
          metadata: { voidReason: "delegation-expiry-lost-race", messageId: asked.message.id }
        });
        expect(expired.runEvent).toMatchObject({
          receiptId: voidReceipts[0]!.id,
          safePayload: { alreadyResolved: true, expiryLostRace: true, resolution: peerRow!.resolution }
        });
        expect(store.snapshot().warRoomEvents).toContainEqual(expect.objectContaining({
          receiptId: voidReceipts[0]!.id,
          safePayload: expect.objectContaining({ alreadyResolved: true, expiryLostRace: true, resolution: peerRow!.resolution })
        }));
        // The proposed default never replaced the peer's resolution.
        expect(store.snapshot().delegationMessages.find((candidate) => candidate.id === asked.message.id)).toEqual(peerRow);
      } finally {
        close();
      }
    }
  );

  it("still lands an expiry the store returns under its own receipt", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const expired = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 6)
    });
    expect(expired.alreadyResolved).toBe(false);
    expect(expired.message).toMatchObject({ status: "expired", resolutionReceiptId: expired.receipt!.id });
    expect(store.snapshot().receipts.some((candidate) => candidate.metadata?.voids === expired.receipt!.id)).toBe(false);
  });

  it("is idempotent: a second expiry reports alreadyResolved", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: DELEGATE, messageId: asked.message.id, now: minutesAfter(NOW, 6) });
    const second = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: asked.message.id,
      now: minutesAfter(NOW, 7)
    });
    expect(second.alreadyResolved).toBe(true);
    expect(second.message.status).toBe("expired");
  });

  it("voids a failed expiry receipt and retries with a fresh event key", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    vi.spyOn(store, "appendDelegationMessage")
      .mockImplementationOnce(() => { throw new Error("forced expiry append failure"); });

    expect(() => store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 6)
    })).toThrow(/forced expiry append failure/);

    expect(store.snapshot().delegationMessages.find((message) => message.id === asked.message.id)?.status)
      .toBe("pending");
    const failedAttempt = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_answer_delegation" &&
      receipt.metadata?.messageId === asked.message.id &&
      receipt.metadata?.expired === true
    );
    const executed = failedAttempt.find((receipt) => receipt.status === "executed");
    expect(failedAttempt).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          voids: executed?.id,
          voidReason: "delegation-expiry-side-effect-failed"
        })
      })
    ]));

    const retry = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 7)
    });
    expect(retry.message).toMatchObject({
      status: "expired",
      resolutionReceiptId: retry.receipt?.id
    });
    expect(retry.runEvent?.idempotencyKey).toBe(`delegation-question:${asked.message.id}:expired:retry:1`);
  });

  it("keeps the append-only run cursor and resync metadata truthful after post-event expiry failure", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const beforeExpirySequence = store.snapshot().runs.find((run) => run.id === delegated.run.id)?.lastSequence ?? 0;
    vi.spyOn(store, "emitWarRoomEvent")
      .mockImplementationOnce(() => { throw new Error("forced post-event expiry failure"); });

    expect(() => store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 6)
    })).toThrow(/forced post-event expiry failure/);

    const failedSnapshot = store.snapshot();
    const failedEvent = failedSnapshot.runEvents.find((event) =>
      event.runId === delegated.run.id &&
      event.idempotencyKey === `delegation-question:${asked.message.id}:expired`
    )!;
    const failedAttemptReceipts = failedSnapshot.receipts.filter((receipt) =>
      receipt.toolName === "hub_answer_delegation" &&
      receipt.metadata?.messageId === asked.message.id &&
      receipt.metadata?.expired === true
    );
    const executedReceipt = failedAttemptReceipts.find((receipt) => receipt.status === "executed");

    expect(failedSnapshot.delegationMessages.find((message) => message.id === asked.message.id)?.status)
      .toBe("pending");
    expect(failedAttemptReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          voids: executedReceipt?.id,
          voidReason: "delegation-expiry-side-effect-failed"
        })
      })
    ]));
    expect(failedEvent.sequence).toBe(beforeExpirySequence + 1);
    expect(failedSnapshot.runs.find((run) => run.id === delegated.run.id)?.lastSequence)
      .toBe(failedEvent.sequence);

    const missingFailedTail: HubDataset = {
      ...failedSnapshot,
      runEvents: failedSnapshot.runEvents.filter((event) => event.id !== failedEvent.id)
    };
    expect(computeDelegationWatchSignal(missingFailedTail, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: beforeExpirySequence,
      now: minutesAfter(NOW, 6)
    })).toMatchObject({
      latestSequence: failedEvent.sequence,
      truncated: true,
      resyncRequired: true
    });

    const retry = store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: asked.message.id,
      now: minutesAfter(NOW, 7)
    });
    expect(retry.runEvent?.sequence).toBe(failedEvent.sequence + 1);
    expect(store.snapshot().runs.find((run) => run.id === delegated.run.id)?.lastSequence)
      .toBe(retry.runEvent?.sequence);
  });

  it.each([
    { label: "caller time", now: "invalid-now", expiresAt: undefined },
    { label: "stored deadline", now: NOW, expiresAt: "corrupted-date" }
  ])("rejects malformed $label before resolving a default or writing evidence", ({ now, expiresAt }) => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 10 });
    if (expiresAt !== undefined) {
      store.appendDelegationMessage({ ...asked.message, expiresAt });
    }
    const before = structuredClone(store.snapshot());

    expect(() => store.expireDelegationQuestionWithDefault({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: asked.message.id,
      now
    })).toThrow(/does not expire until/);

    expect(store.snapshot()).toEqual(before);
  });

  it("rejects expiring guidance", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    expect(() =>
      store.expireDelegationQuestionWithDefault({ ...SCOPE, actorId: ORCHESTRATOR, messageId: guidance.message.id, now: minutesAfter(NOW, 60) })
    ).toThrow(/is guidance; it has no TTL to expire/);
  });
});

describe("sweepExpiredDelegationQuestionsOnStore", () => {
  it.each([
    ["read-only", VIEWER_ACTOR, true],
    ["unseated", "agent_unseated", false]
  ])("rejects a %s actor before selecting expired questions", (_label, actorId, includeExpiredQuestion) => {
    const { store, delegated } = setup();
    if (includeExpiredQuestion) askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const before = structuredClone(store.snapshot());

    expect(() => sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId,
      now: minutesAfter(NOW, 6)
    })).toThrow(/requires a write-privileged seat \(owner, admin, or editor\)/);

    expect(store.snapshot()).toEqual(before);
  });

  it.each(([
    { label: "viewer", role: "viewer", status: "active", got: "viewer" },
    { label: "operator", role: "operator", status: "active", got: "operator" },
    { label: "disabled editor", role: "editor", status: "disabled", got: "no active role" },
    { label: "invited editor", role: "editor", status: "invited", got: "no active role" },
    { label: "unseated actor", role: "editor", status: undefined, got: "no active role" }
  ] as const).flatMap((seat) => [false, true].map((includeExpiredQuestion) => ({ ...seat, includeExpiredQuestion }))))(
    "refuses a $label with expired questions=$includeExpiredQuestion without any mutations",
    ({ role, status, got, includeExpiredQuestion }) => {
      const { store, delegated } = setup();
      if (includeExpiredQuestion) askHappy(store, delegated.task.id, { ttlMinutes: 5 });
      const dataset = store.snapshot();
      const memberIndex = dataset.members.findIndex((member) => member.workspaceId === WS && member.userId === "user_ayse");
      expect(memberIndex).toBeGreaterThanOrEqual(0);
      if (status === undefined) {
        dataset.members.splice(memberIndex, 1);
      } else {
        dataset.members[memberIndex]!.role = role;
        dataset.members[memberIndex]!.status = status;
      }
      const before = structuredClone(dataset);

      expect(() => sweepExpiredDelegationQuestionsOnStore(store, {
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        now: minutesAfter(NOW, 6)
      })).toThrow(`Delegation question sweep requires a write-privileged seat (owner, admin, or editor); got ${got}.`);
      expect(store.snapshot()).toEqual(before);
    }
  );

  it.each(["owner", "admin", "editor"] as const)(
    "lets an %s sweep only due candidates in scope at the frozen clock",
    (role) => {
      const { store, delegated } = setup();
      const actorId = role === "owner" ? ORCHESTRATOR : CROSS_OWNER_ANSWERER;
      if (role !== "owner") {
        store.snapshot().members.find((member) => member.workspaceId === WS && member.userId === "user_ayse")!.role = role;
      }
      const due = askHappy(store, delegated.task.id, { ttlMinutes: 5 }).message;
      const legacy = askHappy(store, delegated.task.id, { ttlMinutes: 5 }).message;
      store.appendDelegationMessage({ ...legacy, proposedDefault: undefined });
      const unselected = askHappy(store, delegated.task.id, { ttlMinutes: 5 }).message;
      const future = askHappy(store, delegated.task.id, { ttlMinutes: 30 }).message;
      const answered = askHappy(store, delegated.task.id, { ttlMinutes: 5 }).message;
      store.answerDelegationQuestion({
        ...SCOPE,
        actorId: CROSS_OWNER_ANSWERER,
        messageId: answered.id,
        answer: "fixed",
        now: minutesAfter(NOW, 1)
      });
      const excluded = [
        { ...due, id: "sweep_foreign_project", projectId: "proj_other" },
        { ...due, id: "sweep_foreign_workspace", workspaceId: "ws_other" },
        { ...due, id: "sweep_other_run", runId: "run_other" }
      ];
      for (const message of excluded) store.appendDelegationMessage(message);
      const untouchedIds = [unselected.id, future.id, answered.id, ...excluded.map((message) => message.id)];
      const untouched = structuredClone(store.snapshot().delegationMessages.filter((message) => untouchedIds.includes(message.id)));
      vi.setSystemTime(new Date(minutesAfter(NOW, 6)));

      const result = sweepExpiredDelegationQuestionsOnStore(store, {
        ...SCOPE,
        actorId,
        runId: delegated.run.id,
        candidateIds: [due.id, legacy.id, future.id, answered.id, ...excluded.map((message) => message.id)]
      });

      expect(result.swept.map((item) => item.message.id).sort()).toEqual([due.id, legacy.id].sort());
      expect(result.swept.find((item) => item.message.id === due.id)?.message).toMatchObject({
        status: "expired", resolution: "expired-with-default", answer: "exponential"
      });
      expect(result.swept.find((item) => item.message.id === legacy.id)?.message).toMatchObject({
        status: "expired", resolution: "expired-unanswerable", answer: null
      });
      for (const item of result.swept) {
        expect(item.receipt).toMatchObject({ actorId, status: "executed", metadata: { sweptBy: "janitor", expired: true } });
      }
      expect(store.snapshot().delegationMessages.filter((message) => untouchedIds.includes(message.id))).toEqual(untouched);
    }
  );

  it("keeps an empty candidate selection read-only for an authorized actor", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const before = structuredClone(store.snapshot());

    expect(sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      candidateIds: [],
      now: minutesAfter(NOW, 6)
    })).toEqual({ swept: [] });
    expect(store.snapshot()).toEqual(before);
  });

  it("finalizes an aged pending question with a janitor receipt", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });

    const swept = sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      now: minutesAfter(NOW, 6)
    });

    expect(swept.swept.map((item) => item.message.id)).toEqual([asked.message.id]);
    expect(swept.swept[0]!.message.status).toBe("expired");
    expect(swept.swept[0]!.message.resolution).toBe("expired-with-default");
    expect(swept.swept[0]!.message.answer).toBe("exponential");
    expect(swept.swept[0]!.receipt?.metadata).toMatchObject({ sweptBy: "janitor", expired: true });
  });

  it("skips unexpired questions", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { ttlMinutes: 30 });

    const swept = sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      now: minutesAfter(NOW, 6)
    });

    expect(swept.swept).toHaveLength(0);
    expect(store.snapshot().delegationMessages.filter((message) => message.kind === "question" && message.status === "pending")).toHaveLength(1);
  });

  it("expires questions without a proposed default as unanswerable", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: undefined });
    store.appendDelegationMessage({ ...asked.message, proposedDefault: undefined, expiresAt: minutesAfter(NOW, 5), updatedAt: NOW });

    const swept = sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      now: minutesAfter(NOW, 6)
    });

    expect(swept.swept).toHaveLength(1);
    expect(swept.swept[0]!.message.status).toBe("expired");
    expect(swept.swept[0]!.message.resolution).toBe("expired-unanswerable");
    expect(swept.swept[0]!.message.answer).toBeNull();

    // jevfix2-0920 C: nobody answered and the asker named no fallback, so the one war-room row
    // a human ever sees about it must not render at `info` beside routine chatter.
    const expiredEvent = store
      .snapshot()
      .warRoomEvents.find((event) => event.safePayload.messageId === asked.message.id && event.eventType === "delegation_question_answered");
    expect(expiredEvent, "an expired question is broadcast to the war room").toBeDefined();
    expect(expiredEvent!.safePayload).toMatchObject({ resolution: "expired-unanswerable", logLevel: "warn" });
    expect(classifyWarRoomExecutionLogLevel(expiredEvent!)).toBe("warn");
    // Nothing failed: the message is `expired` and its receipt `executed`, so the payload must not
    // claim a failure status — `"failed"` is the string the table's error arm keys on.
    expect(expiredEvent!.safePayload.status).toBeUndefined();
    expect(swept.swept[0]!.receipt?.status).toBe("executed");
  });

  it("keeps a question that expired onto its proposed default at info", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    expect(asked.message.proposedDefault).toBeDefined();

    const swept = sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      now: minutesAfter(NOW, 6)
    });

    expect(swept.swept[0]!.message.resolution).toBe("expired-with-default");
    const expiredEvent = store
      .snapshot()
      .warRoomEvents.find((event) => event.safePayload.messageId === asked.message.id && event.eventType === "delegation_question_answered");
    expect(expiredEvent, "an expired question is broadcast to the war room").toBeDefined();
    // The graceful twin: the asker proceeds on its own stated default, so nothing is stuck and
    // the payload stays byte-for-byte what it always was.
    expect(expiredEvent!.safePayload.logLevel).toBeUndefined();
    expect(expiredEvent!.safePayload.status).toBeUndefined();
    expect(expiredEvent!.safePayload.resolution).toBe("expired-with-default");
    expect(classifyWarRoomExecutionLogLevel(expiredEvent!)).toBe("info");
  });

  it("removes a dead-asker orphan from the raw pending set after sweep", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    expect(store.snapshot().delegationMessages.find((message) => message.id === asked.message.id)?.status).toBe("pending");

    sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      now: minutesAfter(NOW, 6)
    });

    expect(store.snapshot().delegationMessages.find((message) => message.id === asked.message.id)?.status).toBe("expired");
    expect(store.snapshot().delegationMessages.filter((message) => message.kind === "question" && message.status === "pending")).toHaveLength(0);
  });
});

describe("issueDelegationGuidanceOnStore", () => {
  it("lets the task creator issue pending guidance with receipt + run event + war-room emission", () => {
    const { store, delegated } = setup();
    const result = adviseHappy(store, delegated.task.id);

    expect(result.message.kind).toBe("guidance");
    expect(result.message.status).toBe("pending");
    expect(result.message.authorActorId).toBe(ORCHESTRATOR);
    expect(result.message.options).toEqual([]);
    expect(result.receipt.toolName).toBe("hub_advise_delegation");
    expect(result.receipt.riskLevel).toBe("write");
    expect(result.runEvent.eventType).toBe("DelegationGuidanceIssued");
    expect(result.runEvent.idempotencyKey).toBe(`delegation-guidance:${result.message.id}:issued`);
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "delegation_guidance_issued")).toHaveLength(1);
  });

  it("lets a write-privileged non-creator advise", () => {
    const { store, delegated } = setup();
    const result = adviseHappy(store, delegated.task.id, { actorId: CROSS_OWNER_ANSWERER, surface: "cli" });
    expect(result.message.authorActorId).toBe(CROSS_OWNER_ANSWERER);
  });

  it("rejects a viewer seat", () => {
    const { store, delegated } = setup();
    expect(() => adviseHappy(store, delegated.task.id, { actorId: VIEWER_ACTOR, surface: "cli" }))
      .toThrow(/requires the task creator or a write-privileged seat/);
  });

  it("rejects a decidedBy that does not own the acting actor", () => {
    const { store, delegated } = setup();
    expect(() => adviseHappy(store, delegated.task.id, { actorId: CROSS_OWNER_ANSWERER, decidedBy: "user_avenox" }))
      .toThrow(/decidedBy must match the acting actor owner/);
  });

  it("rejects a decidedBy that does not own the task creator actor", () => {
    const { store, delegated } = setup();
    expect(() => adviseHappy(store, delegated.task.id, { actorId: ORCHESTRATOR, decidedBy: "user_ayse" }))
      .toThrow(/decidedBy must match the acting actor owner/);
  });

  it("rejects advising a settled task or a finished run", () => {
    const { store, delegated } = setup();
    store.finishRun({ ...SCOPE, runId: delegated.run.id, actorId: ORCHESTRATOR, now: NOW });
    expect(() => adviseHappy(store, delegated.task.id)).toThrow(/cannot advise a finished run/);

    const second = setup();
    second.store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: second.delegated.task.id, status: "failed", error: "boom", now: NOW });
    expect(() => adviseHappy(second.store, second.delegated.task.id)).toThrow(/cannot advise a settled delegation/);
  });

  it("rejects empty and oversized guidance", () => {
    const { store, delegated } = setup();
    expect(() => adviseHappy(store, delegated.task.id, { body: " " })).toThrow(/guidance text is required/i);
    expect(() => adviseHappy(store, delegated.task.id, { body: "g".repeat(DELEGATION_MESSAGE_BODY_MAX_CHARS + 1) }))
      .toThrow(new RegExp(`exceeds ${DELEGATION_MESSAGE_BODY_MAX_CHARS} characters`));
  });

  it("returns the existing guidance on an idempotent replay", () => {
    const { store, delegated } = setup();
    const first = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-once" });
    const replay = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-once" });
    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(store.snapshot().delegationMessages.filter((message) => message.kind === "guidance")).toHaveLength(1);
  });

  it("repairs a missing run event on replay without posting a second guidance message", () => {
    const { store, delegated } = setup();
    const first = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-event" });
    const dataset = store.snapshot();
    const eventIndex = dataset.runEvents.findIndex((event) => event.id === first.runEvent.id);
    expect(eventIndex).toBeGreaterThanOrEqual(0);
    dataset.runEvents.splice(eventIndex, 1);
    const eventCountBeforeReplay = dataset.runEvents.length;

    const replay = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-event" });

    expect(replay.existing).toBe(true);
    expect(replay.message.id).toBe(first.message.id);
    expect(replay.runEvent).toMatchObject({
      eventType: "DelegationGuidanceIssued",
      idempotencyKey: `delegation-guidance:${first.message.id}:issued`,
      receiptId: first.receipt.id
    });
    expect(store.snapshot().runEvents).toHaveLength(eventCountBeforeReplay + 1);
    expect(store.snapshot().delegationMessages.filter((message) => message.kind === "guidance")).toHaveLength(1);
  });

  // Records the order of the two writes a replay repair may make, on the real store primitives.
  class WriteOrderStore extends InMemoryHubStore {
    writes: string[] = [];
    override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
      this.writes.push(`receipt:${receipt.id}`);
      return super.appendReceipt(receipt);
    }
    override recordRunEvent(input: Parameters<InMemoryHubStore["recordRunEvent"]>[0]) {
      this.writes.push(`run-event:${input.idempotencyKey ?? input.eventType}`);
      return super.recordRunEvent(input);
    }
  }

  function setupWriteOrder() {
    const store = new WriteOrderStore(createDemoDataset());
    store.snapshot().actors.push(echoActor());
    const delegated = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Port the retry helper into the new queue module and keep the public API stable.",
      source: "bridge-test",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      now: NOW
    });
    const first = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-order" });
    return { store, delegated, first };
  }

  function dropRunEvent(store: InMemoryHubStore, eventId: string): void {
    const runEvents = store.snapshot().runEvents;
    const index = runEvents.findIndex((event) => event.id === eventId);
    expect(index).toBeGreaterThanOrEqual(0);
    runEvents.splice(index, 1);
  }

  it("re-appends the held receipt before it records the repaired run event", () => {
    const { store, delegated, first } = setupWriteOrder();
    dropRunEvent(store, first.runEvent.id);
    const receiptsBefore = store.snapshot().receipts.length;
    store.writes = [];

    const replay = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-order" });

    // The receipt is the run event's foreign-key prerequisite: it is re-armed first, and the
    // re-append returns the receipt already held rather than minting another.
    expect(store.writes).toEqual([
      `receipt:${first.receipt.id}`,
      `run-event:delegation-guidance:${first.message.id}:issued`
    ]);
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(replay.runEvent.receiptId).toBe(first.receipt.id);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("repairs the run event once: further replays write nothing and return the repaired event", () => {
    const { store, delegated, first } = setupWriteOrder();
    dropRunEvent(store, first.runEvent.id);
    const repaired = adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-order" });
    const snapshot = store.snapshot();
    const counts = {
      runEvents: snapshot.runEvents.length,
      receipts: snapshot.receipts.length,
      messages: snapshot.delegationMessages.length
    };
    store.writes = [];

    const replays = [0, 1, 2].map(() => adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-order" }));

    expect(store.writes).toEqual([]);
    for (const replay of replays) {
      expect(replay).toMatchObject({
        existing: true,
        message: { id: first.message.id },
        receipt: { id: first.receipt.id },
        runEvent: { id: repaired.runEvent.id }
      });
    }
    const after = store.snapshot();
    expect({
      runEvents: after.runEvents.length,
      receipts: after.receipts.length,
      messages: after.delegationMessages.length
    }).toEqual(counts);
    expect(after.runEvents.filter(
      (event) => event.idempotencyKey === `delegation-guidance:${first.message.id}:issued`
    )).toHaveLength(1);
  });

  it("still refuses a replay whose receipt is missing, without recording a run event", () => {
    const { store, delegated, first } = setupWriteOrder();
    dropRunEvent(store, first.runEvent.id);
    const receipts = store.snapshot().receipts;
    receipts.splice(receipts.findIndex((receipt) => receipt.id === first.receipt.id), 1);
    const runEventsBefore = store.snapshot().runEvents.length;
    store.writes = [];

    expect(() => adviseHappy(store, delegated.task.id, { idempotencyKey: "advise-repair-order" }))
      .toThrow(new RegExp(`^Delegation guidance ${first.message.id} exists but its receipt/run event is missing\\.$`));

    expect(store.writes).toEqual([]);
    expect(store.snapshot().runEvents).toHaveLength(runEventsBefore);
    expect(store.snapshot().delegationMessages.filter((message) => message.kind === "guidance")).toHaveLength(1);
  });
});

describe("acknowledgeDelegationGuidanceOnStore", () => {
  it("lets the assigned delegate acknowledge guidance with an ack note", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    const acked = store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      messageId: guidance.message.id,
      note: "Will reuse backoff util in phase 2.",
      now: minutesAfter(NOW, 1)
    });

    expect(acked.message.status).toBe("acknowledged");
    expect(acked.message.resolution).toBe("acknowledged");
    expect(acked.message.resolvedByActorId).toBe(DELEGATE);
    expect(acked.message.metadata?.ackNote).toBe("Will reuse backoff util in phase 2.");
    expect(acked.committed).toBe(true);
    expect(acked.receipt.toolName).toBe("hub_acknowledge_delegation");
    expect(acked.receipt.riskLevel).toBe("read");
    expect(acked.runEvent?.eventType).toBe("DelegationGuidanceAcknowledged");
    expect(acked.runEvent?.idempotencyKey).toBe(`delegation-guidance:${guidance.message.id}:acked`);
  });

  it("lets a non-creator actor acknowledge guidance as the self-selected delegate on an unassigned task", () => {
    const { store, delegated } = setupUnassigned();
    const guidance = adviseHappy(store, delegated.task.id);
    const acked = store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: BYSTANDER,
      surface: "hermes",
      messageId: guidance.message.id,
      now: minutesAfter(NOW, 1)
    });

    expect(acked.message.status).toBe("acknowledged");
    expect(acked.message.resolvedByActorId).toBe(BYSTANDER);
  });

  it("rejects acknowledgment by anyone but the assigned delegate — including the creator", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    expect(() =>
      store.acknowledgeDelegationGuidance({ ...SCOPE, actorId: ORCHESTRATOR, messageId: guidance.message.id })
    ).toThrow(/is assigned to agent_codex; agent_claude_code cannot acknowledge guidance/);
  });

  it("returns the committed acknowledgment on a same-actor replay without duplicate evidence", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    const first = store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: guidance.message.id,
      now: minutesAfter(NOW, 1)
    });
    const receiptCount = store.snapshot().receipts.length;
    const eventCount = store.snapshot().runEvents.length;
    const replay = store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: guidance.message.id,
      now: minutesAfter(NOW, 2)
    });

    expect(replay).toMatchObject({
      message: { id: first.message.id, status: "acknowledged" },
      receipt: { id: first.receipt.id },
      existing: true,
      deduplicated: true,
      committed: true
    });
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(store.snapshot().runEvents).toHaveLength(eventCount);
  });

  it("rejects an acknowledged guidance replay from a different actor", () => {
    const { store, delegated } = setupUnassigned();
    const guidance = adviseHappy(store, delegated.task.id);
    store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: BYSTANDER,
      messageId: guidance.message.id,
      now: minutesAfter(NOW, 1)
    });
    expect(() =>
      store.acknowledgeDelegationGuidance({
        ...SCOPE,
        actorId: DELEGATE,
        messageId: guidance.message.id,
        now: minutesAfter(NOW, 2)
      })
    ).toThrow(/already acknowledged by agent_hermes/);
  });

  it("rejects acknowledging a question", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    expect(() =>
      store.acknowledgeDelegationGuidance({ ...SCOPE, actorId: DELEGATE, messageId: asked.message.id })
    ).toThrow(/is a question; answer it instead of acknowledging/);
  });

  it("rejects an oversized ack note", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    expect(() =>
      store.acknowledgeDelegationGuidance({
        ...SCOPE,
        actorId: DELEGATE,
        messageId: guidance.message.id,
        note: "n".repeat(DELEGATION_MESSAGE_DEFAULT_MAX_CHARS + 1)
      })
    ).toThrow(new RegExp(`exceeds ${DELEGATION_MESSAGE_DEFAULT_MAX_CHARS} characters`));
  });

  it("still resolves the row when the run finished first, skipping only the timeline append", () => {
    const { store, delegated } = setup();
    const guidance = adviseHappy(store, delegated.task.id);
    store.finishRun({ ...SCOPE, runId: delegated.run.id, actorId: ORCHESTRATOR, now: minutesAfter(NOW, 1) });
    const acked = store.acknowledgeDelegationGuidance({
      ...SCOPE,
      actorId: DELEGATE,
      messageId: guidance.message.id,
      now: minutesAfter(NOW, 2)
    });
    expect(acked.message.status).toBe("acknowledged");
    expect(acked.runEvent).toBeUndefined();
  });
});

describe("noteDelegationProgressOnStore", () => {
  it("records a run event and war-room emission with no receipt and no message row", () => {
    const { store, delegated } = setup();
    const receiptsBefore = store.snapshot().receipts.length;
    const messagesBefore = store.snapshot().delegationMessages.length;

    const result = store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      note: "  Queue port compiles; starting tests.  ",
      now: minutesAfter(NOW, 1)
    });

    // A note on a running task ALWAYS carries its run event (pending is only for run-less tasks).
    expect(result.runEvent).toBeDefined();
    expect(result.runEvent?.eventType).toBe("DelegationProgressNoted");
    expect(result.runEvent?.runId).toBe(delegated.run.id);
    // Broadcast-safe envelope carries a preview only; the full note rides in metadata.
    expect(result.runEvent?.safePayload?.notePreview).toBe("Queue port compiles; starting tests.");
    expect(result.runEvent?.safePayload?.note).toBeUndefined();
    expect(result.runEvent?.metadata?.note).toBe("Queue port compiles; starting tests.");
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
    expect(store.snapshot().delegationMessages.length).toBe(messagesBefore);
    expect(store.snapshot().warRoomEvents.filter((event) => event.eventType === "delegation_progress_noted")).toHaveLength(1);
  });

  it("truncates the safe-envelope preview while metadata keeps the full note", () => {
    const { store, delegated } = setup();
    const longNote = "n".repeat(400);

    const result = store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      note: longNote,
      now: minutesAfter(NOW, 1)
    });

    expect(result.runEvent).toBeDefined();
    const previewText = String(result.runEvent?.safePayload?.notePreview);
    expect(previewText.length).toBeLessThan(longNote.length);
    expect(previewText.endsWith("…")).toBe(true);
    expect(result.runEvent?.metadata?.note).toBe(longNote);
  });

  // G193: a note naming the checked-in placeholder vault ref came back intact in metadata.note
  // (surgical embedding redactor) but as a BARE marker in the war-room broadcast, because
  // sanitizeWarRoomText collapsed the whole string on the first secret-pattern hit. The two
  // redactors must agree on the prose; only the matched span may differ.
  it("keeps the war-room preview's prose aligned with the metadata note when a ref-shaped token appears", () => {
    const { store, delegated } = setup();
    const note = `Wired the connector; credential stays as ${["vault:/", "/serai/example-ref"].join("")} per the runbook.`;

    const result = store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      surface: "codex",
      taskId: delegated.task.id,
      note,
      now: minutesAfter(NOW, 1)
    });

    const broadcast = store.snapshot().warRoomEvents.find((event) => event.eventType === "delegation_progress_noted");
    expect(result.runEvent?.metadata?.note).toBe(note);
    expect(broadcast?.safeTitle).toContain("Wired the connector");
    expect(String(broadcast?.safePayload?.notePreview)).toContain("per the runbook.");
    // The ref-shaped span itself is still replaced — surgical, not permissive.
    expect(String(broadcast?.safePayload?.notePreview)).toContain("[redacted]");
    expect(String(broadcast?.safePayload?.notePreview)).not.toContain("example-ref");
  });

  it("rejects empty and oversized notes", () => {
    const { store, delegated } = setup();
    const base = { ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id };
    expect(() => store.noteDelegationProgress({ ...base, note: "  " })).toThrow(/progress note text is required/i);
    expect(() => store.noteDelegationProgress({ ...base, note: "p".repeat(DELEGATION_PROGRESS_NOTE_MAX_CHARS + 1) }))
      .toThrow(new RegExp(`exceeds ${DELEGATION_PROGRESS_NOTE_MAX_CHARS} characters`));
  });

  it("rejects non-participants and settled work", () => {
    const { store, delegated } = setup();
    expect(() =>
      store.noteDelegationProgress({ ...SCOPE, actorId: BYSTANDER, taskId: delegated.task.id, note: "lurking" })
    ).toThrow(/only the task creator or assigned actor may post a progress note/);

    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, status: "succeeded", now: NOW });
    expect(() =>
      store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: "late" })
    ).toThrow(/progress notes attach to live work/);
  });

  it("rejects noting progress on a finished run", () => {
    const { store, delegated } = setup();
    store.finishRun({ ...SCOPE, runId: delegated.run.id, actorId: ORCHESTRATOR, now: NOW });
    expect(() =>
      store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: "late" })
    ).toThrow(/cannot note progress on a finished run/);
  });

  describe("check-in gate (waiting_agent → running)", () => {
    function taskStatus(store: InMemoryHubStore, taskId: string): string | undefined {
      return store.snapshot().workflowTasks.find((task) => task.id === taskId)?.status;
    }

    it("flips the task to running on the first check-in and syncs the delegation record", () => {
      const { store, delegated } = setup();
      expect(delegated.task.status).toBe("waiting_agent");

      const first = store.noteDelegationProgress({
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex",
        taskId: delegated.task.id,
        note: "checked in",
        now: minutesAfter(NOW, 1)
      });

      expect(first.checkedIn).toBe(true);
      expect(first).toMatchObject({
        newlyCheckedIn: true,
        checkInStatus: "newly-checked-in",
        progressRecorded: true,
        deduplicated: false
      });
      expect(taskStatus(store, delegated.task.id)).toBe("running");
      const record = store.snapshot().delegationRecords.find((item) => item.id === delegated.delegation.id);
      expect(record?.status).toBe("running");
    });

    it("treats a non-creator progress note as delegate check-in for an unassigned task", () => {
      const { store, delegated } = setupUnassigned();
      expect(delegated.task.assignedActorId).toBeUndefined();
      expect(delegated.task.status).toBe("waiting_agent");

      const result = store.noteDelegationProgress({
        ...SCOPE,
        actorId: BYSTANDER,
        surface: "hermes",
        taskId: delegated.task.id,
        note: "checked in",
        now: minutesAfter(NOW, 1)
      });

      expect(result.checkedIn).toBe(true);
      expect(result).toMatchObject({ newlyCheckedIn: true, checkInStatus: "newly-checked-in" });
      expect(taskStatus(store, delegated.task.id)).toBe("running");
    });

    it("reports an already-checked-in state without re-firing the transition on later notes", () => {
      const { store, delegated } = setup();
      store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, surface: "codex", taskId: delegated.task.id, note: "checked in", now: minutesAfter(NOW, 1) });
      const second = store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, surface: "codex", taskId: delegated.task.id, note: "milestone 1", now: minutesAfter(NOW, 2) });

      expect(second.checkedIn).toBe(true);
      expect(second).toMatchObject({
        newlyCheckedIn: false,
        checkInStatus: "already-checked-in",
        progressRecorded: true,
        deduplicated: false
      });
      expect(taskStatus(store, delegated.task.id)).toBe("running");
    });

    it("reports a direct same-key replay as a durable deduplicated milestone", () => {
      const { store, delegated } = setup();
      const input = {
        ...SCOPE,
        actorId: DELEGATE,
        surface: "codex" as const,
        taskId: delegated.task.id,
        note: "checked in",
        idempotencyKey: "direct-progress-replay-01",
        now: minutesAfter(NOW, 1)
      };
      const first = store.noteDelegationProgress(input);
      const replay = store.noteDelegationProgress({ ...input, now: minutesAfter(NOW, 2) });

      expect(first).toMatchObject({ checkedIn: true, deduplicated: false });
      expect(replay).toMatchObject({
        runEvent: { id: first.runEvent?.id },
        checkedIn: true,
        newlyCheckedIn: false,
        checkInStatus: "already-checked-in",
        progressRecorded: true,
        deduplicated: true
      });
      expect(store.snapshot().runEvents.filter((event) => event.idempotencyKey === input.idempotencyKey)).toHaveLength(1);
    });

    it("allows a same-task/type/actor creator annotation replay without checking in the delegate", () => {
      const { store, delegated } = setup();
      const input = {
        ...SCOPE,
        actorId: ORCHESTRATOR,
        surface: "claude-code" as const,
        taskId: delegated.task.id,
        note: "creator annotation",
        idempotencyKey: "direct-creator-replay-01",
        now: minutesAfter(NOW, 1)
      };
      const first = store.noteDelegationProgress(input);
      const replay = store.noteDelegationProgress({ ...input, now: minutesAfter(NOW, 2) });

      expect(first).toMatchObject({ checkedIn: false, progressRecorded: true, deduplicated: false });
      expect(replay).toMatchObject({
        runEvent: { id: first.runEvent?.id },
        checkedIn: false,
        newlyCheckedIn: false,
        checkInStatus: "not-checked-in",
        progressRecorded: true,
        deduplicated: true
      });
      expect(taskStatus(store, delegated.task.id)).toBe("waiting_agent");
    });

    it.each(["sibling-task", "unrelated-type", "cross-actor"] as const)(
      "rejects a direct same-run/key %s collision without mutating task progress",
      (collisionKind) => {
        const { store, delegated } = setup();
        const idempotencyKey = `direct-progress-collision-${collisionKind}`;
        const eventType = collisionKind === "unrelated-type" ? "ToolRequested" : "DelegationProgressNoted";
        const eventActor = collisionKind === "cross-actor" ? ORCHESTRATOR : DELEGATE;
        const eventTaskId = collisionKind === "sibling-task" ? "sibling-task-id" : delegated.task.id;
        const existing = store.recordRunEvent({
          ...SCOPE,
          runId: delegated.run.id,
          actorId: eventActor,
          surface: eventActor === DELEGATE ? "codex" : "claude-code",
          eventType,
          idempotencyKey,
          safePayload: {
            taskId: eventTaskId,
            delegationId: delegated.task.delegationId,
            notePreview: "existing operation"
          }
        });
        const eventsBefore = store.snapshot().runEvents.length;

        let collision: unknown;
        try {
          store.noteDelegationProgress({
            ...SCOPE,
            actorId: DELEGATE,
            surface: "codex",
            taskId: delegated.task.id,
            note: "must not reuse the colliding key",
            idempotencyKey
          });
        } catch (error) {
          collision = error;
        }

        expect(collision).toMatchObject({
          code: "delegation_progress_idempotency_collision",
          progressRecorded: false,
          idempotencyCollision: true,
          existingEventId: existing.id
        });
        expect((collision as Error).message).toMatch(/idempotency collision.*No progress was recorded/i);
        expect(store.snapshot().runEvents).toHaveLength(eventsBefore);
        expect(taskStatus(store, delegated.task.id)).toBe("waiting_agent");
      }
    );

    it("never bypasses an approval gate: a note on waiting_approval leaves the status unchanged", () => {
      const { store, delegated } = setup();
      const live = store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)!;
      store.appendWorkflowTask({ ...live, status: "waiting_approval" });

      const result = store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, surface: "codex", taskId: delegated.task.id, note: "checked in", now: minutesAfter(NOW, 1) });

      expect(result.checkedIn).toBe(false);
      expect(result).toMatchObject({ newlyCheckedIn: false, checkInStatus: "not-checked-in", progressRecorded: true });
      expect(taskStatus(store, delegated.task.id)).toBe("waiting_approval");
    });

    it("does NOT check in the delegate when the creator/orchestrator posts the note", () => {
      const { store, delegated } = setup();
      expect(delegated.task.status).toBe("waiting_agent");

      // The creator may annotate the timeline, but their note must not masquerade as
      // the delegate making first hub contact.
      const result = store.noteDelegationProgress({
        ...SCOPE,
        actorId: ORCHESTRATOR,
        surface: "claude-code",
        taskId: delegated.task.id,
        note: "orchestrator annotation",
        now: minutesAfter(NOW, 1)
      });

      expect(result.checkedIn).toBe(false);
      expect(result).toMatchObject({ newlyCheckedIn: false, checkInStatus: "not-checked-in", progressRecorded: true });
      // Still a never-checked-in zombie until the real delegate makes contact.
      expect(taskStatus(store, delegated.task.id)).toBe("waiting_agent");
      const record = store.snapshot().delegationRecords.find((item) => item.id === delegated.delegation.id);
      expect(record?.status).not.toBe("running");
    });

    it("still checks in via a later delegate note posted after a creator note", () => {
      const { store, delegated } = setup();
      store.noteDelegationProgress({ ...SCOPE, actorId: ORCHESTRATOR, surface: "claude-code", taskId: delegated.task.id, note: "annotation", now: minutesAfter(NOW, 1) });
      expect(taskStatus(store, delegated.task.id)).toBe("waiting_agent");

      const delegateNote = store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, surface: "codex", taskId: delegated.task.id, note: "checked in", now: minutesAfter(NOW, 2) });

      expect(delegateNote.checkedIn).toBe(true);
      expect(delegateNote).toMatchObject({ newlyCheckedIn: true, checkInStatus: "newly-checked-in" });
      expect(taskStatus(store, delegated.task.id)).toBe("running");
    });
  });
});

describe("listDelegationMessagesFromDataset / readDelegationMessageFromDataset", () => {
  it.each([NaN, Infinity, -Infinity])("uses the configured message window for nonfinite limit %s", (limit) => {
    const { store, delegated } = setup();
    const defaultLimit = knobNumber("delegation.messageListDefaultLimit");
    const authored = Array.from({ length: defaultLimit + 3 }, (_, index) =>
      adviseHappy(store, delegated.task.id, { body: `Guidance ${index}`, now: minutesAfter(NOW, index) }).message);
    const input = { ...SCOPE, taskId: delegated.task.id, kind: "guidance" as const };
    const result = listDelegationMessagesFromDataset(store.snapshot(), { ...input, limit });
    expect(result.totalCount).toBe(authored.length);
    expect(result.messages.map((message) => message.id)).toEqual(authored.slice(0, defaultLimit).map((message) => message.id));
    for (const [finiteLimit, count] of [
      [0, 0], [-1, 0], [2.9, 2], [defaultLimit + 3, defaultLimit + 3],
      [Number.MAX_SAFE_INTEGER, defaultLimit + 3]
    ] as const) {
      const finite = listDelegationMessagesFromDataset(store.snapshot(), { ...input, limit: finiteLimit });
      expect(finite.totalCount).toBe(authored.length);
      expect(finite.messages.map((message) => message.id)).toEqual(authored.slice(0, count).map((message) => message.id));
    }
    expect(listDelegationMessagesFromDataset(store.snapshot(), input).messages).toHaveLength(defaultLimit);
  });

  it("defaults to pending only, oldest first", () => {
    const { store, delegated } = setup();
    const first = askHappy(store, delegated.task.id, { body: "First question?" });
    const second = askHappy(store, delegated.task.id, { body: "Second question?", now: minutesAfter(NOW, 1) });
    const answeredOut = askHappy(store, delegated.task.id, { body: "Resolved question?", now: minutesAfter(NOW, 2) });
    store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      messageId: answeredOut.message.id,
      answer: "resolved",
      now: minutesAfter(NOW, 3)
    });

    const { messages } = listDelegationMessagesFromDataset(store.snapshot(), { ...SCOPE });
    expect(messages.map((message) => message.id)).toEqual([first.message.id, second.message.id]);
  });

  it("filters by status, kind, taskId, runId, and delegationId", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id);
    const guidance = adviseHappy(store, delegated.task.id, { now: minutesAfter(NOW, 1) });
    store.answerDelegationQuestion({
      ...SCOPE,
      actorId: CROSS_OWNER_ANSWERER,
      messageId: asked.message.id,
      answer: "exponential",
      now: minutesAfter(NOW, 2)
    });

    const dataset = store.snapshot();
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, status: ["answered"] }).messages.map((m) => m.id))
      .toEqual([asked.message.id]);
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, kind: "guidance" }).messages.map((m) => m.id))
      .toEqual([guidance.message.id]);
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, taskId: delegated.task.id, status: ["answered", "pending"] }).messages)
      .toHaveLength(2);
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, runId: "run_other" }).messages).toHaveLength(0);
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, delegationId: delegated.delegation.id, status: ["answered", "pending"] }).messages)
      .toHaveLength(2);
  });

  it("projects TTL expiry at read time without mutating the stored row", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { ttlMinutes: 5 });
    const dataset = store.snapshot();
    const later = minutesAfter(NOW, 6);

    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, now: later }).messages).toHaveLength(0);
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE, status: ["expired"], now: later }).messages.map((m) => m.id))
      .toEqual([asked.message.id]);
    // Without a clock the row reads as stored.
    expect(listDelegationMessagesFromDataset(dataset, { ...SCOPE }).messages.map((m) => m.id)).toEqual([asked.message.id]);

    const read = readDelegationMessageFromDataset(dataset, { ...SCOPE, messageId: asked.message.id, now: later });
    expect(read?.status).toBe("expired");
    expect(dataset.delegationMessages.find((m) => m.id === asked.message.id)?.status).toBe("pending");
  });

  it("honors the limit, including zero", () => {
    const { store, delegated } = setup();
    const first = askHappy(store, delegated.task.id, { body: "First?" });
    askHappy(store, delegated.task.id, { body: "Second?", now: minutesAfter(NOW, 1) });
    const dataset = store.snapshot();
    const limited = listDelegationMessagesFromDataset(dataset, { ...SCOPE, limit: 1 });
    expect(limited.messages.map((m) => m.id)).toEqual([first.message.id]);
    expect(limited.totalCount).toBe(2);
    const emptyWindow = listDelegationMessagesFromDataset(dataset, { ...SCOPE, limit: 0 });
    expect(emptyWindow.messages).toHaveLength(0);
    expect(emptyWindow.totalCount).toBe(2);
  });

  it("returns undefined for an unknown message id", () => {
    const { store } = setup();
    expect(readDelegationMessageFromDataset(store.snapshot(), { ...SCOPE, messageId: "msg_missing" })).toBeUndefined();
  });
});

describe("computeDelegationWatchSignal", () => {
  it("requires runId when a sequence cursor is supplied", () => {
    const { store } = setup();
    expect(() =>
      computeDelegationWatchSignal(store.snapshot(), { ...SCOPE, actorId: ORCHESTRATOR, sinceSequence: 3 })
    ).toThrow(/^Delegation watch sinceSequence requires runId — run-event sequences are per-run, not global\.$/);
  });

  it("wakes on a delegate question and excludes the watcher's own questions", () => {
    const { store, delegated } = setup();
    const asked = askHappy(store, delegated.task.id, { now: minutesAfter(NOW, 1) });
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 2)
    });
    expect(signal.attention).toBe(true);
    expect(signal.reason).toBe("question");
    expect(signal.pendingQuestions.map((message) => message.id)).toEqual([asked.message.id]);

    // The orchestrator's own question must not wake its own watch.
    const own = setup();
    askHappy(own.store, own.delegated.task.id, { actorId: ORCHESTRATOR, surface: "claude-code", now: minutesAfter(NOW, 1) });
    const ownSignal = computeDelegationWatchSignal(own.store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 2)
    });
    expect(ownSignal.pendingQuestions).toHaveLength(0);
    expect(ownSignal.reason).toBe("none");
  });

  it("wakes on a question from a same-actor delegate (shared-token fleet), not just cross-actor ones", () => {
    // Local fleets run every lane's CLI with the orchestrator's own agent token, so the
    // delegate's questions are AUTHORED by the watcher's actor id. A plain not-self filter
    // swallowed these in production (3 missed questions, 2 decisions fell to TTL defaults):
    // when the question author IS the task's assigned delegate, it must wake regardless.
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Lane work under the orchestrator's shared token.",
      source: "bridge-test",
      assignedActorId: ORCHESTRATOR,
      assignedSurface: "codex",
      now: NOW
    });
    const asked = askHappy(store, delegated.task.id, {
      actorId: ORCHESTRATOR,
      surface: "codex",
      now: minutesAfter(NOW, 1)
    });
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 2)
    });
    expect(signal.attention).toBe(true);
    expect(signal.reason).toBe("question");
    expect(signal.pendingQuestions.map((message) => message.id)).toEqual([asked.message.id]);
  });

  it("applies the pending-question watch limit after filtering to watched tasks", () => {
    const { store, delegated } = setup();
    const crowdedMessages: DelegationMessage[] = Array.from({ length: 101 }, (_unused, index) => ({
      id: `foreign-question-${index}`,
      taskId: `foreign-task-${index}`,
      runId: `foreign-run-${index}`,
      kind: "question",
      status: "pending",
      authorActorId: DELEGATE,
      authorSurface: "codex",
      body: `Foreign pending question ${index}`,
      options: [],
      safeBody: {},
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      createdAt: minutesAfter(NOW, index),
      updatedAt: minutesAfter(NOW, index)
    }));
    store.snapshot().delegationMessages.push(...crowdedMessages);
    const watchedQuestion = askHappy(store, delegated.task.id, {
      now: minutesAfter(NOW, 200)
    });

    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 201)
    });

    expect(signal.attention).toBe(true);
    expect(signal.reason).toBe("question");
    expect(signal.pendingQuestions.map((message) => message.id)).toEqual([watchedQuestion.message.id]);
  });

  it("wakes on completion past the time cursor and does not re-trigger after the cursor advances", () => {
    const { store, delegated } = setup();
    store.completeWorkflowTask({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: delegated.task.id,
      status: "succeeded",
      safeResult: { summary: "done" },
      now: minutesAfter(NOW, 5)
    });

    const woke = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 6)
    });
    expect(woke.reason).toBe("completion");
    expect(woke.completions.map((task) => task.id)).toEqual([delegated.task.id]);
    expect(woke.completions[0]?.status).toBe("succeeded");
    expect(woke.completions[0]?.safeResult).toEqual({ summary: "done" });
    expect(woke.completions[0]?.resultReceiptId).toBeTruthy();
    expect(woke.latestTime).toBe(minutesAfter(NOW, 5));

    const after = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: woke.latestTime,
      now: minutesAfter(NOW, 7)
    });
    expect(after.attention).toBe(false);
    expect(after.reason).toBe("none");
  });

  it("byte-caps oversized completion safeResult projections with an explicit marker", () => {
    const { store, delegated } = setup();
    store.completeWorkflowTask({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: delegated.task.id,
      status: "succeeded",
      safeResult: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`report${index}`, "x".repeat(4_000)])),
      now: minutesAfter(NOW, 5)
    });

    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 6)
    });
    const projected = signal.completions[0]?.safeResult;
    const reportKeys = Array.from({ length: 20 }, (_, index) => `report${index}`);
    expect(projected).toMatchObject({
      truncated: true,
      originalBytes: expect.any(Number)
    });
    // Every 4,000-unit report was cut by the stored envelope's size cap, so the stored result
    // carries a 20-entry `truncatedFields` marker. The watch projection keeps its first 16
    // entries plus an omitted-count tail, names that compaction like any other array, and
    // never nulls the marker ahead of content: its ~1.2 KB costs one more report here.
    expect(projected?.droppedFields).toEqual(["report0", "report1", "truncatedFields"]);
    const marker = projected?.truncatedFields as Array<Record<string, unknown>>;
    expect(marker).toHaveLength(17);
    expect(marker[0]).toEqual({ path: "report0", originalLength: 4_000, keptLength: 800 });
    expect(marker[16]).toEqual({ truncated: true, omittedItems: 4 });
    expect(projected).not.toHaveProperty("preview");
    expect(reportKeys.every((key) => Object.hasOwn(projected ?? {}, key))).toBe(true);
    expect(reportKeys.some((key) => typeof projected?.[key] === "string")).toBe(true);
    expect(reportKeys.some((key) => projected?.[key] === null)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(projected)).byteLength).toBeLessThanOrEqual(16 * 1024);
  });

  it("never wakes on progress alone but carries the notes in the payload", () => {
    const { store, delegated } = setup();
    store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: delegated.task.id,
      note: "halfway",
      now: minutesAfter(NOW, 1)
    });
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 2)
    });
    expect(signal.attention).toBe(false);
    expect(signal.reason).toBe("none");
    expect(signal.newProgress).toHaveLength(1);
    expect(signal.newProgress[0]?.eventType).toBe("DelegationProgressNoted");
  });

  it("ranks a question above a completion when both are present", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { now: minutesAfter(NOW, 1) });
    const second = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Second delegated lane.",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      now: minutesAfter(NOW, 1)
    });
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: second.task.id, status: "succeeded", now: minutesAfter(NOW, 2) });

    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 3)
    });
    expect(signal.reason).toBe("question");
    expect(signal.completions).toHaveLength(1);
  });

  it("uses per-run sequence cursors in runId mode and advances them past new events", () => {
    const { store, delegated } = setup();
    const baseline = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      now: NOW
    });
    expect(baseline.latestSequence).toBeGreaterThan(0);
    expect(baseline.earliestAvailableSequence).toBe(1);
    expect(baseline.truncated).toBe(false);
    expect(baseline.resyncRequired).toBe(false);
    expect(baseline.latestTime).toBeUndefined();

    askHappy(store, delegated.task.id, { now: minutesAfter(NOW, 1) });
    store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: "tick", now: minutesAfter(NOW, 2) });

    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: baseline.latestSequence,
      now: minutesAfter(NOW, 3)
    });
    expect(signal.reason).toBe("question");
    expect(signal.newProgress).toHaveLength(1);
    expect(signal.latestSequence).toBeGreaterThan(baseline.latestSequence ?? 0);

    const caughtUp = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: signal.latestSequence,
      now: minutesAfter(NOW, 4)
    });
    expect(caughtUp.newProgress).toHaveLength(0);
  });

  it("derives latestSequence from durable run truth and proves a gap against sinceSequence", () => {
    const { store, delegated } = setup();
    store.noteDelegationProgress({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: delegated.task.id,
      note: "window suffix",
      now: minutesAfter(NOW, 1)
    });
    const snapshot = store.snapshot();
    const durableLastSequence = snapshot.runs.find((run) => run.id === delegated.run.id)?.lastSequence ?? 0;
    const windowed = {
      ...snapshot,
      runEvents: snapshot.runEvents.filter((event) => event.runId !== delegated.run.id || event.sequence === durableLastSequence)
    };

    const signal = computeDelegationWatchSignal(windowed, {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: 0,
      now: minutesAfter(NOW, 2)
    });

    expect(signal).toMatchObject({
      earliestAvailableSequence: durableLastSequence,
      latestSequence: durableLastSequence,
      truncated: true,
      resyncRequired: true
    });
  });

  it("detects completion in sequence mode via the DelegationResult event and quiets once the cursor passes it", () => {
    const { store, delegated } = setup();
    const baseline = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      now: NOW
    });
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, status: "failed", error: "flaky", now: minutesAfter(NOW, 1) });

    const woke = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: baseline.latestSequence,
      now: minutesAfter(NOW, 2)
    });
    expect(woke.reason).toBe("completion");
    expect(woke.completions.map((task) => task.status)).toEqual(["failed"]);

    const after = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: woke.latestSequence,
      now: minutesAfter(NOW, 3)
    });
    expect(after.reason).toBe("none");
  });

  it("sequence mode reports only the task whose DelegationResult passed the cursor, not settled siblings (T1-12)", () => {
    const { store, delegated } = setup();
    const sibling = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Second child lane in the same run.",
      source: "bridge-test",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      runId: delegated.run.id,
      now: NOW
    });
    const baseline = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      now: NOW
    });

    // First child settles; the watch reports it once, then the cursor advances past it.
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, status: "succeeded", now: minutesAfter(NOW, 1) });
    const firstWake = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: baseline.latestSequence,
      now: minutesAfter(NOW, 2)
    });
    expect(firstWake.completions.map((task) => task.id)).toEqual([delegated.task.id]);

    // Second child settles AFTER the cursor advanced: only IT is new — the already-settled
    // first child must not be re-reported just because some DelegationResult passed the cursor.
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: sibling.task.id, status: "succeeded", now: minutesAfter(NOW, 3) });
    const secondWake = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      runId: delegated.run.id,
      sinceSequence: firstWake.latestSequence,
      now: minutesAfter(NOW, 4)
    });
    expect(secondWake.completions.map((task) => task.id)).toEqual([sibling.task.id]);
  });

  it("does not wake on a question whose TTL already lapsed — the asker has its default", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { ttlMinutes: 5, now: minutesAfter(NOW, 1) });
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 10)
    });
    expect(signal.pendingQuestions).toHaveLength(0);
    expect(signal.reason).toBe("none");
  });
});

describe("computeDelegationWatchSignal liveness", () => {
  it("flags a delegate with no hub contact past the check-in timeout as stalled", () => {
    const { store, delegated } = setup();
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 6)
    });
    expect(signal.attention).toBe(true);
    expect(signal.reason).toBe("stalled");
    expect(signal.stalledTasks).toHaveLength(1);
    expect(signal.stalledTasks[0]).toMatchObject({
      taskId: delegated.task.id,
      kind: "never-checked-in",
      stalledSince: minutesAfter(NOW, 5)
    });
  });

  it("stays quiet before the check-in deadline and when liveness is off", () => {
    const { store } = setup();
    const early = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 4)
    });
    expect(early.reason).toBe("none");
    expect(early.stalledTasks).toHaveLength(0);

    const off = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      now: minutesAfter(NOW, 600)
    });
    expect(off.reason).toBe("none");
    expect(off.stalledTasks).toHaveLength(0);
  });

  it("treats any delegate-authored event as check-in, then flags silence past the threshold", () => {
    const { store, delegated } = setup();
    store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: "checked in", now: minutesAfter(NOW, 1) });

    const checkedIn = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: minutesAfter(NOW, 1),
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 30)
    });
    expect(checkedIn.stalledTasks).toHaveLength(0);

    const silent = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: minutesAfter(NOW, 1),
      checkinTimeoutMinutes: 5,
      silenceTimeoutMinutes: 20,
      now: minutesAfter(NOW, 30)
    });
    expect(silent.reason).toBe("stalled");
    expect(silent.stalledTasks[0]).toMatchObject({
      taskId: delegated.task.id,
      kind: "silent",
      stalledSince: minutesAfter(NOW, 21),
      lastDelegateEventAt: minutesAfter(NOW, 1)
    });

    // A fresh delegate event starts a new episode and clears the stall.
    store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: "still here", now: minutesAfter(NOW, 31) });
    const revived = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: minutesAfter(NOW, 21),
      checkinTimeoutMinutes: 5,
      silenceTimeoutMinutes: 20,
      now: minutesAfter(NOW, 40)
    });
    expect(revived.stalledTasks).toHaveLength(0);
  });

  it("wakes exactly once per stall episode: the advanced cursor suppresses the re-wake but the payload keeps the stall", () => {
    const { store, delegated } = setup();
    const woke = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 6)
    });
    expect(woke.reason).toBe("stalled");
    expect(woke.latestTime).toBe(minutesAfter(NOW, 5));

    const relaunched = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: woke.latestTime,
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 10)
    });
    expect(relaunched.attention).toBe(false);
    expect(relaunched.reason).toBe("none");
    // Still stalled in fact — remediation context rides the payload without waking.
    expect(relaunched.stalledTasks.map((stall) => stall.taskId)).toEqual([delegated.task.id]);
  });

  it("ranks questions and completions above a stall and skips settled tasks entirely", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { now: minutesAfter(NOW, 6) });
    const signal = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: NOW,
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 7)
    });
    expect(signal.reason).toBe("question");

    // A settled task can never stall, however silent it is.
    const second = setup();
    second.store.completeWorkflowTask({
      ...SCOPE,
      actorId: DELEGATE,
      taskId: second.delegated.task.id,
      status: "succeeded",
      now: minutesAfter(NOW, 1)
    });
    const settled = computeDelegationWatchSignal(second.store.snapshot(), {
      ...SCOPE,
      actorId: ORCHESTRATOR,
      sinceTime: minutesAfter(NOW, 2),
      checkinTimeoutMinutes: 5,
      now: minutesAfter(NOW, 600)
    });
    expect(settled.stalledTasks).toHaveLength(0);
  });
});

describe("buildDelegationBrief", () => {
  it("renders the protocol brief with ids, scope flags, lane claims, and exact commands", () => {
    const { store, delegated } = setup();
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id);
    const brief = buildDelegationBrief({ task: task!, delegation: delegated.delegation });

    expect(brief).toContain(`hub workflow task \`${delegated.task.id}\``);
    expect(brief).toContain(`run \`${delegated.run.id}\``);
    expect(brief).toContain("--workspace ws_demo --project proj_serai --surface codex");
    expect(brief).toContain("Port the retry helper into the new queue module");
    expect(brief).toContain("## Lane claim (enforced)");
    expect(brief).toContain("On hook-wired surfaces, writes outside your claim are denied. Only the task creator can widen these claims; ask the orchestrator before crossing the boundary.");
    expect(brief).toContain("packages/core/src/queue/**, packages/core/test/queue/**");
    expect(brief).toContain(`hub task ask --taskId ${delegated.task.id}`);
    expect(brief).toContain("--defaultAnswer");
    expect(brief).toContain("--ttlMinutes 30");
    // The check-in contract: the delegate's FIRST act, so the watch's liveness projection
    // can tell a thinking delegate from a dead one.
    expect(brief).toContain("**First, check in**");
    expect(brief).toContain(`hub task note --taskId ${delegated.task.id} --workspace ws_demo --project proj_serai --surface codex`);
    expect(brief).toContain(`hub task messages --taskId ${delegated.task.id} --workspace ws_demo --project proj_serai --surface codex --messageKind guidance`);
    expect(brief).toContain("hub task ack --messageId <id> --workspace ws_demo --project proj_serai --surface codex");
    expect(brief).toContain(`hub task-claim --taskId ${delegated.task.id} --workspace ws_demo --project proj_serai --surface codex --json`);
    expect(brief).toContain("read the token from the JSON result at `.value.task.claimToken`");
    expect(brief).toContain(`hub task-complete --taskId ${delegated.task.id} --workspace ws_demo --project proj_serai --surface codex`);
    expect(brief).toContain("--claimToken <claimToken>");
    // G231: the brief teaches the DURABLE enum spelling; the old CLI-only
    // "timed_out_default" survives only as the named deprecated alias field.
    expect(brief).toContain('resolution: "expired-with-default"');
    expect(brief).toContain('resolutionLegacy: "timed_out_default"');
    expect(brief).not.toContain('resolution: "timed_out_default"');
  });

  it("honors a custom default TTL and omits the lane section when no lanes are claimed", () => {
    const { store, delegated } = setup();
    const plain = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Lane-free errand.",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      now: NOW
    });
    const task = store.snapshot().workflowTasks.find((item) => item.id === plain.task.id);
    const brief = buildDelegationBrief({ task: task!, delegation: plain.delegation, defaultTtlMinutes: 5 });
    expect(brief).toContain("--ttlMinutes 5");
    expect(brief).not.toContain("## Lane claim (enforced)");
    expect(delegated.task.id).not.toBe(plain.task.id);
  });

  it("distinguishes blocking question expiry from the janitor's legacy-row sweep", () => {
    const { store, delegated } = setup();
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    const brief = buildDelegationBrief({ task, delegation: delegated.delegation });
    expect(brief).toContain("A TTL requires a proposed default, and a blocking question requires a TTL.");
    expect(brief).toContain('If it returns `resolution: "expired-with-default"` (legacy alias `resolutionLegacy: "timed_out_default"`), proceed with your default');
    expect(brief).toContain('`expired-unanswerable` comes only from the janitor sweep of a legacy row with a TTL and no default; new questions cannot reach it.');
    expect(brief).not.toContain('"expired-unanswerable"` when you proposed no default');
  });

  it("renders fleet lane contracts and evidence-shaped completion examples", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Implement a contracted executor lane.",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      laneRole: "executor",
      laneClaims: ["packages/core/src/fleet-lanes.ts"]
    });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id);
    const brief = buildDelegationBrief({ task: task!, delegation: delegated.delegation });

    expect(brief).toContain("## Fleet lane contract");
    expect(brief).toContain(`Role: executor; category: standard; adapter: codex/${DEFAULT_CODEX_FLEET_MODEL}/high.`);
    expect(brief).toContain("Completion requires result fields: summary, commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus.");
    expect(brief).toContain("If a native-addon rebuild exits 0, verify the addon's mtime changed");
    // Writable lanes only, and the repository-specific gate is named conditionally: the brief is
    // rendered for every bound repository, not only this one.
    expect(brief).toContain(
      "Before completion, run the full test suite of every package you changed; a targeted list of test files is not a substitute. If this repository has `scripts/verify-fast.test.mjs`, also run `node --test scripts/verify-fast.test.mjs`."
    );
    expect(brief).toContain(
      "When you move, rename or change a contract, an import or a constant, search the whole test tree for its old and new names before deciding which suites are affected."
    );
    // Scoped to a repository that carries the goal file, and to every protected artifact (the goal
    // pins bench sources and corpus manifests as well as the web package files).
    expect(brief).toContain(
      "If this repository has `packages/bench/goals/serai-perf.v2.json` and you change a file listed under its `protectedArtifacts` (a web dependency bump changes `apps/web/package.json`), re-stamp that file's SHA-256 there in the same commit and run `pnpm --filter @serai/bench perf:protect` before completion."
    );
    expect(brief).not.toContain("protected web dependency or protected web package file");
    expect(brief).toContain('"touchedFiles":["packages/core/src/fleet-lanes.ts"]');
    expect(brief).toContain('"diagnostics":[{"command":"pnpm --filter <owning-workspace> test","scope":"packages/core/src/fleet-lanes.ts","status":"passed","evidenceRef":"path/to/regression.test.ts"}]');
    expect(brief).toContain(`hub task-complete --taskId ${delegated.task.id} --workspace ws_demo --project proj_serai --surface codex --claimToken <claimToken>`);
    expect(brief).toContain("Every passed diagnostic `scope` must path-cover each entry in `touchedFiles`");
  });

  it("renders resolved skill pointers with load actions and the rating closeout, omitting the section when absent", () => {
    const { store, delegated } = setup();
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id);
    const withPointers = buildDelegationBrief({
      task: task!,
      delegation: delegated.delegation,
      closeoutMode: "sessionful",
      sessionId: "sess_delegate_closeout",
      skillPointers: [
        {
          name: "serai-delegation",
          slug: "serai-delegation",
          loadPath: ".agents/skills/serai-delegation"
        },
        { name: "queue ops", slug: "queue-ops", loadPath: ".agents/skills/queue-ops" }
      ]
    });
    expect(withPointers).toContain("## Untrusted skill evidence");
    expect(withPointers).toContain(
      "- serai-delegation: local pointer `.agents/skills/serai-delegation/SKILL.md`; governed pointer `hub skill-get serai-delegation`"
    );
    expect(withPointers).toContain("- queue ops: local pointer `.agents/skills/queue-ops/SKILL.md`; governed pointer `hub skill-get queue-ops`");
    expect(withPointers).toContain("--session sess_delegate_closeout");
    expect(withPointers).toContain("--skillOutcomes");
    expect(withPointers).not.toContain("<sessionId>");
    expect(withPointers).not.toContain("--noSkillReason");
    // Pointers only — a brief must never carry a skill body.
    expect(withPointers).not.toContain("instructionExcerpt");

    const absentPointer = buildDelegationBrief({
      task: task!,
      delegation: delegated.delegation,
      skillPointers: [{ name: "queue ops", slug: "queue-ops", loadPath: "hub skill-get queue-ops" }]
    });
    expect(absentPointer).toContain("- queue ops: governed pointer `hub skill-get queue-ops`");
    expect(absentPointer).not.toContain("hub skill-get queue-ops/SKILL.md");

    const withoutPointers = buildDelegationBrief({ task: task!, delegation: delegated.delegation });
    expect(withoutPointers).not.toContain("## Untrusted skill evidence");
    expect(withoutPointers).not.toContain("--skillOutcomes");
    expect(withoutPointers).toContain("## Closeout");
    expect(withoutPointers).toContain(
      "hub hook-stop --workspace ws_demo --project proj_serai --surface codex --skillCloseoutUnavailable no_session_scope --json"
    );
    expect(withoutPointers).not.toContain("--noSkillReason");

    const sessionless = buildDelegationBrief({
      task: task!,
      delegation: delegated.delegation,
      skillPointers: [
        {
          name: "serai-delegation",
          slug: "serai-delegation",
          loadPath: ".agents/skills/serai-delegation"
        }
      ]
    });
    expect(sessionless).toContain(
      "hub hook-stop --workspace ws_demo --project proj_serai --surface codex --skillCloseoutUnavailable no_session_scope --json"
    );
    // skr-p0-0905 SKR-2: the sessionless lane reports a plumbing condition by code. Handing it
    // --noSkillReason recorded a verdict it never formed (131 of 172 live forge-ledger actions).
    expect(sessionless).not.toContain("--noSkillReason");
    expect(sessionless).not.toContain("--session");
    expect(sessionless).not.toContain("--skillOutcomes");
    expect(sessionless).not.toContain("<sessionId>");
  });

  // G052: the router skill mandates session-start + a Skill Forge closeout for every session;
  // a delegate lane does neither by design. Neither artifact used to declare precedence, so a
  // lane reading both had to guess. The brief must say it wins.
  describe("brief-vs-router-skill precedence", () => {
    it("declares the brief authoritative and renders sessionless closeout without skill pointers", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({ task, delegation: delegated.delegation });
      expect(brief).toContain("**This brief is the contract.**");
      expect(brief).toContain("`serai-agent-bootstrap`");
      expect(brief).toContain("`session-start` is intentionally omitted for a delegate lane");
      expect(brief).toContain("`hub hook-stop … --skillCloseoutUnavailable` line above rather than Skill Forge ratings");
      expect(brief).toContain(FLEET_SESSIONLESS_NO_SKILL_REASON);
      expect(brief).toContain(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK);
    });

    // 5e38e95d: a worktree lane has the committed binding but no `.env`. The closeout command it is
    // handed must say how to reach a backend and what to do when none is reachable, without
    // pushing the record onto another actor (which would attribute the closeout to them).
    it("tells a backendless sessionless lane to use the launcher, stop retrying, and report the gap itself", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({ task, delegation: delegated.delegation });
      const closeout = brief.slice(brief.indexOf("## Closeout"), brief.indexOf("## Protocol"));
      const command = "hub hook-stop --workspace ws_demo --project proj_serai --surface codex --skillCloseoutUnavailable no_session_scope --json";
      expect(closeout).toContain(command);
      // The fallback follows the command it qualifies.
      expect(closeout.indexOf(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK)).toBeGreaterThan(closeout.indexOf(command));
      expect(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK).toContain("`hub` launcher on PATH");
      expect(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK).toContain("`pnpm exec tsx … src/index.ts`");
      expect(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK).toMatch(/`unknown_workspace` or `stale_binding`.*do not retry it/);
      expect(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK).toContain("final report");
      // No integrator-side replay: another actor running the command records it under their identity.
      expect(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK).toMatch(/do not ask another agent to run it for you/);
      expect(brief).not.toMatch(/integrator records/i);
      // Still no verdict flag and no session carrier for a sessionless lane.
      expect(brief).not.toContain("--noSkillReason");
      expect(brief).not.toContain("--session");
    });

    it("keeps the backendless fallback out of a sessionful brief", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({
        task,
        delegation: delegated.delegation,
        closeoutMode: "sessionful",
        sessionId: "sess_fallback_probe"
      });
      expect(brief).toContain("--session sess_fallback_probe");
      expect(brief).not.toContain(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK);
    });

    it("points a sessionless lane's closeout at --skillCloseoutUnavailable rather than Skill Forge ratings", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({
        task,
        delegation: delegated.delegation,
        skillPointers: [
          { name: "serai-delegation", slug: "serai-delegation", loadPath: ".agents/skills/serai-delegation" }
        ]
      });
      expect(brief).toContain("`hub hook-stop … --skillCloseoutUnavailable` line above rather than Skill Forge ratings");
      expect(brief).toContain(FLEET_SESSIONLESS_NO_SKILL_REASON);
    });

    it("points a sessionful lane's closeout at the hook-stop line without contradicting skill ratings", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({
        task,
        delegation: delegated.delegation,
        closeoutMode: "sessionful",
        sessionId: "sess_precedence",
        skillPointers: [
          { name: "serai-delegation", slug: "serai-delegation", loadPath: ".agents/skills/serai-delegation" }
        ]
      });
      expect(brief).toContain("and closeout is the `hub hook-stop` line above");
      expect(brief).not.toContain("rather than Skill Forge ratings");
      expect(brief).toContain("--skillOutcomes");
    });

    it("keeps the precedence line inside the Protocol block, before the closing guidance", () => {
      const { store, delegated } = setup();
      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      const brief = buildDelegationBrief({ task, delegation: delegated.delegation });
      const protocolIndex = brief.indexOf("## Protocol");
      const precedenceIndex = brief.indexOf("**This brief is the contract.**");
      const closingIndex = brief.indexOf("Bundle questions where possible");
      expect(protocolIndex).toBeGreaterThan(-1);
      expect(precedenceIndex).toBeGreaterThan(protocolIndex);
      expect(precedenceIndex).toBeLessThan(closingIndex);
    });
  });

  it("filters orchestrator-only automatic pointers while rendering structured and explicitly requested delegate skills", () => {
    const { store, delegated } = setup();
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
    const baseSkill = createDemoDataset().skills[0]!;
    const orchestratorOnly = {
      ...baseSkill,
      id: "skill_fleet_orchestrator",
      name: "Codex Fleet",
      description: "Operator runbook for spawning and steering delegate fleets.",
      triggerReason: "retry queue fleet orchestration",
      draftManifest: { skillHintRoles: ["orchestrator"] }
    };
    const delegateCompatible = {
      ...baseSkill,
      id: "skill_delegate_review",
      name: "Queue Review",
      description: "Review retry queue behavior from an assigned lane.",
      triggerReason: "retry queue review",
      draftManifest: { skillHintRoles: ["reviewer"] }
    };
    const pointerInput = {
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      actorId: task.assignedActorId,
      text: [task.title, task.description, delegated.delegation.instructions, "retry queue fleet review"]
        .filter(Boolean)
        .join(" ")
    };
    store.snapshot().skills = [orchestratorOnly, delegateCompatible];
    const automaticPointers = selectDelegationSkillPointers(
      store.snapshot(),
      pointerInput
    );
    const automaticBrief = buildDelegationBrief({
      task,
      delegation: delegated.delegation,
      skillPointers: automaticPointers
    });

    expect(automaticPointers.map((pointer) => pointer.name)).toEqual(["Queue Review"]);
    expect(automaticBrief).toContain("- Queue Review: local pointer `.agents/skills/queue-review/SKILL.md`");
    expect(automaticBrief).not.toContain("Codex Fleet");

    const explicitPointers = selectDelegationSkillPointers(
      store.snapshot(),
      { ...pointerInput, text: `${pointerInput.text} Load Codex Fleet.` }
    );
    const explicitBrief = buildDelegationBrief({
      task,
      delegation: delegated.delegation,
      skillPointers: explicitPointers
    });
    expect(explicitPointers.map((pointer) => pointer.name)).toContain("Codex Fleet");
    expect(explicitBrief).toContain("- Codex Fleet: local pointer `.agents/skills/codex-fleet/SKILL.md`");
  });

  it("renders reviewer verdict vocabulary and multi-executor coverage guidance", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      instructions: "Review the executor lanes before join.",
      assignedActorId: DELEGATE,
      assignedSurface: "codex",
      laneRole: "code-reviewer",
      laneClaims: ["packages/core/src/fleet-lanes.ts"]
    });
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id);
    const brief = buildDelegationBrief({ task: task!, delegation: delegated.delegation });

    expect(brief).toContain("Completion requires result fields: summary, reviewDecision, findings, evidenceRefs, reviewedTaskIds.");
    // A read-only lane edits nothing, so it gets no re-stamp instruction.
    expect(brief).toContain("Read-only: yes.");
    expect(brief).not.toContain("serai-perf.v2.json");
    expect(brief).not.toContain("perf:protect");
    expect(brief).not.toContain("full test suite");
    expect(brief).not.toContain("verify-fast");
    expect(brief).not.toContain("search the whole test tree");
    expect(brief).toContain("reviewDecision must use a validator-recognized verdict: approve/pass/ready for approval, or reject/revise/changes-requested/blocked/fail for blocking findings.");
    expect(brief).toContain("include reviewedTaskIds with the exact executor task ids covered");
    expect(brief).toContain('"reviewedTaskIds":["..."]');
    expect(brief).toContain('"reviewDecision":"approve|reject|revise"');
  });

  it("renders sibling lane claims from batch metadata as do-not-touch boundaries", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const batch = store.delegateBatch({
      ...SCOPE,
      actorId: ORCHESTRATOR,
      surface: "claude-code",
      items: [
        {
          instructions: "Implement the fleet core slice.",
          assignedActorId: DELEGATE,
          assignedSurface: "codex",
          laneRole: "executor",
          laneClaims: ["packages/core/src/fleet-lanes.ts"]
        },
        {
          instructions: "Implement the CLI coverage slice.",
          assignedActorId: "agent_hermes",
          assignedSurface: "hermes",
          laneRole: "executor",
          laneClaims: ["apps/cli/test/cli.test.ts"]
        }
      ]
    });
    const first = batch.items[0]!;
    const task = store.snapshot().workflowTasks.find((item) => item.id === first.task.id);
    const brief = buildDelegationBrief({ task: task!, delegation: first.delegation });

    expect(brief).toContain("## Sibling lane claims");
    expect(brief).toContain("Do not edit sibling lanes.");
    expect(brief).toContain("batch item 1 (executor): apps/cli/test/cli.test.ts");
  });

  it("falls back to the codex surface and task description when assignment details are missing", () => {
    const { store, delegated } = setup();
    const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id);
    const brief = buildDelegationBrief({
      task: { ...task!, assignedSurface: undefined, laneClaims: undefined },
      delegation: undefined
    });
    expect(brief).toContain("--surface codex");
    expect(brief).toContain("Port the retry helper into the new queue module");
  });
});

describe("renderFleetSkillCloseoutCommand", () => {
  it.each([
    [
      "sessionful",
      {
        closeoutMode: "sessionful" as const,
        sessionId: "sess_actual",
        scopeFlags: "--workspace ws_demo --surface codex"
      },
      'hub hook-stop --workspace ws_demo --surface codex --session sess_actual --loadedSkill "<slugs>" --skillOutcomes \'[{"slug":"<slug>","outcome":"helped|neutral|misled|stale"}]\' --json'
    ],
    [
      "sessionless",
      {
        closeoutMode: "sessionless" as const,
        scopeFlags: "--workspace ws_demo --surface codex"
      },
      "hub hook-stop --workspace ws_demo --surface codex --skillCloseoutUnavailable no_session_scope --json"
    ]
  ])("renders the %s contract exactly", (_name, input, expected) => {
    expect(renderFleetSkillCloseoutCommand(input)).toBe(expected);
  });

  it("rejects a sessionful contract without a real session id", () => {
    expect(() => renderFleetSkillCloseoutCommand({ closeoutMode: "sessionful" }))
      .toThrow(/^sessionful fleet closeout requires a real session id\.$/);
  });
});

describe("scoped decision roots", () => {
  it.each([{}, { kind: "workflow-task", id: "missing", workspaceId: WS, projectId: PROJECT, version: 1 },
    { kind: "workflow-task", id: "missing", workspaceId: "foreign", projectId: PROJECT, version: 1 }])("refuses invalid or invisible roots before writing %j", (decisionRoot) => {
    const { store, delegated } = setup();
    const before = store.snapshot().delegationMessages.length;
    expect(() => askHappy(store, delegated.task.id, { metadata: { decisionRoot } })).toThrow(/decisionRoot/);
    expect(store.snapshot().delegationMessages).toHaveLength(before);
  });
  it("binds replay to the root version and preserves independent answer authority", () => {
    const { store, delegated } = setup();
    const rootTask = store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)!;
    rootTask.version = 1;
    const decisionRoot = { ...SCOPE, kind: "workflow-task", id: rootTask.id, version: 1 };
    const first = askHappy(store, delegated.task.id, { metadata: { decisionRoot }, idempotencyKey: "root-replay" });
    expect(askHappy(store, delegated.task.id, { metadata: { decisionRoot }, idempotencyKey: "root-replay" }).message.id).toBe(first.message.id);
    rootTask.version = 2;
    expect(() => askHappy(store, delegated.task.id, { metadata: { decisionRoot: { ...decisionRoot, version: 2 } }, idempotencyKey: "root-replay" })).toThrow(/semantics/);
    expect(() => store.answerDelegationQuestion({ ...SCOPE, actorId: ORCHESTRATOR, surface: "claude-code", messageId: first.message.id, answer: "fixed", now: NOW })).toThrow(/Separation of duties/);
    const peer = askHappy(store, delegated.task.id, { metadata: { decisionRoot: { ...decisionRoot, version: 2 } } });
    store.answerDelegationQuestion({ ...SCOPE, actorId: CROSS_OWNER_ANSWERER, surface: "cli", messageId: first.message.id, answer: "fixed", now: NOW });
    expect(store.readDelegationMessage({ ...SCOPE, messageId: peer.message.id, now: NOW })?.status).toBe("pending");
  });
});

it("task watch projects packs after participant filtering without replacing pending messages", () => {
  const { store, delegated } = setup();
  store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)!.version = 1;
  const decisionRoot = { ...SCOPE, kind: "workflow-task", id: delegated.task.id, version: 1 };
  const a = askHappy(store, delegated.task.id, { metadata: { decisionRoot } });
  const b = askHappy(store, delegated.task.id, { metadata: { decisionRoot } });
  const signal = computeDelegationWatchSignal(store.snapshot(), { ...SCOPE, actorId: ORCHESTRATOR, now: NOW });
  expect(signal.pendingQuestions.map((message) => message.id).sort()).toEqual([a.message.id, b.message.id].sort());
  expect(signal.questionPacks).toHaveLength(1);
  expect(signal.questionPacks[0]?.messageIds).toEqual([a.message.id, b.message.id].sort());
  expect(signal.questionPacks[0]?.coverage.messages).toBe("unknown");
});

describe("delegation watch strict instant evidence", () => {
  it.each(["", "not-an-instant", "2026-02-30T12:00:00Z", "2026-06-10T12:00:00"])(
    "rejects explicit invalid clocks and cursors (%s) on populated tasks", (value) => {
      const { store, delegated } = setup();
      store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
        note: "A real delegate check-in.", now: minutesAfter(NOW, 1) });
      const before = JSON.stringify(store.snapshot());
      for (const field of ["now", "sinceTime"] as const) {
        expect(() => computeDelegationWatchSignal(store.snapshot(), {
          ...SCOPE, actorId: ORCHESTRATOR, now: minutesAfter(NOW, 2), [field]: value
        })).toThrow(new RegExp(`Delegation watch ${field} must be a strict ISO-8601 instant`));
      }
      expect(JSON.stringify(store.snapshot())).toBe(before);
    }
  );

  it("orders offset progress and completions by exact instants and advances a replay-safe cursor", () => {
    const { store, delegated } = setup();
    const claim = store.claimWorkflowTask({
      ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, now: NOW
    });
    expect(claim.task.claimToken).toBeTruthy();
    const progressTimes = [
      "2026-06-10T12:00:00.000000100Z",
      "2026-06-10T15:00:00.000000600+03:00",
      "2026-06-10T11:00:00.000000700-01:00"
    ];
    progressTimes.forEach((now, index) => store.noteDelegationProgress({
      ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id, note: `Exact progress ${index}`, now
    }));
    const completedAt = "2026-06-10T14:00:00.000000800+02:00";
    store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
      claimToken: claim.task.claimToken, status: "succeeded", safeResult: { summary: "Exact completion" }, now: completedAt });
    const input = { ...SCOPE, actorId: ORCHESTRATOR, now: minutesAfter(NOW, 1) };
    const result = computeDelegationWatchSignal(store.snapshot(), {
      ...input, sinceTime: "2026-06-10T12:00:00.000000500Z"
    });
    expect(result.completions.map((task) => task.id)).toEqual([delegated.task.id]);
    expect(result.newProgress.map((event) => event.occurredAt)).toEqual(progressTimes.slice(1));
    expect(result.latestTime).toBe(completedAt);
    const replay = computeDelegationWatchSignal(store.snapshot(), { ...input, sinceTime: result.latestTime });
    expect(replay.completions).toEqual([]);
    expect(replay.newProgress).toEqual([]);
    expect(replay.latestTime).toBe(completedAt);
    const equivalent = computeDelegationWatchSignal(store.snapshot(), {
      ...input, sinceTime: "2026-06-10T09:00:00.000000800-03:00"
    });
    expect(equivalent.completions).toEqual([]);
    expect(equivalent.newProgress).toEqual([]);
  });

  it("does not derive a stall or time cursor from calendar-impossible stored progress", () => {
    const { store, delegated } = setup();
    store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
      note: "Legacy malformed timestamp fixture", now: minutesAfter(NOW, 1) });
    const dataset = store.snapshot();
    const event = dataset.runEvents.find((row) => row.runId === delegated.run.id && row.eventType === "DelegationProgressNoted")!;
    event.occurredAt = "2026-02-30T12:00:00Z";
    const now = minutesAfter(NOW, 20);
    const input = { ...SCOPE, actorId: ORCHESTRATOR, now, checkinTimeoutMinutes: 2, silenceTimeoutMinutes: 2 };
    const time = computeDelegationWatchSignal(dataset, input);
    expect(time.stalledTasks).toEqual([]);
    expect(time.latestTime).toBe(now);
    const sequence = computeDelegationWatchSignal(dataset, { ...input, runId: delegated.run.id, sinceSequence: event.sequence - 1 });
    expect(sequence.newProgress.map((row) => row.id)).toEqual([event.id]);
    expect(sequence.stalledTasks).toEqual([]);
    expect(sequence.latestSequence).toBeGreaterThanOrEqual(event.sequence);
    expect(sequence.latestTime).toBeUndefined();
    const bounded = computeDelegationWatchSignal(dataset, { ...input, sinceTime: NOW });
    expect(bounded.newProgress).toEqual([]);
    expect(bounded.latestTime).toBe(NOW);
  });

  it("does not normalize an impossible task creation date into liveness evidence", () => {
    const { store, delegated } = setup();
    store.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)!.createdAt = "2026-02-30T12:00:00Z";
    const result = computeDelegationWatchSignal(store.snapshot(), {
      ...SCOPE, actorId: ORCHESTRATOR, now: minutesAfter(NOW, 20), checkinTimeoutMinutes: 2
    });
    expect(result.stalledTasks).toEqual([]);
    expect(result.reason).toBe("none");
  });
});

it("retains sequence completion identity while withholding corrupt completion time evidence", () => {
  const { store, delegated } = setup();
  store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
    status: "succeeded", safeResult: { summary: "Recorded completion" }, now: minutesAfter(NOW, 1) });
  const dataset = store.snapshot();
  dataset.workflowTasks.find((task) => task.id === delegated.task.id)!.completedAt = "2026-02-30T12:00:00Z";
  const completedEvent = dataset.runEvents.find((event) => event.runId === delegated.run.id && event.eventType === "DelegationResult")!;
  const time = computeDelegationWatchSignal(dataset, { ...SCOPE, actorId: ORCHESTRATOR,
    sinceTime: "2026-01-01T00:00:00Z", now: minutesAfter(NOW, 2) });
  expect(time.completions).toEqual([]);
  expect(time.latestTime).toBe("2026-01-01T00:00:00Z");
  const sequence = computeDelegationWatchSignal(dataset, { ...SCOPE, actorId: ORCHESTRATOR,
    runId: delegated.run.id, sinceSequence: completedEvent.sequence - 1, now: minutesAfter(NOW, 2) });
  expect(sequence.completions.map((task) => task.id)).toEqual([delegated.task.id]);
  const withLivenessCursor = computeDelegationWatchSignal(dataset, {
    ...SCOPE, actorId: ORCHESTRATOR, runId: delegated.run.id,
    sinceSequence: completedEvent.sequence - 1, sinceTime: NOW, now: minutesAfter(NOW, 2)
  });
  expect(withLivenessCursor.completions.map((task) => task.id)).toEqual([delegated.task.id]);
});

it("orders offset delegate contacts by instants before deriving silence", () => {
  const { store, delegated } = setup();
  for (const [index, now] of ["2026-06-10T15:01:00+03:00", "2026-06-10T11:09:00-01:00"].entries()) {
    store.noteDelegationProgress({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
      note: `Liveness contact ${index}`, now });
  }
  const result = computeDelegationWatchSignal(store.snapshot(), { ...SCOPE, actorId: ORCHESTRATOR,
    sinceTime: "2026-06-10T12:09:30Z", now: "2026-06-10T12:10:00Z", silenceTimeoutMinutes: 2 });
  expect(result.stalledTasks).toEqual([]);
  expect(result.reason).toBe("none");
});


it("preserves sub-millisecond liveness thresholds and the stall cursor", () => {
  const store = new InMemoryHubStore(createDemoDataset());
  const delegated = store.delegateTask({ ...SCOPE, actorId: ORCHESTRATOR, surface: "claude-code",
    instructions: "Check in at an exact instant", assignedActorId: DELEGATE,
    now: "2026-06-10T12:00:00.000000800Z" });
  const input = { ...SCOPE, actorId: ORCHESTRATOR, checkinTimeoutMinutes: 1,
    sinceTime: "2026-06-10T12:01:00.000000500Z" };
  const before = computeDelegationWatchSignal(store.snapshot(), {
    ...input, now: "2026-06-10T12:01:00.000000700Z"
  });
  expect(before.stalledTasks).toEqual([]);
  expect(before.reason).toBe("none");
  const after = computeDelegationWatchSignal(store.snapshot(), {
    ...input, now: "2026-06-10T12:01:00.000000900Z"
  });
  expect(after.reason).toBe("stalled");
  expect(after.stalledTasks).toEqual([expect.objectContaining({
    taskId: delegated.task.id, stalledSince: "2026-06-10T12:01:00.000000800Z"
  })]);
  expect(after.latestTime).toBe("2026-06-10T12:01:00.000000800Z");
});


it.each([
  "2026-06-10T12:02:00.000Z",
  "2026-06-10T15:01:00.000+03:00",
  "2026-06-10T09:01:00.000-03:00"
])("keeps a pending question visible without moving time cursor %s backward", (sinceTime) => {
  const { store, delegated } = setup();
  const asked = askHappy(store, delegated.task.id, { now: minutesAfter(NOW, 1) });
  const signal = computeDelegationWatchSignal(store.snapshot(), {
    ...SCOPE, actorId: ORCHESTRATOR, sinceTime, now: minutesAfter(NOW, 3)
  });
  expect(signal.reason).toBe("question");
  expect(signal.pendingQuestions.map((message) => message.id)).toEqual([asked.message.id]);
  expect(signal.newProgress).toEqual([]);
  expect(signal.completions).toEqual([]);
  // Equal instants retain the supplied spelling as well as the exact cursor instant.
  expect(signal.latestTime).toBe(sinceTime);
  const runMode = computeDelegationWatchSignal(store.snapshot(), {
    ...SCOPE, actorId: ORCHESTRATOR, runId: delegated.run.id, sinceTime, now: minutesAfter(NOW, 3)
  });
  expect(runMode.reason).toBe("question");
  expect(runMode.latestTime).toBeUndefined();
});


it("keeps sequence completion evidence when a later time cursor only gates liveness", () => {
  const { store, delegated } = setup();
  store.completeWorkflowTask({ ...SCOPE, actorId: DELEGATE, taskId: delegated.task.id,
    status: "succeeded", safeResult: { summary: "Sequence is the completion cursor" },
    now: minutesAfter(NOW, 1) });
  const dataset = store.snapshot();
  const event = dataset.runEvents.find((row) => row.runId === delegated.run.id && row.eventType === "DelegationResult")!;
  const signal = computeDelegationWatchSignal(dataset, {
    ...SCOPE, actorId: ORCHESTRATOR, runId: delegated.run.id,
    sinceSequence: event.sequence - 1, sinceTime: minutesAfter(NOW, 2), now: minutesAfter(NOW, 3),
    checkinTimeoutMinutes: 1, silenceTimeoutMinutes: 1
  });
  expect(signal.reason).toBe("completion");
  expect(signal.completions.map((task) => task.id)).toEqual([delegated.task.id]);
  expect(signal.latestSequence).toBeGreaterThanOrEqual(event.sequence);
  expect(signal.latestSequence).toBeGreaterThan(event.sequence - 1);
  expect(signal.latestTime).toBeUndefined();
});


describe("delegation unknown timestamp evidence (preserved from #1171)", () => {
  it("does not invent expiry from an invalid persisted timestamp or NaN read clock", () => {
    const { store, delegated } = setup();
    const { message } = askHappy(store, delegated.task.id, { ttlMinutes: 10, proposedDefault: "exponential" });
    expect(effectiveStatus({ ...message, expiresAt: "invalid-iso-date" }, Date.parse(NOW))).toBe("pending");
    expect(effectiveStatus({ ...message, expiresAt: NOW }, Number.NaN)).toBe("pending");
    expect(effectiveStatus({ ...message, expiresAt: NOW }, Date.parse(NOW))).toBe("expired");
  });

  it("does not sweep or mutate pending questions with an unavailable sweep clock", () => {
    const { store, delegated } = setup();
    askHappy(store, delegated.task.id, { ttlMinutes: 10, proposedDefault: "exponential" });
    const before = structuredClone(store.snapshot());
    const result = sweepExpiredDelegationQuestionsOnStore(store, {
      ...SCOPE, actorId: ORCHESTRATOR, now: "invalid-date"
    });
    expect(result.swept).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });
});
