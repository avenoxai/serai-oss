import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT } from "../src/sdk-evolution.js";
import {
  datasetWithSessionCloseoutOverlay,
  emptySessionCloseoutOverlay,
  readSessionCloseoutOverlayOnStore,
  sessionCloseoutOverlayFromRows,
  sessionCloseoutOverlayRowFromOutboxRecord,
  storeHasLaggingSessionCloseoutView,
  type SessionCloseoutOverlay
} from "../src/session-closeout-overlay.js";
import { CLOSEOUT_OBSERVED_FACTS_METADATA_KEY } from "../src/skill-closeout-enforcement.js";
import { slugifySkillName } from "../src/skills.js";
import {
  compactOutboxThroughHighWater,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  MirrorSnapshotStore,
  PermanentOutboxError,
  persistMirrorSnapshot,
  readOutboxRecords,
  readSyncState,
  writeSyncState
} from "../src/store.js";
import type { HookEventRecord, HubDataset, SkillAttributionEvent } from "../src/types.js";

/**
 * LOAD-REGRESSION-0925 F2. On the local hook mirror every hook fire is a fresh process that boots
 * from `snapshot.json`; its session's newest writes sit in the outbox, and a drained batch sits in
 * neither place until the daemon re-pulls. Live 2026-09-25 02:03:47Z (session 5efba965): a Stop five
 * seconds after a Bash call saw `workAfterLoadCount: 0`, and the observed closeout evidence was never
 * written. These tests pin the overlay that closes that gap, and pin just as hard that a lagging
 * view which cannot prove complete coverage writes no observed evidence at all.
 */

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code" as const
};
const MIRROR_SCOPE = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
const FORGE = "serai-skill-forge";

function forgeSkillId(dataset: Pick<HubDataset, "skills">): string {
  const skill = dataset.skills.find((item) => slugifySkillName(item.name) === FORGE);
  if (!skill) throw new Error(`dataset has no ${FORGE} skill`);
  return skill.id;
}

function hookEvent(overrides: Partial<HookEventRecord> & Pick<HookEventRecord, "id" | "eventName" | "createdAt">): HookEventRecord {
  return {
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    actorId: SCOPE.actorId,
    surface: SCOPE.surface,
    decision: "record",
    reason: "test",
    ...overrides
  } as HookEventRecord;
}

const require = createRequire(import.meta.url);

/**
 * Count `snapshot.json` reads by wrapping the real `fs.readFileSync` and delegating to it (the
 * pattern `mirror-closeout-snapshot-reuse.test.ts` uses), so the real drain code runs end to end.
 */
function installSnapshotReadCounter(): { count: () => number; restore: () => void } {
  const fs = require("node:fs") as { readFileSync: (...args: unknown[]) => unknown };
  const original = fs.readFileSync;
  let count = 0;
  fs.readFileSync = function patched(this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].endsWith("snapshot.json")) count += 1;
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    count: () => count,
    restore: () => {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    }
  };
}

function observedRows(rows: readonly SkillAttributionEvent[], sessionId: string): string[] {
  return rows
    .filter((row) => row.sessionId === sessionId && row.metadata?.evidenceKind === "observed")
    .map((row) => row.eventKind)
    .sort();
}

describe("sessionCloseoutOverlayRowFromOutboxRecord", () => {
  it("keeps a PostToolUse hook event as work, projected to the closeout fields", () => {
    const row = sessionCloseoutOverlayRowFromOutboxRecord({
      method: "appendHookEvent",
      args: [hookEvent({
        id: "he_work",
        sessionId: "sess_a",
        eventName: "PostToolUse",
        toolName: "Bash",
        receiptId: "r_work",
        createdAt: "2026-09-25T02:03:42.000Z",
        metadata: { additionalContext: "large payload that must not ride the sidecar" }
      })]
    });
    expect(row).toMatchObject({ collection: "hookEvents", workspaceId: SCOPE.workspaceId, sessionId: "sess_a" });
    expect(row?.row).toMatchObject({ id: "he_work", eventName: "PostToolUse", toolName: "Bash", receiptId: "r_work", metadata: {} });
  });

  it("keeps a load report's loadedSkillNames and drops the rest of its metadata", () => {
    const row = sessionCloseoutOverlayRowFromOutboxRecord({
      method: "appendHookEvent",
      args: [hookEvent({
        id: "he_prompt",
        sessionId: "sess_a",
        eventName: "UserPromptSubmit",
        createdAt: "2026-09-25T02:03:25.000Z",
        metadata: { loadedSkillNames: [FORGE], skillHints: [{ slug: "x" }] }
      })]
    });
    expect(row?.row.metadata).toEqual({ loadedSkillNames: [FORGE] });
  });

  // LOADREG-F7: whether a read-before-edit is a load depends on the load's source kind and on the
  // skills a call authored, so the mirror overlay carries both (sources trimmed to name/slug/kind).
  it("keeps load source kinds and authored skill names, trimmed to what the closeout read uses", () => {
    const read = sessionCloseoutOverlayRowFromOutboxRecord({
      method: "appendHookEvent",
      args: [hookEvent({
        id: "he_read",
        sessionId: "sess_a",
        eventName: "PostToolUse",
        toolName: "Read",
        createdAt: "2026-09-25T02:03:20.000Z",
        metadata: {
          loadedSkillNames: [FORGE],
          loadedSkillSources: [{ name: FORGE, slug: FORGE, sourceKind: "skill_body_read", toolName: "Read", path: `/repo/.agents/skills/${FORGE}/SKILL.md` }, "junk"],
          additionalContext: "dropped"
        }
      })]
    });
    expect(read?.row.metadata).toEqual({
      loadedSkillNames: [FORGE],
      loadedSkillSources: [{ name: FORGE, slug: FORGE, sourceKind: "skill_body_read" }]
    });

    const edit = sessionCloseoutOverlayRowFromOutboxRecord({
      method: "appendHookEvent",
      args: [hookEvent({
        id: "he_edit",
        sessionId: "sess_a",
        eventName: "PostToolUse",
        toolName: "Edit",
        createdAt: "2026-09-25T02:03:30.000Z",
        metadata: { authoredSkillNames: [FORGE], commentFeedback: { findings: [] } }
      })]
    });
    expect(edit?.row.metadata).toEqual({ authoredSkillNames: [FORGE] });
  });

  it.each([
    ["a SessionStart with no load report", { method: "appendHookEvent", args: [hookEvent({ id: "he_s", sessionId: "sess_a", eventName: "SessionStart", createdAt: "2026-09-25T00:00:00.000Z" })] }],
    ["a sessionless receipt", { method: "appendReceipt", args: [{ id: "r1", workspaceId: SCOPE.workspaceId, toolName: "Bash" }] }],
    ["a method the closeout never reads", { method: "appendCoachSuppression", args: [{ id: "c1", workspaceId: SCOPE.workspaceId, sessionId: "sess_a" }] }],
    ["a non-PostToolUse Skill Forge observation", { method: "appendSkillForgeObservation", args: [{ id: "o1", workspaceId: SCOPE.workspaceId, sessionId: "sess_a", eventName: "Stop" }] }],
    ["a record with no payload", { method: "appendReceipt", args: [] }]
  ])("drops %s", (_label, record) => {
    expect(sessionCloseoutOverlayRowFromOutboxRecord(record)).toBeUndefined();
  });

  it("projects a receipt to the fields the work and failure scans read", () => {
    const row = sessionCloseoutOverlayRowFromOutboxRecord({
      method: "appendReceipt",
      args: [{ id: "r_bash", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, sessionId: "sess_a", actorId: SCOPE.actorId, toolName: "Bash", status: "failed", startedAt: "t0", completedAt: "t1", output: { huge: true } }]
    });
    expect(row).toEqual({
      collection: "receipts",
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_a",
      row: { id: "r_bash", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, sessionId: "sess_a", actorId: SCOPE.actorId, toolName: "Bash", status: "failed", startedAt: "t0", completedAt: "t1" }
    });
  });
});

describe("sessionCloseoutOverlayFromRows / datasetWithSessionCloseoutOverlay", () => {
  it("keeps only the scoped session's rows, once per id", () => {
    const rows = [
      { collection: "receipts" as const, workspaceId: SCOPE.workspaceId, sessionId: "sess_a", row: { id: "r1" } },
      { collection: "receipts" as const, workspaceId: SCOPE.workspaceId, sessionId: "sess_a", row: { id: "r1" } },
      { collection: "receipts" as const, workspaceId: SCOPE.workspaceId, sessionId: "sess_b", row: { id: "r2" } },
      { collection: "receipts" as const, workspaceId: "ws_other", sessionId: "sess_a", row: { id: "r3" } }
    ];
    const overlay = sessionCloseoutOverlayFromRows(rows, { workspaceId: SCOPE.workspaceId, sessionId: "sess_a" }, true);
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r1"]);
    expect(overlay.complete).toBe(true);
  });

  it("appends overlay rows and lets the snapshot's fuller row win an id collision", () => {
    const dataset = createDemoDataset();
    const existing = dataset.receipts[0]!;
    const overlay: SessionCloseoutOverlay = {
      ...emptySessionCloseoutOverlay(true),
      receipts: [
        { id: existing.id, toolName: "overlay-copy" } as never,
        { id: "r_overlay_only", toolName: "Bash" } as never
      ]
    };
    const view = datasetWithSessionCloseoutOverlay(dataset, overlay);
    expect(view.receipts).toHaveLength(dataset.receipts.length + 1);
    expect(view.receipts.find((row) => row.id === existing.id)?.toolName).toBe(existing.toolName);
    expect(view.receipts.some((row) => row.id === "r_overlay_only")).toBe(true);
    expect(dataset.receipts.some((row) => row.id === "r_overlay_only")).toBe(false);
  });

  it("returns the dataset itself when there is no overlay", () => {
    const dataset = createDemoDataset();
    expect(datasetWithSessionCloseoutOverlay(dataset, undefined)).toBe(dataset);
  });
});

describe("readSessionCloseoutOverlayOnStore", () => {
  it("answers undefined for a store whose snapshot is the authority", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(storeHasLaggingSessionCloseoutView(store)).toBe(false);
    expect(readSessionCloseoutOverlayOnStore(store, { workspaceId: SCOPE.workspaceId, sessionId: "sess_a" })).toBeUndefined();
  });

  it("answers undefined without a session: there is no key to read", () => {
    const store = { readSessionCloseoutOverlay: () => emptySessionCloseoutOverlay(true) };
    expect(readSessionCloseoutOverlayOnStore(store, { workspaceId: SCOPE.workspaceId })).toBeUndefined();
  });

  it("degrades a throwing lagging read to an empty, incomplete overlay", () => {
    const store = { readSessionCloseoutOverlay: () => { throw new Error("disk gone"); } };
    expect(readSessionCloseoutOverlayOnStore(store, { workspaceId: SCOPE.workspaceId, sessionId: "sess_a" }))
      .toEqual(emptySessionCloseoutOverlay(false));
  });
});

describe("the Stop closeout over a session overlay", () => {
  const sessionId = "sess_overlay_eval";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T02:03:47.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The load report and the Bash call the lagging snapshot never saw (the live 5efba965 shape). */
  function laggingRows(complete: boolean): SessionCloseoutOverlay {
    return {
      ...emptySessionCloseoutOverlay(complete),
      hookEvents: [
        hookEvent({ id: "he_load", sessionId, eventName: "UserPromptSubmit", createdAt: "2026-09-25T02:03:25.000Z", metadata: { loadedSkillNames: [FORGE] } }),
        hookEvent({ id: "he_bash", sessionId, eventName: "PostToolUse", toolName: "Bash", receiptId: "r_bash", createdAt: "2026-09-25T02:03:42.000Z", metadata: {} })
      ],
      receipts: [
        { id: "r_bash", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, sessionId, actorId: SCOPE.actorId, toolName: "Bash", status: "executed", startedAt: "2026-09-25T02:03:41.000Z", completedAt: "2026-09-25T02:03:42.000Z" } as never
      ]
    };
  }

  function stop(dataset: HubDataset, overlay?: SessionCloseoutOverlay) {
    return evaluateHookEvent(dataset, { ...SCOPE, sessionId, eventName: "Stop", loadedSkillNames: [FORGE] }, overlay ? { sessionCloseoutOverlay: overlay } : {});
  }

  it("sees no load boundary and no work from the lagging snapshot alone (the live failure)", () => {
    const evaluation = stop(createDemoDataset());
    const facts = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { eligible: boolean; facts: Array<{ source: string }> };
    expect(facts.eligible).toBe(false);
    expect(facts.facts[0]?.source).toBe("declared");
    expect(evaluation.observedSkillEvidence).toBeUndefined();
    expect(evaluation.observedSkillEvidenceCoverage).toBeUndefined();
  });

  it("plans the observed rows once the complete overlay supplies the load and the work", () => {
    const evaluation = stop(createDemoDataset(), laggingRows(true));
    const facts = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as {
      eligible: boolean;
      observedEvidenceCoverage: string;
      facts: Array<{ slug: string; source: string; workAfterLoadCount: number }>;
    };
    expect(facts.eligible).toBe(true);
    expect(facts.observedEvidenceCoverage).toBe("complete");
    expect(facts.facts).toEqual([expect.objectContaining({ slug: FORGE, source: "observed", workAfterLoadCount: 2 })]);
    expect(evaluation.observedSkillEvidenceCoverage).toBe("complete");
    expect(observedRows(evaluation.observedSkillEvidence ?? [], sessionId)).toEqual(["application", "verified_outcome"]);
  });

  it("writes nothing from an incomplete overlay, even when its rows prove the load and the work", () => {
    const evaluation = stop(createDemoDataset(), laggingRows(false));
    const facts = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { eligible: boolean; observedEvidenceCoverage: string };
    expect(facts.eligible).toBe(true);
    expect(facts.observedEvidenceCoverage).toBe("incomplete");
    expect(evaluation.observedSkillEvidence).toBeUndefined();
    expect(evaluation.observedSkillEvidenceCoverage).toBe("incomplete");
  });

  it("does not plan a second pair when the overlay already carries this session's observed rows", () => {
    const first = stop(createDemoDataset(), laggingRows(true));
    const overlay = laggingRows(true);
    overlay.skillAttributionEvents = [...(first.observedSkillEvidence ?? [])];
    vi.setSystemTime(new Date("2026-09-25T02:05:00.000Z"));
    const second = stop(createDemoDataset(), overlay);
    expect(second.observedSkillEvidence).toBeUndefined();
  });
});

describe("the persist spine on a lagging store", () => {
  const sessionId = "sess_overlay_persist";

  /** An in-memory store that declares itself a lagging cache, the way the local mirror does. */
  class LaggingStore extends InMemoryHubStore {
    readSessionCloseoutOverlay(): SessionCloseoutOverlay {
      return emptySessionCloseoutOverlay(true);
    }
  }

  function evaluationWithObservedRows(store: InMemoryHubStore, coverage?: SessionCloseoutOverlay) {
    store.appendHookEvent(hookEvent({ id: "he_load_p", sessionId, eventName: "UserPromptSubmit", createdAt: "2026-09-25T02:03:25.000Z", metadata: { loadedSkillNames: [FORGE] } }));
    store.appendHookEvent(hookEvent({ id: "he_bash_p", sessionId, eventName: "PostToolUse", toolName: "Bash", createdAt: "2026-09-25T02:03:42.000Z", metadata: {} }));
    return evaluateHookEvent(store.snapshot(), { ...SCOPE, sessionId, eventName: "Stop", loadedSkillNames: [FORGE] }, coverage ? { sessionCloseoutOverlay: coverage } : {});
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T02:03:47.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops observed rows a lagging-store closeout planned without an overlay", () => {
    const store = new LaggingStore(createDemoDataset());
    const evaluation = evaluationWithObservedRows(store);
    expect(evaluation.observedSkillEvidence?.length).toBe(2);
    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
    expect(observedRows(store.snapshot().skillAttributionEvents, sessionId)).toEqual([]);
    expect(evaluation.observedSkillEvidence).toBeUndefined();
  });

  it("persists them when the evaluation proved complete coverage", () => {
    const store = new LaggingStore(createDemoDataset());
    const evaluation = evaluationWithObservedRows(store, emptySessionCloseoutOverlay(true));
    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
    expect(observedRows(store.snapshot().skillAttributionEvents, sessionId)).toEqual(["application", "verified_outcome"]);
  });

  it("leaves an authoritative store's closeout unchanged", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluationWithObservedRows(store);
    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId });
    expect(observedRows(store.snapshot().skillAttributionEvents, sessionId)).toEqual(["application", "verified_outcome"]);
  });

  it("dedupes the native load against the overlay's load row instead of minting a second one", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skillId = forgeSkillId(store.snapshot());
    const peerLoad = {
      id: "skill_attr_peer_load",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      skillId,
      eventKind: "load",
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      confidence: 1,
      receiptIds: [],
      sourceHash: "test-peer-load",
      sessionId,
      occurredAt: "2026-09-25T02:03:25.000Z",
      createdAt: "2026-09-25T02:03:25.000Z",
      metadata: { actorId: SCOPE.actorId, nativeLoad: true }
    } as SkillAttributionEvent;
    const overlay: SessionCloseoutOverlay = { ...emptySessionCloseoutOverlay(true), skillAttributionEvents: [peerLoad] };
    const evaluation = evaluateHookEvent(store.snapshot(), { ...SCOPE, sessionId, eventName: "Stop", loadedSkillNames: [FORGE] }, { sessionCloseoutOverlay: overlay });
    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE, sessionId, sessionCloseoutOverlay: overlay });
    const loads = store.snapshot().skillAttributionEvents.filter((row) => row.sessionId === sessionId && row.eventKind === "load");
    expect(loads).toEqual([]);
    expect(evaluation.event.metadata?.nativeSkillLoads).toEqual({ minted: [], alreadyRecorded: 1, unresolved: 0 });
  });
});

describe("MirrorSnapshotStore.readSessionCloseoutOverlay and the drain sidecar", () => {
  const sessionId = "sess_mirror_overlay";
  let dir: string;
  let clock: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-closeout-overlay-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    clock = Date.now();
    vi.setSystemTime(clock);
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Advance the fake wall clock one second, so every drain and publication is strictly ordered. */
  function tick(): void {
    clock += 1_000;
    vi.setSystemTime(clock);
  }

  function bashReceipt(id: string, session = sessionId) {
    return createReceipt({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: session,
      toolName: "Bash",
      riskLevel: "read",
      status: "executed",
      input: { command: "ls" }
    });
  }

  function append(...receipts: ReturnType<typeof bashReceipt>[]): void {
    const writer = new MirrorSnapshotStore(createEmptyDataset(), dir);
    for (const receipt of receipts) writer.appendReceipt(receipt);
  }

  function readerOverlay(): SessionCloseoutOverlay {
    return new MirrorSnapshotStore(createEmptyDataset(), dir).readSessionCloseoutOverlay({ workspaceId: SCOPE.workspaceId, sessionId });
  }

  function sidecar(): {
    coveredOnceSyncedAt: string;
    carriedThroughSeq: number;
    entries: Array<{ collection: string; sessionId: string; seq: number; row: { id: string } }>;
  } {
    return JSON.parse(readFileSync(join(dir, "closeout-session-rows.json"), "utf8"));
  }

  /** What a build without the sidecar does: push, advance the HWM, compact, write nothing else. */
  async function oldBuildDrain(target: InMemoryHubStore): Promise<void> {
    const records = readOutboxRecords(dir, readSyncState(dir).lastPushedSeq);
    for (const record of records) {
      if (record.method === "appendReceipt") target.appendReceipt(record.args?.[0] as never);
    }
    const lastPushedSeq = records.reduce((max, record) => Math.max(max, record.seq), readSyncState(dir).lastPushedSeq);
    writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq });
    compactOutboxThroughHighWater(dir);
  }

  it("reads pending outbox rows but stays incomplete until a drain has written the sidecar", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_pending"));
    const overlay = readerOverlay();
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r_pending"]);
    expect(overlay.complete).toBe(false);
  });

  it("is complete from the very first drain of a fresh outbox: nothing was ever drained past it", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_first"));
    tick();
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    expect(sidecar()).toMatchObject({ coveredOnceSyncedAt: new Date(0).toISOString(), carriedThroughSeq: readSyncState(dir).lastPushedSeq });
    const overlay = readerOverlay();
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r_first"]);
    expect(overlay.complete).toBe(true);
  });

  it("carries drained rows through the sidecar across the drain-to-repull gap", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_warmup", "sess_other"));
    tick();
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    tick();
    append(bashReceipt("r_drained"));
    tick();
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    expect(readOutboxRecords(dir)).toHaveLength(0);

    const overlay = readerOverlay();
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r_drained"]);
    expect(overlay.complete).toBe(true);
    expect(sidecar().entries.map((entry) => entry.row.id).sort()).toEqual(["r_drained", "r_warmup"]);
  });

  it("reads incomplete once an older build drains past the watermark, and restarts coverage (review F1)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_new_build"));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, hub);
    expect(readerOverlay().complete).toBe(true);

    // The still-running old daemon drains a failure receipt and never writes the sidecar.
    tick();
    append(bashReceipt("r_old_build"));
    tick();
    await oldBuildDrain(hub);
    const afterOldDrain = readerOverlay();
    expect(afterOldDrain.receipts.map((row) => row.id)).toEqual(["r_new_build"]);
    expect(afterOldDrain.complete).toBe(false);

    // The next new-build drain sees the gap and restarts coverage: still incomplete until a snapshot
    // published after the restart can hold what the old build drained.
    tick();
    append(bashReceipt("r_after_gap"));
    tick();
    await drainOutbox(dir, hub);
    expect(sidecar().carriedThroughSeq).toBe(readSyncState(dir).lastPushedSeq);
    expect(readerOverlay().complete).toBe(false);
    tick();
    persistMirrorSnapshot(dir, hub.snapshot(), MIRROR_SCOPE);
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const recovered = reader.readSessionCloseoutOverlay({ workspaceId: SCOPE.workspaceId, sessionId });
    expect(recovered.complete).toBe(true);
    // The union the closeout reads now holds all three, the old build's included.
    const view = datasetWithSessionCloseoutOverlay(reader.snapshot(), recovered);
    expect(view.receipts.filter((row) => row.sessionId === sessionId).map((row) => row.id).sort())
      .toEqual(["r_after_gap", "r_new_build", "r_old_build"]);
  });

  it("starts coverage incomplete when the sidecar first appears after earlier drains", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_before_upgrade"));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    await oldBuildDrain(hub);
    tick();
    append(bashReceipt("r_after_upgrade"));
    tick();
    await drainOutbox(dir, hub);
    expect(readerOverlay().complete).toBe(false);
    tick();
    persistMirrorSnapshot(dir, hub.snapshot(), MIRROR_SCOPE);
    expect(readerOverlay().complete).toBe(true);
  });

  it("is incomplete when the sidecar cannot be read", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_first"));
    tick();
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    writeFileSync(join(dir, "closeout-session-rows.json"), "{not json");
    expect(readerOverlay()).toMatchObject({ complete: false });
  });

  it("never parses snapshot.json while draining, however large the sidecar grows (review F2)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(...Array.from({ length: 600 }, (_, index) => bashReceipt(`r_bulk_${index}`)));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, hub);
    expect(sidecar().entries).toHaveLength(600);
    // The drain that used to re-parse: the sidecar is already past the old 512-row threshold.
    append(bashReceipt("r_next"));
    tick();
    const reads = installSnapshotReadCounter();
    try {
      await drainOutbox(dir, hub);
    } finally {
      reads.restore();
    }
    expect(reads.count()).toBe(0);
    expect(sidecar().entries).toHaveLength(601);
  });

  it("parses a peer's newer generation once for both Stop closeout reads (review F6)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    tick();
    const peer = createDemoDataset();
    peer.receipts.push(bashReceipt("r_peer"));
    persistMirrorSnapshot(dir, peer, MIRROR_SCOPE);

    const reads = installSnapshotReadCounter();
    let overlay: SessionCloseoutOverlay;
    try {
      await reader.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId });
      overlay = reader.readSessionCloseoutOverlay({ workspaceId: SCOPE.workspaceId, sessionId });
    } finally {
      reads.restore();
    }
    expect(reads.count()).toBe(1);
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r_peer"]);
  });

  it("parses again when yet another generation lands between the two reads (review F6)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    tick();
    const first = createDemoDataset();
    first.receipts.push(bashReceipt("r_first_peer"));
    persistMirrorSnapshot(dir, first, MIRROR_SCOPE);

    const reads = installSnapshotReadCounter();
    let overlay: SessionCloseoutOverlay;
    try {
      await reader.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId });
      tick();
      const second = createDemoDataset();
      second.receipts.push(bashReceipt("r_first_peer"), bashReceipt("r_second_peer"));
      persistMirrorSnapshot(dir, second, MIRROR_SCOPE);
      const afterPublish = reads.count();
      overlay = reader.readSessionCloseoutOverlay({ workspaceId: SCOPE.workspaceId, sessionId });
      expect(reads.count() - afterPublish).toBe(1);
    } finally {
      reads.restore();
    }
    expect(overlay.receipts.map((row) => row.id).sort()).toEqual(["r_first_peer", "r_second_peer"]);
  });

  it("prunes at publication: by id against the candidate, and by the drained cursor it proves (review F2)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_in_candidate"), bashReceipt("r_never_in_a_snapshot"));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    const drained = await drainOutbox(dir, hub);
    expect(sidecar().entries).toHaveLength(2);

    // A plain publisher that holds only one of them prunes only that one.
    const partial = createDemoDataset();
    partial.receipts.push(hub.snapshot().receipts.find((row) => row.id === "r_in_candidate")!);
    tick();
    persistMirrorSnapshot(dir, partial, MIRROR_SCOPE);
    expect(sidecar().entries.map((entry) => entry.row.id)).toEqual(["r_never_in_a_snapshot"]);

    // A drain-then-refresh publisher proves its cursor: whatever it drained leaves, even a row whose
    // id its projection never shows (the Skill Forge observation case).
    tick();
    persistMirrorSnapshot(dir, partial, MIRROR_SCOPE, { coversOutboxThroughSeq: drained.lastSeq });
    expect(sidecar().entries).toEqual([]);
    expect(readerOverlay().complete).toBe(true);
  });

  it("re-checkpoints rows a stale publisher would hide after the prune (review F5)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_protected"));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    const drained = await drainOutbox(dir, hub);
    // The daemon publishes a projection that holds the row: the sidecar lets it go.
    tick();
    persistMirrorSnapshot(dir, hub.snapshot(), MIRROR_SCOPE, { coversOutboxThroughSeq: drained.lastSeq });
    expect(sidecar().entries).toEqual([]);

    // A SessionStart seed then publishes an older hydration under a newer syncedAt.
    tick();
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    expect(sidecar().entries.map((entry) => [entry.row.id, entry.seq])).toEqual([["r_protected", 0]]);
    const overlay = readerOverlay();
    expect(overlay.receipts.map((row) => row.id)).toEqual(["r_protected"]);
    expect(overlay.complete).toBe(true);
  });

  it("does not carry a record the server dead-lettered (review F8)", async () => {
    class RefusingHub extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        if (receipt.id === "r_refused") throw new PermanentOutboxError("refused by the server");
        return super.appendReceipt(receipt);
      }
    }
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    append(bashReceipt("r_accepted"), bashReceipt("r_refused"));
    tick();
    const drained = await drainOutbox(dir, new RefusingHub(createDemoDataset()));
    expect(drained.lastSeq).toBe(readSyncState(dir).lastPushedSeq);
    expect(sidecar().entries.map((entry) => entry.row.id)).toEqual(["r_accepted"]);
    expect(readerOverlay().receipts.map((row) => row.id)).toEqual(["r_accepted"]);
  });

  it("keeps draining when the sidecar cannot be written, and reads incomplete until coverage restarts (review F9)", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), MIRROR_SCOPE);
    // A directory squatting on the sidecar's path makes the atomic rename fail.
    mkdirSync(join(dir, "closeout-session-rows.json", "squatter"), { recursive: true });
    append(bashReceipt("r_first"));
    tick();
    const hub = new InMemoryHubStore(createDemoDataset());
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const drained = await drainOutbox(dir, hub);
      expect(drained.pushed).toBe(1);
      expect(readSyncState(dir).lastPushedSeq).toBe(drained.lastSeq);
      expect(stderr.mock.calls.some(([line]) => String(line).includes("session-row sidecar write failed"))).toBe(true);
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(join(dir, "closeout-session-rows.json"))).toBe(false);
    expect(readerOverlay().complete).toBe(false);

    // The next drain rewrites it, as a coverage restart: complete after the next publication.
    append(bashReceipt("r_second"));
    tick();
    await drainOutbox(dir, hub);
    expect(readerOverlay().complete).toBe(false);
    tick();
    persistMirrorSnapshot(dir, hub.snapshot(), MIRROR_SCOPE);
    expect(readerOverlay().complete).toBe(true);
  });
});

describe("SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT", () => {
  it("classifies both pieces runtime-only under the skills and harness capabilities", () => {
    expect(SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);
    for (const piece of ["observedCloseoutOverlay", "mirrorSessionRowsSidecar"] as const) {
      expect(SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
  });
});
