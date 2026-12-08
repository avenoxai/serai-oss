import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SdkCapabilityContract } from "../src/contracts/index.js";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  JsonlHubStore,
  MirrorSnapshotStore,
  readOutboxDeadLetters,
  readSyncState,
  SqliteHubStore
} from "../src/store.js";
import {
  OUTBOX_CAPTURE_METHODS,
  OUTBOX_WRITE_METHODS,
  type OutboxWriteMethod
} from "../src/store/mirror.js";
import type { HubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

type MethodKeys<T> = {
  [Key in keyof T]-?: NonNullable<T[Key]> extends (...args: infer _Arguments) => unknown ? Key : never;
}[keyof T] & string;

type UncoveredMethodKeys<Candidate, Contract> = Exclude<MethodKeys<Candidate>, MethodKeys<Contract>>;
type ExpectNoUncoveredMethods<Methods extends never> = Methods;

type _HubStoreHasNoMethodsOutsideCanonicalContract = ExpectNoUncoveredMethods<
  UncoveredMethodKeys<HubStore, SdkCapabilityContract>
>;
type _CanonicalContractHasNoMethodsOutsideHubStore = ExpectNoUncoveredMethods<
  UncoveredMethodKeys<SdkCapabilityContract, HubStore>
>;

type HypotheticalStoreWithUnclassifiedMethod = HubStore & {
  hypotheticalUnenumeratedMethod(): void;
};

type HypotheticalUncoveredMethods = UncoveredMethodKeys<
  HypotheticalStoreWithUnclassifiedMethod,
  SdkCapabilityContract
>;

// This expected compiler error is the construction proof for R13: applying the
// same coverage assertion to a store with an unclassified method makes typecheck
// fail until that method is added to the canonical capability contract.
// @ts-expect-error hypotheticalUnenumeratedMethod is deliberately not in the contract
type _HypotheticalStoreFailsCoverage = ExpectNoUncoveredMethods<HypotheticalUncoveredMethods>;

const HYPOTHETICAL_UNCOVERED_METHODS = [
  "hypotheticalUnenumeratedMethod"
] as const satisfies readonly HypotheticalUncoveredMethods[];

type HubStoreMethod = MethodKeys<HubStore>;
type OutboxMethodRole = "capture" | "replay-only";

// One semantic classification, checked against the derived HubStore method keys.
// The runtime expectations below derive both mirror lists from this contract map:
// capture methods populate both lists; replay-only methods populate only writes.
const OUTBOX_METHOD_CONTRACT = {
  appendReceipt: "capture",
  appendRun: "capture",
  appendRunEvent: "capture",
  appendWorkflowTask: "capture",
  appendDelegationRecord: "capture",
  upsertAgentHeartbeat: "capture",
  appendHookEvent: "capture",
  appendPolicyDecisionEvent: "capture",
  appendSkillForgeObservation: "capture",
  appendSkillForgeCluster: "replay-only",
  appendSkillUsage: "capture",
  appendCoachSuppression: "capture",
  appendScratchpadNote: "capture",
  intakeScratchpadNote: "replay-only",
  appendRetrievalReceipt: "capture",
  // SKR-6: the FK PARENT of appendSkillOutcomeEvent / appendSkillAttributionEvent below. The
  // closeout adopts a rated shipped bundle skill on the mirror path, so capturing the children
  // without this one journals rows whose `skill_id` references a `skill_candidates` row that never
  // reaches the durable store — a 23503 that is not a permanent error and burns the replay budget.
  appendSkillCandidate: "capture",
  appendSkillAttributionEvent: "capture",
  appendForgeActionEvent: "capture",
  appendSkillOutcomeEvent: "capture",
  recordRunEvent: "capture",
  setSessionIntentState: "capture",
  setActorScopeIntentState: "capture",
  emitWarRoomEvent: "capture"
} as const satisfies Partial<Record<HubStoreMethod, OutboxMethodRole>>;

type ExpectNoOverlap<Overlap extends never> = Overlap;

// Outbox methods that are deliberately NOT HubStore methods, so the contract map above cannot
// hold them (it accepts HubStore method keys only). Each journals an intent rather than a
// captured store call, and the drain replays it only through its own dedicated path in
// mirror.ts, never through the generic `target[record.method]` dispatch. Adding a name here is
// a contract decision: the checks below require that it is not a HubStore method, is never
// captured, and never reaches a same-named method on the replay target.
const OUTBOX_NON_STORE_REPLAY_METHODS = [
  // Journaled by MirrorSnapshotStore.queueMemoryAdd after approval-free admission; replayed
  // alone by drainIsolatedMemoryAdd through the governed hub.record_memory route.
  "invokeMemoryAdd"
] as const satisfies readonly OutboxWriteMethod[];

type OutboxNonStoreReplayMethod = (typeof OUTBOX_NON_STORE_REPLAY_METHODS)[number];

type _NonStoreReplayMethodsAreNotOnHubStore = ExpectNoOverlap<Extract<OutboxNonStoreReplayMethod, keyof HubStore>>;

// Construction proof: the same overlap check rejects a name the HubStore interface declares.
// @ts-expect-error appendReceipt is a HubStore method, so it cannot be a non-store replay method
type _HubStoreMethodFailsNonStoreCheck = ExpectNoOverlap<Extract<"appendReceipt", keyof HubStore>>;

// Every concrete HubStore implementation: the runtime twin of the interface check above.
const CONCRETE_STORE_PROTOTYPES = {
  InMemoryHubStore: InMemoryHubStore.prototype,
  JsonlHubStore: JsonlHubStore.prototype,
  SqliteHubStore: SqliteHubStore.prototype,
  MirrorSnapshotStore: MirrorSnapshotStore.prototype,
  SupabaseHubStore: SupabaseHubStore.prototype
} as const satisfies Record<string, HubStore>;

function expectedOutboxMethods(role?: OutboxMethodRole): string[] {
  return Object.entries(OUTBOX_METHOD_CONTRACT)
    .filter(([, methodRole]) => role === undefined || methodRole === role)
    .map(([method]) => method)
    .sort();
}

function assertExactMethods(
  name: string,
  actual: readonly string[],
  expected: readonly string[]
): void {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((method) => !actualSet.has(method)).sort();
  const extra = [...actualSet].filter((method) => !expectedSet.has(method)).sort();
  const duplicates = actual.filter((method, index) => actual.indexOf(method) !== index).sort();

  expect(
    { missing, extra, duplicates },
    `${name} contract drift: missing=[${missing.join(", ")}]; extra=[${extra.join(", ")}]; duplicates=[${duplicates.join(", ")}]`
  ).toEqual({ missing: [], extra: [], duplicates: [] });
}

describe("derived store method contracts", () => {
  it("detects a hypothetical method missing from the canonical store contract", () => {
    expect(HYPOTHETICAL_UNCOVERED_METHODS).toEqual(["hypotheticalUnenumeratedMethod"]);
  });

  it("pins mirror capture methods to the derived store contract", () => {
    assertExactMethods("OUTBOX_CAPTURE_METHODS", OUTBOX_CAPTURE_METHODS, expectedOutboxMethods("capture"));
  });

  it("pins mirror write methods to the derived store contract plus the non-store replay allowlist", () => {
    const storeMethods = expectedOutboxMethods();
    expect(OUTBOX_NON_STORE_REPLAY_METHODS.filter((method) => storeMethods.includes(method))).toEqual([]);
    assertExactMethods("OUTBOX_WRITE_METHODS", OUTBOX_WRITE_METHODS, [...storeMethods, ...OUTBOX_NON_STORE_REPLAY_METHODS]);
  });
});

describe.each(OUTBOX_NON_STORE_REPLAY_METHODS)("non-store outbox replay method %s", (method) => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-outbox-non-store-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is never captured from a store call", () => {
    expect(OUTBOX_CAPTURE_METHODS).not.toContain(method);
  });

  it.each(Object.entries(CONCRETE_STORE_PROTOTYPES))("is not a method of %s", (_name, prototype) => {
    expect(method in prototype).toBe(false);
  });

  it("replays only through its dedicated drain path, never through a same-named target method", async () => {
    appendOutboxRecord(dir, method, [{}]);
    const sameNamed = vi.fn();
    const target = Object.assign(new InMemoryHubStore(createEmptyDataset()), { [method]: sameNamed });

    const result = await drainOutbox(dir, target);

    expect(sameNamed).not.toHaveBeenCalled();
    // The dedicated path owns the record: a malformed intent is quarantined as permanent, not as
    // an unknown method the generic dispatch failed to resolve, and it is never acked as pushed.
    expect(result).toMatchObject({ pushed: 0, skipped: 1, deferred: false });
    expect(readOutboxDeadLetters(dir)).toEqual([
      expect.objectContaining({ seq: 1, method, errorKind: "permanent" })
    ]);
    expect(readSyncState(dir).pushedKeys).toEqual([]);
  });
});
