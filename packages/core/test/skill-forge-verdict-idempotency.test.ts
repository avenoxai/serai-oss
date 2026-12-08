import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { evaluateSkillForge, replayableDeclaredVerdictReceiptId, skillOutcomeEvidence } from "../src/skill-forge.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { drainAndPersistMirror, drainOutbox, MirrorSnapshotStore } from "../src/store/mirror.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HookEvaluationInput, HubDataset } from "../src/types.js";

// CD-32: the declared-verdict Skill Forge receipt carries an idempotency key. These pin WHAT the
// key names (the closeout it belongs to), and what the persistence spine does when a keyed closeout
// receipt collides with one the store already holds.

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const VERDICT = "Replayed one closeout to pin CD-32; nothing reusable came out of the fixture.";

describe("declared-verdict Forge receipt key", () => {
  function keyOf(input: { sessionId?: string; closeoutEventId?: string; declaredNoSkillReason?: string }): string | undefined {
    return evaluateSkillForge({
      dataset: createDemoDataset(),
      ...SCOPE,
      declaredNoSkillReason: VERDICT,
      ...input
    }).receipt.idempotencyKey;
  }

  it("keys a closeout on its event: the same event replays one key, another event never collapses onto it", () => {
    const first = keyOf({ sessionId: "session_cd32_turns", closeoutEventId: "evt_turn_1" });
    expect(first).toMatch(/^skill-forge-verdict:[0-9a-f]{64}$/);
    expect(keyOf({ sessionId: "session_cd32_turns", closeoutEventId: "evt_turn_1" })).toBe(first);
    // A later turn of the same session declaring the same verdict is a different closeout.
    expect(keyOf({ sessionId: "session_cd32_turns", closeoutEventId: "evt_turn_2" })).not.toBe(first);
    // So is an unrelated session that happens to reuse the event id.
    expect(keyOf({ sessionId: "session_cd32_other", closeoutEventId: "evt_turn_1" })).not.toBe(first);
  });

  it("never lets sessionless verdicts share a key", () => {
    const keys = [keyOf({}), keyOf({})];
    expect(keys[0]).toMatch(/^skill-forge-verdict:/);
    expect(keys[1]).toMatch(/^skill-forge-verdict:/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("scopes a direct call with a real session and no closeout event to that session", () => {
    const first = keyOf({ sessionId: "session_cd32_direct" });
    expect(keyOf({ sessionId: "session_cd32_direct" })).toBe(first);
    expect(keyOf({ sessionId: "session_cd32_direct", declaredNoSkillReason: `${VERDICT} (later)` })).not.toBe(first);
  });

  it("leaves an evaluator-derived closeout unkeyed", () => {
    const evaluation = evaluateSkillForge({ dataset: createDemoDataset(), ...SCOPE, sessionId: "session_cd32_derived" });
    expect(evaluation.receipt.idempotencyKey).toBeUndefined();
  });

  it("mints the Stop closeout event under the id its Forge receipt was keyed on", () => {
    const dataset = createDemoDataset();
    const input = { ...SCOPE, sessionId: "session_cd32_stop", eventName: "Stop" as const, noSkillReason: VERDICT };
    const pinned = evaluateHookEvent(dataset, { ...input, closeoutEventId: "evt_cd32_stop_pinned" });
    expect(pinned.event.id).toBe("evt_cd32_stop_pinned");
    expect(pinned.receipt?.idempotencyKey).toBe(keyOf({ sessionId: "session_cd32_stop", closeoutEventId: "evt_cd32_stop_pinned" }));

    // Without a stable id (a Claude Code Stop per turn), two turns declaring the same verdict are two
    // closeouts and must not dedupe onto one receipt.
    const turnOne = evaluateHookEvent(dataset, input);
    const turnTwo = evaluateHookEvent(dataset, input);
    expect(turnOne.event.id).not.toBe(turnTwo.event.id);
    expect(turnOne.receipt?.idempotencyKey).not.toBe(turnTwo.receipt?.idempotencyKey);
  });
});

describe("sessionless hub.evaluate_skill_forge", () => {
  it("keeps unrelated sessionless calls declaring one verdict on their own persisted receipts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // No sessionId anywhere: the native handler falls back to the shared `session_skeleton` id.
    const invoke = async (task: string) => {
      const toolInput = { surface: "codex", task, noSkillReason: VERDICT };
      const plan = createApprovalPlan({
        ...SCOPE,
        toolName: "hub.evaluate_skill_forge",
        reason: "exercise the sessionless forge verdict",
        riskLevel: "write",
        input: toolInput
      });
      plan.approval.status = "approved";
      store.appendApproval(plan.approval);
      const result = await invokeToolThroughHub({
        store,
        ...SCOPE,
        toolName: "hub.evaluate_skill_forge",
        toolInput,
        approvalId: plan.approval.id
      });
      expect(result.decision).toBe("executed");
      return (result.output as { receipt: { id: string; sessionId?: string; idempotencyKey?: string } }).receipt;
    };

    const first = await invoke("an unrelated lane closes out");
    const second = await invoke("another unrelated lane closes out");

    expect(first.sessionId).toBe("session_skeleton");
    expect(second.sessionId).toBe("session_skeleton");
    expect(second.id).not.toBe(first.id);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    const persisted = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
    expect(persisted.has(first.id)).toBe(true);
    expect(persisted.has(second.id)).toBe(true);
  });
});

describe("a replayed Stop closeout on stores without the atomic closeout", () => {
  let directory: string;
  const sqliteStores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-cd32-replay-"));
  });
  afterEach(() => {
    for (const store of sqliteStores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  type Backend = "memory" | "jsonl" | "mirror" | "sqlite";
  function open(backend: Backend, seed: HubDataset): InMemoryHubStore {
    switch (backend) {
      case "memory":
        return new InMemoryHubStore(seed);
      case "jsonl":
        return new JsonlHubStore(seed, join(directory, "store.jsonl"));
      case "mirror":
        return new MirrorSnapshotStore(seed, directory);
      case "sqlite": {
        const store = new SqliteHubStore(seed, join(directory, "store.sqlite"));
        sqliteStores.push(store);
        return store;
      }
    }
  }

  it.each<Backend>(["memory", "jsonl", "mirror", "sqlite"])(
    "%s: the replay's event cites the receipt the store holds, and nothing is written twice",
    (backend) => {
      const store = open(backend, createDemoDataset());
      expect(
        (store as { appendHookCloseoutAtomic?: unknown }).appendHookCloseoutAtomic,
        "this matrix covers the non-atomic persistence path"
      ).toBeUndefined();
      const sessionId = `session_cd32_replay_${backend}`;
      const closeoutEventId = `evt_cd32_replay_${backend}`;
      const closeout = () => {
        const evaluation = evaluateHookEvent(store.snapshot(), {
          ...SCOPE,
          sessionId,
          eventName: "Stop",
          noSkillReason: VERDICT,
          closeoutEventId
        });
        return persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
      };
      const forgeReceipts = () => store.snapshot().receipts.filter((receipt) =>
        receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge");

      const first = closeout();
      const stored = forgeReceipts();
      expect(stored).toHaveLength(1);
      const forgeActions = store.snapshot().forgeActionEvents.length;
      const observations = store.snapshot().skillForgeObservations.length;

      const replay = closeout();

      // One Forge receipt for one closeout, and the replay reports the one that exists.
      expect(forgeReceipts().map((receipt) => receipt.id)).toEqual([stored[0]!.id]);
      expect(replay.receipt?.id).toBe(stored[0]!.id);
      expect(replay.skillForge?.receipt.id).toBe(stored[0]!.id);
      expect(first.event.receiptId).toBe(stored[0]!.id);

      // The recorded event cites a persisted receipt, in both places it names one.
      const events = store.snapshot().hookEvents.filter((event) => event.id === closeoutEventId);
      expect(events).toHaveLength(1);
      const receiptIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
      expect(receiptIds.has(events[0]!.receiptId!)).toBe(true);
      expect(events[0]!.receiptId).toBe(stored[0]!.id);
      expect((events[0]!.metadata?.skillForgeCloseout as { receiptId?: string } | undefined)?.receiptId)
        .toBe(stored[0]!.id);

      // The first persist already wrote the closeout's derived rows.
      expect(store.snapshot().forgeActionEvents).toHaveLength(forgeActions);
      expect(store.snapshot().skillForgeObservations).toHaveLength(observations);
    }
  );

  it.each<"jsonl" | "sqlite">(["jsonl", "sqlite"])(
    "%s: the durable event still cites a persisted receipt after reopening the store",
    (backend) => {
      const seed = createDemoDataset();
      const store = open(backend, structuredClone(seed));
      const sessionId = `session_cd32_reopen_${backend}`;
      const closeoutEventId = `evt_cd32_reopen_${backend}`;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const evaluation = evaluateHookEvent(store.snapshot(), {
          ...SCOPE,
          sessionId,
          eventName: "Stop",
          noSkillReason: VERDICT,
          closeoutEventId
        });
        persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
      }
      if (store instanceof SqliteHubStore) {
        store.close();
        sqliteStores.splice(sqliteStores.indexOf(store), 1);
      }

      const reopened = open(backend, structuredClone(seed));
      const snapshot = reopened.snapshot();
      const event = snapshot.hookEvents.find((candidate) => candidate.id === closeoutEventId);
      expect(event?.receiptId).toBeDefined();
      expect(snapshot.receipts.some((receipt) => receipt.id === event!.receiptId)).toBe(true);
      expect(snapshot.receipts.filter((receipt) =>
        receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge")).toHaveLength(1);
    }
  );

  it("resumes an evaluator-derived closeout without duplicating rows after its marker write crashes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input: HookEvaluationInput = {
      ...SCOPE,
      sessionId: "session_derived_partial",
      eventName: "Stop",
      closeoutEventId: "evt_derived_partial"
    };
    const first = evaluateHookEvent(store.snapshot(), input);
    expect(first.receipt?.idempotencyKey).toMatch(/^skill-forge-closeout:/);

    const crashingStore = new Proxy(store, {
      get(target, property) {
        if (property === "appendReceipt") {
          return (...args: unknown[]) => {
            Reflect.apply(target.appendReceipt, target, args);
            throw new Error("fixture crash after receipt");
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    expect(() => persistHookEvaluationOnHostStore({
      store: crashingStore,
      evaluation: first,
      ...SCOPE,
      sessionId: input.sessionId
    })).toThrow("fixture crash after receipt");
    // `snapshot()` hands back the live dataset, so the count is taken now: comparing two snapshot
    // references after the retry would compare the ledger with itself.
    const partialReceipts = store.snapshot().receipts.length;

    const retry = evaluateHookEvent(store.snapshot(), input);
    persistHookEvaluationOnHostStore({ store, evaluation: retry, ...SCOPE, sessionId: input.sessionId });
    const completed = store.snapshot();

    // Measure the invariant across the whole affected ledger: completing the replay adds only its
    // missing marker, rather than pinning a filtered allowlist that could hide a duplicate row.
    expect(completed.receipts.length - partialReceipts).toBe(0);
    expect(completed.hookEvents.filter((event) => event.id === input.closeoutEventId)).toHaveLength(1);
  });

  it.each<Backend>(["memory", "jsonl", "mirror", "sqlite"])(
    "%s: two host-unkeyed closeouts of one session are two closeouts, never deduped",
    (backend) => {
      const store = open(backend, createDemoDataset());
      const sessionId = `session_derived_two_${backend}`;
      for (let turn = 0; turn < 2; turn += 1) {
        const evaluation = evaluateHookEvent(store.snapshot(), { ...SCOPE, sessionId, eventName: "Stop" });
        persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
      }
      const snapshot = store.snapshot();
      expect(snapshot.receipts.filter((receipt) =>
        receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge")).toHaveLength(2);
      expect(snapshot.hookEvents.filter((event) =>
        event.sessionId === sessionId && event.eventName === "Stop")).toHaveLength(2);
    }
  );

  it.each<Backend>(["memory", "jsonl", "mirror", "sqlite"])(
    "%s: a retry after a crash on the completion marker writes the marker and nothing else twice",
    (backend) => {
      const store = open(backend, createDemoDataset());
      const input: HookEvaluationInput = {
        ...SCOPE,
        sessionId: `session_derived_marker_${backend}`,
        eventName: "Stop",
        closeoutEventId: `evt_derived_marker_${backend}`
      };
      const crashing = new Proxy(store, {
        get(target, property) {
          if (property === "appendHookEvent") {
            return () => {
              throw new Error("fixture crash before the completion marker");
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      expect(() => persistHookEvaluationOnHostStore({
        store: crashing,
        evaluation: evaluateHookEvent(store.snapshot(), input),
        ...SCOPE,
        sessionId: input.sessionId
      })).toThrow("fixture crash before the completion marker");
      // Counts, not a snapshot reference: `snapshot()` is the live dataset on these stores.
      const count = (dataset: HubDataset) => ({
        receipts: dataset.receipts.length,
        skillForgeObservations: dataset.skillForgeObservations.length,
        forgeActionEvents: dataset.forgeActionEvents.length,
        skillForgeClusters: dataset.skillForgeClusters.length,
        skillAttributionEvents: dataset.skillAttributionEvents.length,
        skillOutcomeEvents: dataset.skillOutcomeEvents.length
      });
      const partial = count(store.snapshot());
      expect(store.snapshot().hookEvents.some((event) => event.id === input.closeoutEventId)).toBe(false);
      expect(store.snapshot().receipts.filter((receipt) => receipt.sessionId === input.sessionId)).toHaveLength(1);

      persistHookEvaluationOnHostStore({
        store,
        evaluation: evaluateHookEvent(store.snapshot(), input),
        ...SCOPE,
        sessionId: input.sessionId
      });
      const completed = store.snapshot();

      expect(completed.hookEvents.filter((event) => event.id === input.closeoutEventId)).toHaveLength(1);
      expect(count(completed)).toEqual(partial);
      expect(completed.receipts.filter((receipt) => receipt.sessionId === input.sessionId)).toHaveLength(1);
    }
  );
});

// An evaluator-derived closeout (no declared verdict) is keyed only under a closeout id the HOST
// supplied. The hook evaluator mints a fresh event id for every other Stop/PreCompact, and a direct
// forge call mints a per-call one: neither can be reproduced by a retry, so keying them would only
// move every ordinary closeout onto the keyed persistence path.
describe("evaluator-derived closeout receipt key", () => {
  const derived = (input: Partial<HookEvaluationInput>) => evaluateHookEvent(createDemoDataset(), {
    ...SCOPE,
    sessionId: "session_derived_key",
    eventName: "Stop",
    ...input
  }).receipt;

  it.each(["Stop", "PreCompact"] as const)(
    "%s: stays unkeyed when the host supplied no closeout id",
    (eventName) => {
      const first = derived({ eventName });
      const second = derived({ eventName });
      expect(first?.toolName).toBe("hub_evaluate_skill_forge");
      expect(first?.idempotencyKey).toBeUndefined();
      expect(second?.idempotencyKey).toBeUndefined();
      expect(first?.id).not.toBe(second?.id);
    }
  );

  it("stays unkeyed for a direct forge call, even one carrying a per-call closeout id", () => {
    const receipt = evaluateSkillForge({
      dataset: createDemoDataset(),
      ...SCOPE,
      sessionId: "session_skeleton",
      closeoutEventId: "skill-forge-call:fixture"
    }).receipt;
    expect(receipt.idempotencyKey).toBeUndefined();
  });

  it("replays one key and one receipt id under a host-supplied closeout id", () => {
    const first = derived({ closeoutEventId: "evt_derived_key" });
    const retry = derived({ closeoutEventId: "evt_derived_key" });
    expect(first?.idempotencyKey).toMatch(/^skill-forge-closeout:[0-9a-f]{64}$/);
    expect(retry?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(retry?.id).toBe(first?.id);
  });

  it("scopes the key to the project as well", () => {
    const keyIn = (projectId: string) => evaluateSkillForge({
      dataset: createDemoDataset(),
      ...SCOPE,
      projectId,
      sessionId: "session_derived_key",
      closeoutEventId: "evt_derived_key",
      closeoutEventHostStable: true
    }).receipt.idempotencyKey;
    expect(keyIn("proj_serai")).toMatch(/^skill-forge-closeout:/);
    expect(keyIn("proj_serai")).toBe(keyIn("proj_serai"));
    expect(keyIn("proj_avenoxos")).not.toBe(keyIn("proj_serai"));
  });

  it.each<[string, Partial<HookEvaluationInput>]>([
    ["another closeout event of the same session", { closeoutEventId: "evt_derived_key_2" }],
    ["another session reusing the event id", { sessionId: "session_derived_key_other" }],
    ["another actor reusing the session and event id", { actorId: "agent_claude_code" }],
    ["the same closeout declaring a verdict", { noSkillReason: VERDICT }]
  ])("never collapses onto %s", (_name, other) => {
    const base = derived({ closeoutEventId: "evt_derived_key" });
    const different = derived({ closeoutEventId: "evt_derived_key", ...other });
    expect(different?.idempotencyKey).toBeDefined();
    expect(different?.idempotencyKey).not.toBe(base?.idempotencyKey);
    expect(different?.id).not.toBe(base?.id);
  });
});

describe("replayableDeclaredVerdictReceiptId", () => {
  const base = { ...SCOPE, declaredNoSkillReason: VERDICT };

  it("names the receipt evaluateSkillForge mints for a closeout a retry can reproduce", () => {
    for (const identity of [
      { sessionId: "session_cd32_id", closeoutEventId: "evt_cd32_id" },
      { sessionId: "session_cd32_id" }
    ]) {
      const expected = replayableDeclaredVerdictReceiptId({ ...base, ...identity });
      expect(expected).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const first = evaluateSkillForge({ dataset: createDemoDataset(), ...base, ...identity }).receipt;
      const retry = evaluateSkillForge({ dataset: createDemoDataset(), ...base, ...identity }).receipt;
      expect(first.id).toBe(expected);
      expect(retry.id).toBe(first.id);
    }
  });

  it("gives another closeout of the same verdict another receipt id", () => {
    expect(replayableDeclaredVerdictReceiptId({ ...base, sessionId: "session_cd32_id", closeoutEventId: "evt_a" }))
      .not.toBe(replayableDeclaredVerdictReceiptId({ ...base, sessionId: "session_cd32_id", closeoutEventId: "evt_b" }));
  });

  it("is undefined when nothing identifies a retry, or nothing was declared", () => {
    expect(replayableDeclaredVerdictReceiptId(base)).toBeUndefined();
    expect(replayableDeclaredVerdictReceiptId({ ...SCOPE, sessionId: "session_cd32_id", closeoutEventId: "evt_a" }))
      .toBeUndefined();
    // A per-call key is fresh every time, so its receipt id is too.
    const sessionless = [0, 1].map(() => evaluateSkillForge({ dataset: createDemoDataset(), ...base }).receipt.id);
    expect(sessionless[0]).not.toBe(sessionless[1]);
  });
});

// Blocker B-985a3e31-r2 #1: a retry of a keyed closeout whose first attempt stored its receipt and
// then died partway through the rest must write every row the first attempt did not, and none it
// did. The fault is a crash BEFORE a given write, so the rows before it are durable and the rest are
// not. The retry runs later (the clock moved on) and, for the durable stores, in a fresh process
// that reopens the store from disk.
describe("a keyed Stop closeout resumed after a crash partway through its unit", () => {
  const SESSION = "session_cd32_partial";
  const CLOSEOUT_EVENT = "evt_cd32_partial_closeout";
  const FIRST_AT = "2026-09-27T10:00:00.000Z";
  const RETRY_AT = "2026-09-27T10:05:00.000Z";
  const MIRROR_SCOPE = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
  // Every append the closeout unit (and its observations) may make, up to its completion marker.
  const UNIT_WRITES = new Set([
    "appendReceipt",
    "appendSkillForgeCluster",
    "appendSkillUsage",
    "appendSkillOutcomeEvent",
    "appendSkillAttributionEvent",
    "appendForgeActionEvent",
    "appendSkillForgeObservation",
    "appendHookEvent"
  ]);
  const stopInput: HookEvaluationInput = {
    ...SCOPE,
    sessionId: SESSION,
    eventName: "Stop",
    closeoutEventId: CLOSEOUT_EVENT,
    noSkillReason: VERDICT,
    loadedSkillNames: ["serai-skill-forge"],
    skillOutcomes: [
      { slug: "serai-skill-forge", outcome: "helped", note: "Closed the loop as written." },
      { slug: "serai-agent-bootstrap", outcome: "misled", note: "Named a verb that no longer exists." }
    ]
  };

  let directory: string;
  const sqliteStores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-cd32-partial-"));
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const store of sqliteStores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function seed(): HubDataset {
    // Appended through a store, so the work receipt joins the chain the SQLite seed check verifies.
    const seeded = new InMemoryHubStore(createDemoDataset());
    seeded.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: SESSION,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      completedAt: "2026-09-27T09:30:00.000Z",
      input: { branch: "cd32-partial" }
    }));
    return seeded.snapshot();
  }

  /** A crash just BEFORE the `failAt`-th unit write (0-based); with no `failAt` it only records. */
  function withCrash<T extends InMemoryHubStore>(store: T, failAt?: number): { store: T; writes: string[] } {
    const writes: string[] = [];
    const proxy = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (typeof property === "string" && UNIT_WRITES.has(property)) {
          return (...args: unknown[]) => {
            if (writes.length === failAt) throw new Error(`injected crash before ${property}`);
            writes.push(property);
            return (value as (...inner: unknown[]) => unknown).apply(target, args);
          };
        }
        return (value as (...inner: unknown[]) => unknown).bind(target);
      }
    });
    return { store: proxy, writes };
  }

  function closeOut(store: InMemoryHubStore, at: string): void {
    vi.setSystemTime(new Date(at));
    const evaluation = evaluateHookEvent(store.snapshot(), stopInput);
    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId: SESSION });
  }

  /** The closeout's rows as a comparable census: counts, and whether each kind is duplicate-free. */
  function census(dataset: HubDataset) {
    const receipts = dataset.receipts.filter((receipt) =>
      receipt.sessionId === SESSION && receipt.toolName === "hub_evaluate_skill_forge");
    const receiptId = receipts[0]?.id;
    const events = dataset.hookEvents.filter((event) => event.id === CLOSEOUT_EVENT);
    const outcomes = dataset.skillOutcomeEvents.filter((event) => receiptId !== undefined && event.receiptId === receiptId);
    const attributions = dataset.skillAttributionEvents.filter((event) => event.sessionId === SESSION);
    const observations = dataset.skillForgeObservations.filter((observation) =>
      receiptId !== undefined && observation.sourceReceiptIds.includes(receiptId));
    const usage = Object.fromEntries(["skill_serai_skill_forge", "skill_serai_agent_bootstrap"].map((skillId) => {
      const record = dataset.skillUsage.find((item) => item.skillId === skillId);
      return [skillId, {
        outcomes: record?.outcomes ?? {},
        evidenceForReceipt: record ? skillOutcomeEvidence(record).filter((entry) => entry.receiptId === receiptId).length : 0
      }];
    }));
    return {
      receipts: receipts.length,
      events: events.length,
      eventCitesStoredReceipt: events.every((event) => event.receiptId === receiptId),
      outcomes: outcomes.length,
      distinctOutcomes: new Set(outcomes.map((event) => event.id)).size,
      attributions: attributions.length,
      distinctAttributions: new Set(attributions.map((event) => event.sourceHash)).size,
      forgeActions: dataset.forgeActionEvents.filter((event) => event.sessionId === SESSION).length,
      observations: observations.length,
      usage
    };
  }

  // One uninterrupted closeout on a fresh store is the census every resumed closeout must match.
  function uninterrupted() {
    const probe = withCrash(new InMemoryHubStore(seed()));
    closeOut(probe.store, FIRST_AT);
    return { census: census(probe.store.snapshot()), writes: probe.writes };
  }

  it("pins what one uninterrupted closeout writes, receipt first and completion marker last", () => {
    const { census: once, writes } = uninterrupted();
    expect(writes[0]).toBe("appendReceipt");
    expect(writes.at(-1)).toBe("appendHookEvent");
    expect(writes.filter((write) => write === "appendHookEvent")).toHaveLength(1);
    // The Forge observation is written before the marker, never after it.
    expect(writes.lastIndexOf("appendSkillForgeObservation")).toBeGreaterThan(0);
    expect(writes.lastIndexOf("appendSkillForgeObservation")).toBeLessThan(writes.length - 1);
    expect(once).toMatchObject({ receipts: 1, events: 1, eventCitesStoredReceipt: true, forgeActions: 1 });
    expect(once.outcomes).toBe(2);
    expect(once.distinctOutcomes).toBe(2);
    expect(once.attributions).toBeGreaterThan(0);
    expect(once.distinctAttributions).toBe(once.attributions);
    // The Forge observation plus the misled rating's correction.
    expect(once.observations).toBe(2);
    expect(once.usage.skill_serai_skill_forge?.evidenceForReceipt).toBe(1);
    expect(once.usage.skill_serai_agent_bootstrap?.evidenceForReceipt).toBe(1);
  });

  // A crash before each write of the unit: before the receipt, after it, and after every dependent
  // row, up to the one just before the completion marker.
  const unitWriteCount = (() => {
    const probe = withCrash(new InMemoryHubStore(seed()));
    const evaluation = evaluateHookEvent(probe.store.snapshot(), stopInput);
    persistHookEvaluationOnHostStore({ store: probe.store, evaluation, ...SCOPE, sessionId: SESSION });
    return probe.writes.length;
  })();
  const positions = Array.from({ length: unitWriteCount }, (_, index) => index);

  it("crashes at every write of the unit", () => {
    expect(uninterrupted().writes).toHaveLength(unitWriteCount);
  });

  // Before the receipt the in-memory store holds nothing of this closeout to replay against (only
  // the evaluator's pre-existing in-place rating projection); the durable stores cover that point.
  it.each(positions.slice(1))("memory: a crash before unit write %i, then an in-process retry, leaves each row once", (failAt) => {
    const { census: once } = uninterrupted();
    const store = new InMemoryHubStore(seed());
    expect(() => closeOut(withCrash(store, failAt).store, FIRST_AT)).toThrow(/injected crash/);
    expect(census(store.snapshot()).events, "the crash left the closeout incomplete").toBe(0);
    closeOut(store, RETRY_AT);
    expect(census(store.snapshot())).toEqual(once);
  });

  it.each(positions)("jsonl: a crash before unit write %i, then a retry in a fresh process, leaves each row once", (failAt) => {
    const { census: once } = uninterrupted();
    const path = join(directory, `partial-${failAt}.jsonl`);
    const base = seed();
    expect(() => closeOut(withCrash(new JsonlHubStore(structuredClone(base), path), failAt).store, FIRST_AT))
      .toThrow(/injected crash/);
    const retry = new JsonlHubStore(structuredClone(base), path);
    expect(census(retry.snapshot()).events).toBe(0);
    closeOut(retry, RETRY_AT);
    expect(census(new JsonlHubStore(structuredClone(base), path).snapshot())).toEqual(once);
  });

  it.each(positions)("sqlite: a crash before unit write %i, then a retry in a fresh process, leaves each row once", (failAt) => {
    const { census: once } = uninterrupted();
    const path = join(directory, `partial-${failAt}.sqlite`);
    const base = seed();
    const open = () => {
      const store = new SqliteHubStore(structuredClone(base), path);
      sqliteStores.push(store);
      return store;
    };
    const close = (store: SqliteHubStore) => {
      store.close();
      sqliteStores.splice(sqliteStores.indexOf(store), 1);
    };
    const crashed = open();
    expect(() => closeOut(withCrash(crashed, failAt).store, FIRST_AT)).toThrow(/injected crash/);
    close(crashed);
    const retry = open();
    expect(census(retry.snapshot()).events).toBe(0);
    closeOut(retry, RETRY_AT);
    close(retry);
    expect(census(open().snapshot())).toEqual(once);
  });

  it.each(positions)(
    "mirror: a crash before unit write %i, a drain, then a retry on the republished snapshot, leaves each row once durably",
    async (failAt) => {
      const { census: once } = uninterrupted();
      const base = seed();
      // The durable store the sync daemon drains the outbox into and republishes the snapshot from.
      const durable = new InMemoryHubStore(structuredClone(base));
      expect(() => closeOut(withCrash(new MirrorSnapshotStore(structuredClone(base), directory), failAt).store, FIRST_AT))
        .toThrow(/injected crash/);
      await drainAndPersistMirror(directory, durable, undefined, MIRROR_SCOPE);
      const retry = new MirrorSnapshotStore(structuredClone(base), directory);
      expect(census(retry.snapshot()).events).toBe(0);
      closeOut(retry, RETRY_AT);
      const drained = await drainOutbox(directory, durable);
      expect(drained.errors).toEqual([]);
      expect(census(durable.snapshot())).toEqual(once);
    }
  );

  it("resumes a crash right before the completion marker by writing only the marker", () => {
    const { writes } = uninterrupted();
    const path = join(directory, "marker-only.jsonl");
    const base = seed();
    expect(() => closeOut(withCrash(new JsonlHubStore(structuredClone(base), path), writes.length - 1).store, FIRST_AT))
      .toThrow(/injected crash before appendHookEvent/);
    const retry = withCrash(new JsonlHubStore(structuredClone(base), path));
    closeOut(retry.store, RETRY_AT);
    expect(retry.writes).toEqual(["appendHookEvent"]);
  });
});
