import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, SupabaseHubStore } from "@serai/core";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

type Row = Record<string, unknown>;
const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
const actorId = "agent_codex";

// PostgREST transport fixture: stores serialized rows and enforces the resolution CAS.
// Both writers use SupabaseHubStore; no delegation metadata or answer rows are fabricated.
function transport(options: { failReadBack?: boolean } = {}) {
  const tables = new Map<string, Row[]>();
  let lostExpiries = 0;
  let messageReads = 0;
  const messageWrites: Array<{ operation: string; status: unknown }> = [];
  let answerGate: Promise<void> | undefined;
  /** Hold every answer write in flight until the returned function is called. */
  function holdAnswerWrites(): () => void {
    let release!: () => void;
    answerGate = new Promise<void>((done) => { release = () => { answerGate = undefined; done(); }; });
    return release;
  }
  function rows(table: string) {
    if (!tables.has(table)) tables.set(table, []);
    return tables.get(table)!;
  }
  function from(table: string) {
    const filters = new Map<string, unknown>();
    let single = false;
    let operation = "read";
    let payload: Row = {};
    let ignoreDuplicates = false;
    let resolutionPredicate: string | undefined;
    const builder = {
      select: () => builder,
      eq: (key: string, value: unknown) => { filters.set(key, value); return builder; },
      is: (key: string, value: unknown) => { filters.set(key, value); return builder; },
      or: (value: string) => { if (value.startsWith("status.eq.")) resolutionPredicate = value; return builder; },
      order: () => builder,
      limit: () => builder,
      in: () => builder,
      maybeSingle: () => { single = true; return builder; },
      single: () => { single = true; return builder; },
      insert: (value: Row) => { operation = "insert"; payload = value; return builder; },
      upsert: (value: Row, options?: { ignoreDuplicates?: boolean }) => {
        operation = "upsert"; payload = value; ignoreDuplicates = options?.ignoreDuplicates === true; return builder;
      },
      update: (value: Row) => { operation = "update"; payload = value; return builder; },
      then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown): unknown => {
        if (answerGate && table === "delegation_messages" && operation === "update" && payload.status === "answered") {
          // The answer's durable write is in flight but has not reached the database yet.
          const gate = answerGate;
          return gate.then(() => builder.then(resolve, reject));
        }
        let data: Row[] = [];
        if (operation === "read") {
          if (table === "delegation_messages" && filters.has("id") && ++messageReads === 1) {
            return new Promise<never>(() => {}).then(resolve, reject);
          }
          if (table === "delegation_messages" && filters.has("id") && options.failReadBack) {
            return Promise.resolve({ data: null, error: { message: "fetch failed: connection reset" } }).then(resolve, reject);
          }
          data = rows(table).filter((row) => [...filters].every(([key, value]) => row[key] === value));
          if (table === "workspaces") data = [{ id: scope.workspaceId, owner_id: "owner_demo", slug: "northwind" }];
          if (table === "projects") data = [{ id: scope.projectId, workspace_id: scope.workspaceId, owner_id: "owner_demo", slug: "serai" }];
          if (table === "agent_identities") data = [{ id: filters.get("id") ?? actorId }];
        } else if (operation === "update") {
          if (table === "delegation_messages") messageWrites.push({ operation, status: payload.status });
          data = rows(table).filter((row) => [...filters].every(([key, value]) => row[key] === value)
            && (!resolutionPredicate || row.status === "pending" || row.resolution === payload.resolution));
          if (table === "delegation_messages" && payload.status === "expired" && data.length === 0) lostExpiries++;
          data.forEach((row) => Object.assign(row, payload));
        } else {
          if (table === "delegation_messages") messageWrites.push({ operation: ignoreDuplicates ? "insert-if-missing" : operation, status: payload.status });
          const previous = rows(table).find((row) => row.id === payload.id);
          if (previous) {
            if (!ignoreDuplicates) Object.assign(previous, payload);
            data = [previous];
          } else {
            const row = { ...payload, sequence: rows(table).length + 1 };
            rows(table).push(row);
            data = [row];
          }
        }
        return Promise.resolve({ data: single ? data[0] ?? null : data, error: null }).then(resolve, reject);
      }
    };
    return builder;
  }
  const client = { from, rpc: async () => ({ data: [], error: null }) };
  return { client, rows, lostExpiries: () => lostExpiries, messageReads: () => messageReads, messageWrites, holdAnswerWrites };
}

afterEach(() => { vi.useRealTimers(); });

type Transport = ReturnType<typeof transport>;

function openStore(db: Transport, seed = createDemoDataset()) {
  return new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "fixture-only",
    client: db.client as unknown as NonNullable<ConstructorParameters<typeof SupabaseHubStore>[1]>["client"]
  });
}

/**
 * `task ask --wait` on a hosted store whose first point read never returns, so the wait reaches
 * its TTL knowing only its own pending copy. With `peerAnswers`, a second store answers the
 * durable row first, exactly as a web answer or another CLI would.
 */
async function askUntilExpiry(db: Transport, input: { peerAnswers: boolean; peerFlushesLate?: boolean }) {
  vi.useFakeTimers();
  vi.setSystemTime("2026-10-04T12:00:00Z");
  const store = openStore(db);
  const delegated = store.delegateTask({ ...scope, actorId, surface: "codex", instructions: "Expiry race", assignedActorId: actorId, assignedSurface: "codex" });
  await store.flush();
  let flushFailure: unknown;
  const pending = handleDelegationCommand({
    command: "task:ask", flags: {
      taskId: delegated.task.id, question: "Which committed answer wins?", defaultAnswer: "local default",
      ttlMinutes: 0.001, wait: true, pollSeconds: 1, surface: "codex"
    },
    runtimeStore: store, ...scope, actorId, argv: ["task", "ask"],
    flushRuntimeStore: async () => {
      try {
        await store.flush();
      } catch (error) {
        flushFailure = error;
        throw error;
      }
    },
    refreshRuntimeStoreForPoll: async () => {}
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(db.messageReads()).toBe(1);
  const question = store.snapshot().delegationMessages.find((message) => message.taskId === delegated.task.id)!;
  expect(question.status).toBe("pending");
  // A second process that hydrated the question while it was still pending.
  const peer = openStore(db, structuredClone(store.snapshot()));
  let peerAnswer: ReturnType<SupabaseHubStore["answerDelegationQuestion"]> | undefined;
  if (input.peerAnswers) {
    // Answered inside the TTL either way; what varies is whose durable write lands first.
    peerAnswer = peer.answerDelegationQuestion({ ...scope, actorId, surface: "codex", messageId: question.id, answer: "peer answer", ownerOverride: true });
    if (input.peerFlushesLate) {
      // Give the queued write every chance to run: it stays parked at the transport.
      await vi.advanceTimersByTimeAsync(0);
      expect(db.rows("delegation_messages").find((row) => row.id === question.id)?.status).toBe("pending");
    } else {
      await peer.flush();
      expect(db.rows("delegation_messages").find((row) => row.id === question.id)?.answer).toBe("peer answer");
    }
    // The asking process has not seen it: its own copy is still pending when the TTL lapses.
    expect(store.snapshot().delegationMessages.find((message) => message.id === question.id)?.status).toBe("pending");
  }
  const [settled] = await Promise.all([Promise.allSettled([pending]), vi.advanceTimersByTimeAsync(60)]);
  const durable = () => db.rows("delegation_messages").find((row) => row.id === question.id)!;
  const local = () => store.snapshot().delegationMessages.find((message) => message.id === question.id)!;
  return { store, peer, peerAnswer, question, outcome: settled[0]!, durable, local, flushFailure: () => flushFailure };
}

function resultOf(outcome: PromiseSettledResult<unknown>): Record<string, unknown> {
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value as Record<string, unknown>;
}

describe("task ask hosted expiry arbitration", () => {
  it("reports the peer answer, not the default, when the expiry loses the durable race", async () => {
    const db = transport();
    const run = await askUntilExpiry(db, { peerAnswers: true });
    const result = resultOf(run.outcome);

    expect(result).toMatchObject({
      resolution: "answered",
      message: { id: run.question.id, status: "answered", answer: "peer answer" }
    });
    expect(result).not.toHaveProperty("resolutionLegacy");
    // One answer everywhere: the asker's result, its local copy and the durable row agree, and
    // the proposed default appears in none of them as an answer.
    expect(JSON.stringify(result.message)).not.toContain('"answer":"local default"');
    expect(run.local()).toMatchObject({ status: "answered", answer: "peer answer" });
    expect(run.durable()).toMatchObject({ status: "answered", answer: "peer answer" });
    expect(db.lostExpiries()).toBe(1);
    // The one extra read is the read-back of the winning row.
    expect(db.messageReads()).toBe(2);
  });

  it("reports the default when the expiry wins, without an extra read", async () => {
    const db = transport();
    const run = await askUntilExpiry(db, { peerAnswers: false });
    const result = resultOf(run.outcome);

    expect(result).toMatchObject({
      resolution: "expired-with-default",
      resolutionLegacy: "timed_out_default",
      message: { id: run.question.id, status: "expired", answer: "local default" }
    });
    expect(run.local()).toMatchObject({ status: "expired", answer: "local default" });
    expect(run.durable()).toMatchObject({ status: "expired", answer: "local default" });
    expect(db.lostExpiries()).toBe(0);
    expect(db.messageReads()).toBe(1);
  });

  it("keeps the peer answer durable when the winning row cannot be read back", async () => {
    const db = transport({ failReadBack: true });
    const run = await askUntilExpiry(db, { peerAnswers: true });

    // The durable answer is the one thing that must survive: an unconfirmed read-back must not
    // fail the write, because a failed expiry write restores the question to pending and that
    // restore would overwrite the peer's row.
    expect(run.durable()).toMatchObject({ status: "answered", answer: "peer answer" });
    expect(run.flushFailure()).toBeUndefined();
    expect(db.lostExpiries()).toBe(1);
    const writesAfterPeerAnswer = db.messageWrites.slice(db.messageWrites.findIndex((write) => write.status === "answered") + 1);
    expect(writesAfterPeerAnswer.filter((write) => write.status === "pending")).toEqual([]);
    // Unconfirmed, the wait keeps its TTL contract and reports what it resolved locally.
    expect(resultOf(run.outcome)).toMatchObject({ resolution: "expired-with-default", message: { id: run.question.id } });
  });

  it("delivers no second resolution when the settled question is expired or answered again", async () => {
    const db = transport();
    const run = await askUntilExpiry(db, { peerAnswers: true });
    resultOf(run.outcome);
    const writesBefore = db.messageWrites.length;

    const again = run.store.expireDelegationQuestionWithDefault({ ...scope, actorId, surface: "codex", messageId: run.question.id });
    expect(again).toMatchObject({ alreadyResolved: true, message: { status: "answered", answer: "peer answer" } });
    expect(() => run.store.answerDelegationQuestion({
      ...scope, actorId, surface: "codex", messageId: run.question.id, answer: "late answer", ownerOverride: true
    })).toThrow();
    await run.store.flush();

    expect(db.messageWrites.length).toBe(writesBefore);
    expect(run.durable()).toMatchObject({ status: "answered", answer: "peer answer" });
  });

  it("tells an answerer whose write lands after the expiry that the expiry won", async () => {
    const db = transport();
    const releaseAnswer = db.holdAnswerWrites();
    const run = await askUntilExpiry(db, { peerAnswers: true, peerFlushesLate: true });
    expect(resultOf(run.outcome)).toMatchObject({ resolution: "expired-with-default", message: { status: "expired", answer: "local default" } });
    expect(run.durable()).toMatchObject({ status: "expired", answer: "local default" });
    // The peer resolved its own copy inside the TTL, but its write has not landed yet.
    expect(run.peerAnswer!.message).toMatchObject({ status: "answered", answer: "peer answer" });

    releaseAnswer();
    await run.peer.flush();

    // First durable resolution wins, and the loser learns it: no copy keeps the answer that
    // never landed, so nobody acts on two different resolutions of one question.
    expect(run.durable()).toMatchObject({ status: "expired", answer: "local default" });
    expect(run.peerAnswer!.message).toMatchObject({ status: "expired", answer: "local default" });
    expect(run.peer.snapshot().delegationMessages.find((message) => message.id === run.question.id))
      .toMatchObject({ status: "expired", answer: "local default" });
  });
});
