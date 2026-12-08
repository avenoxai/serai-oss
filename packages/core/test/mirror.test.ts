import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createDbRequestRecorder, DB_FIXTURE_URL, DB_SCOPE } from "./helpers/db-request-recorder.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { projectScopedDatasetView } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { buildScratchpadIntake } from "../src/scratchpad.js";
import {
  appendOutboxRecord,
  beginMirrorOutboxCapture,
  createEmptyDataset,
  consumeMirrorOutboxCapture,
  drainOutbox,
  compactOutboxThroughHighWater,
  drainAndPersistMirror,
  InMemoryHubStore,
  loadMirrorSnapshot,
  mirrorSnapshotContractHash,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SCHEMA_VERSION,
  MirrorSnapshotStore,
  appendFailureSearchOutboxRecord,
  readFailureSearchOutboxRecords,
  drainFailureSearchOutbox,
  readFailureSearchOutboxDeadLetters,
  summarizeFailureSearchOutboxDeadLetters,
  summarizeFailureSearchOutboxQuarantine,
  FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES,
  PermanentOutboxError,
  persistMirrorSnapshot,
  readOutboxDeadLetters,
  readOutboxDlqStats,
  readOutboxRecords,
  readOutboxRetryState,
  readSyncState,
  runWithMirrorOutboxCapture,
  writeSyncState,
  RetryableOutboxError,
  tryWithPathLockAsync,
  withOutboxMutationLock,
  withPathLock
} from "../src/store.js";

// Real wall-clock time is intentional here: there are no timestamp assertions, and
// the file-lock staleness check compares Date.now() against real lockfile mtimes —
// fake timers would desynchronize the two and make the lock tests meaningless.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

describe("projectScopedDatasetView", () => {
  it("keeps workspace-global and bound-project rows but drops every foreign-project / foreign-workspace row", () => {
    const dataset = createDemoDataset();
    expect(dataset.memories.length).toBeGreaterThan(0);
    expect(dataset.facts.length).toBeGreaterThan(0);
    const memorySeed = dataset.memories[0]!;
    const factSeed = dataset.facts[0]!;
    const projectSeed = dataset.projects[0]!;
    // Inject controlled rows so the assertions do not depend on demo composition.
    dataset.memories.push({ ...memorySeed, id: "mem_bound", scope: "project", projectId: "proj_serai" });
    dataset.memories.push({ ...memorySeed, id: "mem_foreign_project", scope: "project", projectId: "proj_other" });
    dataset.memories.push({ ...memorySeed, id: "mem_global", scope: "global", projectId: undefined });
    dataset.memories.push({ ...memorySeed, id: "mem_foreign_ws", workspaceId: "ws_other", scope: "project", projectId: "proj_serai" });
    dataset.facts.push({ ...factSeed, id: "fact_foreign_project", scope: "project", projectId: "proj_other" });
    dataset.projects.push({ ...projectSeed, id: "proj_other", slug: "other", name: "Other Project" });

    const projected = projectScopedDatasetView(dataset, "ws_demo", "proj_serai");

    const memoryIds = projected.memories.map((item) => item.id);
    expect(memoryIds).toContain("mem_bound");
    expect(memoryIds).toContain("mem_global");
    expect(memoryIds).not.toContain("mem_foreign_project");
    expect(memoryIds).not.toContain("mem_foreign_ws");
    expect(projected.facts.map((item) => item.id)).not.toContain("fact_foreign_project");
    expect(projected.projects.map((item) => item.id)).toEqual(["proj_serai"]);

    // Drift-proof invariant: the generic filter must leave NO foreign-scope row in
    // ANY collection — a newly added facet is covered automatically.
    for (const rows of Object.values(projected)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows as Array<Record<string, unknown>>) {
        if (!row || typeof row !== "object") continue;
        if (typeof row.workspaceId === "string") {
          expect(row.workspaceId).toBe("ws_demo");
        }
        if (typeof row.scope === "string" && row.scope !== "global" && typeof row.projectId === "string") {
          expect(row.projectId).toBe("proj_serai");
        }
      }
    }
  });

  it("persists workspace-wide tuning across project provenance while excluding foreign workspaces", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposed = await store.proposeWorkspaceTuningOverride({ ...SCOPE,
      values: { "approvals.gateRequestTtlMinutes": 60, "approvals.gateGrantTtlMinutes": 5 }, reason: "Mirror tuning fixture" });
    store.decideApproval({ ...SCOPE, approvalId: proposed.approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true });
    await store.activateWorkspaceTuningOverride({ ...SCOPE, revisionId: proposed.override.id, approvalId: proposed.approval.id });
    const dataset = store.snapshot();
    // projectId records where the workspace override was proposed, not its applicability.
    dataset.workspaceTuningOverrides[0]!.projectId = "proj_other";
    dataset.workspaceTuningOverrides.push({ ...dataset.workspaceTuningOverrides[0]!, id: "foreign_tuning", workspaceId: "ws_other" });
    for (const projectId of [SCOPE.projectId, undefined]) {
      expect(projectScopedDatasetView(dataset, SCOPE.workspaceId, projectId).workspaceTuningOverrides.map((row) => row.id))
        .toEqual([proposed.override.id]);
    }
    persistMirrorSnapshot(dir, dataset, SCOPE);
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    expect(mirror.snapshot().workspaceTuningOverrides.map((row) => row.id)).toEqual([proposed.override.id]);
    const approval = mirror.createWorkflowTask({ ...SCOPE, kind: "manual", title: "Mirrored tuning gate", requiresApproval: true }).approval!;
    expect(Date.parse(approval.expiresAt!) - Date.parse(approval.requestedAt)).toBe(60 * 60_000);
  });

  it("keeps only workspace-global rows when the binding is workspace-global (no project)", () => {
    const dataset = createDemoDataset();
    const memorySeed = dataset.memories[0]!;
    const projectSeed = dataset.projects[0]!;
    dataset.memories.push({ ...memorySeed, id: "mem_proj", scope: "project", projectId: "proj_serai" });
    dataset.memories.push({ ...memorySeed, id: "mem_glob", scope: "global", projectId: undefined });
    dataset.projects.push({ ...projectSeed, id: "proj_other", slug: "other", name: "Other Project" });

    const projected = projectScopedDatasetView(dataset, "ws_demo", undefined);

    expect(projected.memories.map((item) => item.id)).toContain("mem_glob");
    expect(projected.memories.map((item) => item.id)).not.toContain("mem_proj");
    expect(projected.projects.map((item) => item.id)).toEqual(expect.arrayContaining(["proj_serai", "proj_other"]));
  });
});

describe("MirrorSnapshotStore", () => {
  it("boots warm from a persisted snapshot and exposes no network read/write methods", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);

    expect(store.snapshot().workspaces.length).toBeGreaterThan(0);
    // The hot path is structurally network-free: no async read, no refresh, no flush,
    // so getRuntimeContext/hydrateRuntimeStore/flushRuntimeStore all degrade to sync no-ops.
    const surface = store as unknown as Record<string, unknown>;
    expect(surface.getContextAsync).toBeUndefined();
    expect(surface.refresh).toBeUndefined();
    expect(surface.flush).toBeUndefined();
    // The inherited sync read still works over the warm dataset.
    const bundle = store.getContext({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    expect(bundle.workspace?.id).toBe("ws_demo");
  });

  it("serves context reads without queuing retrieval artifacts in the outbox", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { clone: false });

    const bundle = store.getContext({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });

    expect(bundle.retrievalReceipt.id).toMatch(/^retrieval_/);
    expect(store.hasPendingOutbox()).toBe(false);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("queues actor-scoped intent changes made while building warm-mirror context", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { clone: false });

    store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      framePurpose: "boot",
      sessionIntent: "commit-window review"
    });

    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual(["setActorScopeIntentState"]);

    const target = new InMemoryHubStore(createDemoDataset());
    const drained = await drainOutbox(dir, target);
    expect(drained.pushed).toBe(1);
    expect(target.snapshot().actorScopeIntentStates).toContainEqual(
      expect.objectContaining({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        intent: expect.objectContaining({ text: "commit-window review" })
      })
    );
  });

  it("writes and validates complete snapshot headers for the expected scope", () => {
    const projectionVersion = MIRROR_PROJECTION_VERSION;
    const tuningVersion = "test-tuning-v1";
    const contractHash = mirrorSnapshotContractHash({ projectionVersion, tuningVersion });
    const header = persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      projectionVersion,
      tuningVersion,
      contractHash
    });

    expect(header).toMatchObject({ projectionVersion, tuningVersion, contractHash });

    const loaded = loadMirrorSnapshot(dir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      projectionVersion,
      tuningVersion,
      contractHash
    });
    expect(loaded?.contractHash).toBe(contractHash);

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      projectionVersion,
      tuningVersion,
      contractHash
    });
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain("ws_demo");
  });

  it("rejects a snapshot bound to a different project and reseeds cold", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });

    expect(loadMirrorSnapshot(dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_other" } })).toBeUndefined();

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_other" }
    });
    expect(store.snapshot().workspaces).toHaveLength(0);
  });

  it("rejects a snapshot whose complete contract header does not match its projection", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      projectionVersion: MIRROR_PROJECTION_VERSION,
      tuningVersion: "test-tuning-v1",
      contractHash: "not-the-contract"
    });

    expect(loadMirrorSnapshot(dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" } })).toBeUndefined();

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" }
    });
    expect(store.snapshot().workspaces).toHaveLength(0);
  });

  it("rejects a complete header whose projectionVersion is stale even when its contractHash is internally valid", () => {
    // Persist a COMPLETE, internally-consistent header for a STALE projection: the
    // contractHash is computed for staleProjection, so the line-259/280 contractHash
    // guard would PASS. The only thing wrong is projectionVersion. Read with DEFAULT
    // options (no projectionVersion) so the reader compares against MIRROR_PROJECTION_VERSION
    // via the `?? MIRROR_PROJECTION_VERSION` default — isolating the line-255/276 guard.
    const staleProjection = MIRROR_PROJECTION_VERSION + 1;
    const tuningVersion = "test-tuning-v1";
    const contractHash = mirrorSnapshotContractHash({ projectionVersion: staleProjection, tuningVersion });
    persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      projectionVersion: staleProjection,
      tuningVersion,
      contractHash
    });

    expect(
      loadMirrorSnapshot(dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" } })
    ).toBeUndefined();

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" }
    });
    expect(store.snapshot().workspaces).toHaveLength(0);
  });

  it("dual-reads one-release legacy headers while still enforcing the expected scope", () => {
    writeFileSync(
      join(dir, "snapshot.json"),
      JSON.stringify({ schemaVersion: MIRROR_SCHEMA_VERSION, syncedAt: "x", scope: { workspaceId: "ws_demo", projectId: "proj_serai" }, dataset: createDemoDataset() })
    );

    const loaded = loadMirrorSnapshot(dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" } });
    expect(loaded?.projectionVersion).toBe(0);
    expect(loaded?.contractHash).toBe(mirrorSnapshotContractHash({ projectionVersion: 0 }));
    expect(loadMirrorSnapshot(dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_other" } })).toBeUndefined();
  });

  it("strict-rejects a pre-header legacy snapshot when allowLegacyHeader is false but still dual-reads it by default", () => {
    // Same pre-header fixture as the dual-read test: schemaVersion + scope + syncedAt,
    // with NO projectionVersion/tuningVersion/contractHash. Pins both halves of the
    // sunset switch at mirror.ts:265 — strict-reject (false) vs default dual-read accept.
    const expectedScope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    writeFileSync(
      join(dir, "snapshot.json"),
      JSON.stringify({ schemaVersion: MIRROR_SCHEMA_VERSION, syncedAt: "x", scope: expectedScope, dataset: createDemoDataset() })
    );

    // false branch: the legacy header is rejected outright.
    expect(loadMirrorSnapshot(dir, { expectedScope, allowLegacyHeader: false })).toBeUndefined();

    // Default (allowLegacyHeader omitted) still accepts the same fixture via dual-read,
    // stamping the explicit legacy projection/contract header.
    const loadedDefault = loadMirrorSnapshot(dir, { expectedScope });
    expect(loadedDefault?.projectionVersion).toBe(0);
    expect(loadedDefault?.contractHash).toBe(mirrorSnapshotContractHash({ projectionVersion: 0 }));

    // Explicit allowLegacyHeader:true is equivalent to the default accept.
    const loadedExplicitTrue = loadMirrorSnapshot(dir, { expectedScope, allowLegacyHeader: true });
    expect(loadedExplicitTrue?.projectionVersion).toBe(0);
    expect(loadedExplicitTrue?.contractHash).toBe(mirrorSnapshotContractHash({ projectionVersion: 0 }));
  });

  it("discards a version-mismatched snapshot and reseeds cold", () => {
    writeFileSync(
      join(dir, "snapshot.json"),
      JSON.stringify({ schemaVersion: MIRROR_SCHEMA_VERSION + 999, syncedAt: "x", scope: { workspaceId: "ws_demo" }, dataset: createDemoDataset() })
    );

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);

    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(loadMirrorSnapshot(dir)).toBeUndefined();
  });

  it("write-throughs an audit write in memory AND appends it to the outbox", () => {
    const store = new MirrorSnapshotStore(createDemoDataset(), dir);
    const receipt = createReceipt({
      ...SCOPE,
      sessionId: "sess_mirror",
      toolName: "hub.mirror_guard",
      riskLevel: "write",
      status: "planned",
      input: { step: "one" }
    });

    const returned = store.appendReceipt(receipt);

    expect(returned.id).toBe(receipt.id);
    expect(store.snapshot().receipts.some((item) => item.id === receipt.id)).toBe(true);
    expect(store.hasPendingOutbox()).toBe(true);
    const records = readOutboxRecords(dir);
    expect(records).toHaveLength(1);
    expect(records[0]!.method).toBe("appendReceipt");
    expect(records[0]!.seq).toBe(1);
  });

  it("starts a fresh outbox record on a new line after a torn tail on the active segment", () => {
    // The writer no longer touches legacy outbox.jsonl — it appends to the active
    // segment under outbox.segments. Drive outboxNeedsLeadingNewline recovery THERE.
    const first = createReceipt({ ...SCOPE, sessionId: "sess_outbox_1", toolName: "hub.outbox.one", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [first]);

    // Resolve the active segment path the writer actually targets, via the sidecar.
    const sidecar = JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8")) as { activeSegment?: string };
    expect(sidecar.activeSegment).toMatch(/^\d{20}\.jsonl$/);
    const segmentPath = join(dir, "outbox.segments", sidecar.activeSegment!);

    // Append a COMPLETE, parseable JSON record WITHOUT a trailing newline — a torn
    // tail that parseOutboxLine will NOT discard (it only drops malformed JSON). Without
    // newline recovery the next write would glue onto this line and produce a malformed,
    // unparseable joined line that parseOutboxLine drops, silently losing BOTH records.
    // Use a high phantom seq so it does not collide with the writer's next seq (which
    // comes from the sidecar, untouched by this manual write) — the point under test is
    // newline recovery, not seq assignment.
    const tornTail = JSON.stringify({
      schemaVersion: 2,
      seq: 999,
      operationId: "op_torn_tail",
      key: "op_torn_tail",
      method: "appendReceipt",
      args: [],
      createdAt: new Date(0).toISOString()
    });
    appendFileSync(segmentPath, tornTail);

    const third = createReceipt({ ...SCOPE, sessionId: "sess_outbox_3", toolName: "hub.outbox.three", riskLevel: "write", status: "planned", input: {} });
    const queued = appendOutboxRecord(dir, "appendReceipt", [third]);

    // The segment must split into complete lines with NO glued line: every non-empty
    // line parses as JSON on its own (without newline recovery the torn tail and the
    // fresh record would fuse into one malformed, unparseable line).
    const rawLines = readFileSync(segmentPath, "utf8").split("\n").filter((line) => line.length > 0);
    expect(rawLines).toHaveLength(3);
    for (const line of rawLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    // And the recovered records read back intact, in ascending seq order: the torn-tail
    // row and the freshly-appended row both survive.
    const records = readOutboxRecords(dir);
    const seqs = records.map((record) => record.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(records.some((record) => record.key === "op_torn_tail")).toBe(true);
    expect(records.some((record) => record.key === queued.key)).toBe(true);
  });

  it("uses operation identity rather than content identity for repeated appends", () => {
    const receipt = createReceipt({ ...SCOPE, sessionId: "sess_outbox_identity", toolName: "hub.outbox.identity", riskLevel: "write", status: "planned", input: {} });

    const first = appendOutboxRecord(dir, "appendReceipt", [receipt]);
    const second = appendOutboxRecord(dir, "appendReceipt", [receipt]);

    expect(first.schemaVersion).toBe(2);
    expect(second.schemaVersion).toBe(2);
    expect(first.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.operationId).not.toBe(first.operationId);
    expect(second.key).not.toBe(first.key);
  });

  it("persists the next outbox seq in a sidecar so appends stay monotonic across process restarts", () => {
    const receipt = createReceipt({ ...SCOPE, sessionId: "sess_outbox_seq", toolName: "hub.outbox.seq", riskLevel: "write", status: "planned", input: {} });

    const first = appendOutboxRecord(dir, "appendReceipt", [receipt]);
    const sidecarAfterFirst = JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8")) as { nextSeq?: number; committedSeq?: number; activeSegment?: string };
    const second = appendOutboxRecord(dir, "appendReceipt", [receipt]);

    expect(first.seq).toBe(1);
    expect(sidecarAfterFirst.nextSeq).toBe(2);
    expect(sidecarAfterFirst.committedSeq).toBe(1);
    expect(sidecarAfterFirst.activeSegment).toMatch(/^\d{20}\.jsonl$/);
    expect(second.seq).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 3, committedSeq: 2 });
  });

  it("writes new outbox records to segments instead of the legacy monolith", () => {
    const receipt = createReceipt({ ...SCOPE, sessionId: "sess_outbox_segment", toolName: "hub.outbox.segment", riskLevel: "write", status: "planned", input: {} });

    appendOutboxRecord(dir, "appendReceipt", [receipt]);

    expect(existsSync(join(dir, "outbox.jsonl"))).toBe(false);
    expect(readdirSync(join(dir, "outbox.segments"))).toEqual(["00000000000000000001.jsonl"]);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([1]);
  });

  it("reopens a cached append descriptor after another process atomically replaces the active segment", () => {
    const receipt = createReceipt({ ...SCOPE, sessionId: "sess_outbox_replace", toolName: "hub.outbox.replace", riskLevel: "write", status: "planned", input: {} });
    const first = appendOutboxRecord(dir, "appendReceipt", [receipt]);
    const sidecar = JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8")) as { activeSegment?: string };
    const segmentPath = join(dir, "outbox.segments", sidecar.activeSegment!);
    const replacementPath = `${segmentPath}.external-replacement`;

    // Simulate a different maintenance process: this process still owns the
    // cached descriptor for the old inode, while the visible path is replaced.
    writeFileSync(replacementPath, readFileSync(segmentPath));
    renameSync(replacementPath, segmentPath);
    const second = appendOutboxRecord(dir, "appendReceipt", [receipt]);

    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([first.seq, second.seq]);
    expect(JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 3 });
  });

  it("rotates to a new segment once OUTBOX_SEGMENT_MAX_BYTES is exceeded, keeping seqs monotonic and gap-free", () => {
    const largeSanitizedMetadata = Object.fromEntries(
      Array.from({ length: 24 }, (_, index) => [`padding${index}`, "x".repeat(800)])
    );

    // OUTBOX_SEGMENT_MAX_BYTES is 256KB; a ~19KB sanitized metadata object per
    // record means rotation must trigger well before 30 appends. Rotation fires
    // on the NEXT append after a segment has already exceeded the limit.
    const total = 30;
    for (let i = 0; i < total; i += 1) {
      const receipt = createReceipt({
        ...SCOPE,
        sessionId: `sess_outbox_rotate_${i}`,
        toolName: "hub.outbox.rotate",
        riskLevel: "write",
        status: "planned",
        // createReceipt hashes (and discards) `input`, so the filler must live on a
        // persisted field serialized into the outbox payload. Use many bounded,
        // non-secret metadata fields so receipt redaction/truncation does not
        // collapse the rotation fixture below the segment threshold.
        metadata: largeSanitizedMetadata,
        input: {}
      });
      appendOutboxRecord(dir, "appendReceipt", [receipt]);
    }

    const segments = readdirSync(join(dir, "outbox.segments"));
    // Crossing the size boundary must produce more than one segment; if the size check
    // at mirror.ts is removed/broken every record lands in a single segment.
    expect(segments.length).toBeGreaterThan(1);
    // Segment filenames are zero-padded 20-digit seq names, sorted ascending.
    const sorted = [...segments].sort();
    expect(segments).toEqual(sorted);
    for (const name of segments) {
      expect(name).toMatch(/^\d{20}\.jsonl$/);
    }

    // Seqs are strictly monotonic and gap-free across the segment boundary.
    const seqs = readOutboxRecords(dir).map((record) => record.seq);
    expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it("bounds total outbox bytes by spilling oldest closed segments and rotates the DLQ", () => {
    const savedOutboxMax = process.env.SERAI_OUTBOX_MAX_BYTES;
    const savedDlqMax = process.env.SERAI_DLQ_MAX_BYTES;
    process.env.SERAI_OUTBOX_MAX_BYTES = "1200";
    process.env.SERAI_DLQ_MAX_BYTES = "1400";
    try {
      for (let seq = 1; seq <= 6; seq += 1) {
        appendOutboxRecord(dir, "appendReceipt", [{ seq, padding: "x".repeat(700) }]);
      }

      const live = readOutboxRecords(dir);
      expect(live.map((record) => record.seq)).toEqual([6]);
      expect(live[0]?.args).toEqual([{ seq: 6, padding: "x".repeat(700) }]);
      const liveBytes = readdirSync(join(dir, "outbox.segments"))
        .reduce((total, file) => total + statSync(join(dir, "outbox.segments", file)).size, 0);
      expect(liveBytes).toBeLessThanOrEqual(1200);

      const dlq = readOutboxDeadLetters(dir);
      expect(dlq.length).toBeGreaterThan(0);
      expect(dlq.every((letter) => letter.spilled === "outbox-cap")).toBe(true);
      // A cap spill is a full queue, NOT a failed push: it must land as the
      // recoverable "capacity" kind, never "permanent".
      expect(dlq.every((letter) => letter.errorKind === "capacity")).toBe(true);
      expect(dlq.some((letter) => letter.errorKind === "permanent")).toBe(false);
      expect(dlq.every((letter) => letter.seq < 6)).toBe(true);
      // DLQ accounting buckets by kind so "permanent failure" totals exclude cap spills.
      const stats = readOutboxDlqStats(dir);
      expect(stats.byErrorKind.capacity).toBe(dlq.length);
      expect(stats.byErrorKind.permanent ?? 0).toBe(0);
      expect(existsSync(join(dir, "outbox.dlq.jsonl"))).toBe(true);
      expect(existsSync(join(dir, "outbox.dlq.jsonl.1"))).toBe(true);
      expect(existsSync(join(dir, "outbox.dlq.jsonl.2"))).toBe(false);
    } finally {
      if (savedOutboxMax === undefined) delete process.env.SERAI_OUTBOX_MAX_BYTES;
      else process.env.SERAI_OUTBOX_MAX_BYTES = savedOutboxMax;
      if (savedDlqMax === undefined) delete process.env.SERAI_DLQ_MAX_BYTES;
      else process.env.SERAI_DLQ_MAX_BYTES = savedDlqMax;
    }
  });

  it("reconciles a capture from durable capacity-DLQ truth outside its process-local context", async () => {
    const savedOutboxMax = process.env.SERAI_OUTBOX_MAX_BYTES;
    process.env.SERAI_OUTBOX_MAX_BYTES = "1200";
    try {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir);
      const captureToken = beginMirrorOutboxCapture();
      await runWithMirrorOutboxCapture(captureToken, async () => {
        store.appendReceipt(createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "hub.capture_durable_truth",
          riskLevel: "write",
          status: "planned",
          input: {},
          metadata: { ordinal: 1, padding: "x".repeat(700) }
        }));
      });

      // This append runs outside the capture's AsyncLocalStorage context. Removing the durable
      // live/DLQ reconciliation from consumeMirrorOutboxCapture makes the snapshot falsely prefix.
      store.appendReceipt(createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub.capture_durable_truth",
        riskLevel: "write",
        status: "planned",
        input: {},
        metadata: { ordinal: 2, padding: "x".repeat(700) }
      }));

      expect(consumeMirrorOutboxCapture(captureToken)).toEqual({
        outboxSeqs: [],
        capacitySpilledSeqs: [1],
        nonPrefix: true,
        appendFailed: false
      });
      expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([2]);
      expect(readOutboxDeadLetters(dir)
        .filter((letter) => letter.errorKind === "capacity")
        .map((letter) => letter.seq)).toContain(1);
    } finally {
      if (savedOutboxMax === undefined) delete process.env.SERAI_OUTBOX_MAX_BYTES;
      else process.env.SERAI_OUTBOX_MAX_BYTES = savedOutboxMax;
    }
  });

  it("does not spill the replayable prefix when the rotating append body fails", () => {
    const savedOutboxMax = process.env.SERAI_OUTBOX_MAX_BYTES;
    process.env.SERAI_OUTBOX_MAX_BYTES = "1200";
    const segmentsDir = join(dir, "outbox.segments");
    try {
      const first = appendOutboxRecord(dir, "appendReceipt", [{ seq: 1, padding: "x".repeat(700) }]);
      const firstSegment = readdirSync(segmentsDir)[0]!;
      const failedSegment = "00000000000000000002.jsonl";
      mkdirSync(join(segmentsDir, failedSegment));

      expect(() => appendOutboxRecord(dir, "appendReceipt", [{ seq: 2, padding: "x".repeat(700) }])).toThrow();
      rmSync(join(segmentsDir, failedSegment), { recursive: true, force: true });

      expect(existsSync(join(segmentsDir, firstSegment))).toBe(true);
      expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([first.seq]);
      expect(readOutboxDeadLetters(dir).filter((letter) => letter.spilled === "outbox-cap")).toEqual([]);
      expect(JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8"))).toMatchObject({
        nextSeq: 3,
        committedSeq: 1
      });
    } finally {
      if (savedOutboxMax === undefined) delete process.env.SERAI_OUTBOX_MAX_BYTES;
      else process.env.SERAI_OUTBOX_MAX_BYTES = savedOutboxMax;
    }
  });

  describe("cap spill and the pushed high-water mark", () => {
    // Three ~300-byte records fill one segment under a 1200-byte cap; the fourth opens the next
    // segment, which puts the total over the cap and spills the first segment whole.
    const record = (ordinal: number): unknown[] => [{ ordinal, padding: "x".repeat(100) }];
    let savedOutboxMax: string | undefined;

    beforeEach(() => {
      savedOutboxMax = process.env.SERAI_OUTBOX_MAX_BYTES;
      process.env.SERAI_OUTBOX_MAX_BYTES = "1200";
    });

    afterEach(() => {
      if (savedOutboxMax === undefined) delete process.env.SERAI_OUTBOX_MAX_BYTES;
      else process.env.SERAI_OUTBOX_MAX_BYTES = savedOutboxMax;
    });

    const fillFirstSegment = (): void => {
      for (let ordinal = 1; ordinal <= 3; ordinal += 1) appendOutboxRecord(dir, "appendReceipt", record(ordinal));
      expect(readdirSync(join(dir, "outbox.segments"))).toHaveLength(1);
      expect(readOutboxRecords(dir).map((entry) => entry.seq)).toEqual([1, 2, 3]);
      expect(readOutboxDeadLetters(dir)).toEqual([]);
    };
    const capacityLetterSeqs = (): number[] => readOutboxDeadLetters(dir)
      .filter((letter) => letter.errorKind === "capacity")
      .map((letter) => letter.seq);

    it.each([
      { acked: 0, spilled: [1, 2, 3] },
      { acked: 1, spilled: [2, 3] },
      { acked: 2, spilled: [3] },
      { acked: 3, spilled: [] }
    ])("dead-letters only the records above the mark (acked through $acked)", ({ acked, spilled }) => {
      fillFirstSegment();
      // What a drain leaves between its acknowledgement and its compaction: the mark has moved,
      // the acknowledged records are still in the closed segment.
      if (acked > 0) writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: acked });

      appendOutboxRecord(dir, "appendReceipt", record(4));

      expect(capacityLetterSeqs()).toEqual(spilled);
      expect(readOutboxDeadLetters(dir).filter((letter) => letter.errorKind !== "capacity")).toEqual([]);
      // The segment is gone either way, and nothing above the mark was lost: it is live or a letter.
      expect(readOutboxRecords(dir).map((entry) => entry.seq)).toEqual([4]);
      expect(readdirSync(join(dir, "outbox.segments"))).toHaveLength(1);
    });

    it("does not treat an acknowledged record as spilled when its mark is ahead of the whole queue", () => {
      fillFirstSegment();
      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 3 });
      appendOutboxRecord(dir, "appendReceipt", record(4));
      // The next segment is closed and spilled in turn; its records are above the mark.
      for (let ordinal = 5; ordinal <= 7; ordinal += 1) appendOutboxRecord(dir, "appendReceipt", record(ordinal));

      expect(capacityLetterSeqs()).toEqual([4, 5, 6]);
      expect(readOutboxRecords(dir).map((entry) => entry.seq)).toEqual([7]);
    });

    it("spills every record when the sync state cannot be read, rather than guessing a mark", () => {
      fillFirstSegment();
      writeFileSync(join(dir, "sync.state.json"), "{ not json");

      appendOutboxRecord(dir, "appendReceipt", record(4));

      expect(capacityLetterSeqs()).toEqual([1, 2, 3]);
    });
  });

  it("captures one semantic command for session intent instead of command plus nested receipt", () => {
    const store = new MirrorSnapshotStore(createDemoDataset(), dir);

    store.setSessionIntentState({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "sess_intent_once",
      intent: null
    });

    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual(["setSessionIntentState"]);
  });
});

describe("appendFailureSearchOutboxRecord", () => {
  const FAILURE_SCOPE = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  it("derives the next seq from the sidecar, not a re-scan of the outbox body (O(1) hot path)", () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    // Seed a large outbox: a full-file-scan append re-reads every one of these bytes
    // and derives the seq from the body's tail — exactly the hot-path regression.
    const seedLines: string[] = [];
    for (let index = 1; index <= 500; index += 1) {
      seedLines.push(
        JSON.stringify({
          schemaVersion: 1,
          seq: index,
          operationId: `op_seed_${index}`,
          key: `op_seed_${index}`,
          workspaceId: FAILURE_SCOPE.workspaceId,
          projectId: FAILURE_SCOPE.projectId,
          actorId: FAILURE_SCOPE.actorId,
          surface: FAILURE_SCOPE.surface,
          toolName: "Bash",
          createdAt: new Date(0).toISOString()
        })
      );
    }
    writeFileSync(outboxPath, `${seedLines.join("\n")}\n`);

    // First append recovers the high-water seq exactly once (cold path) and writes the
    // sidecar so subsequent appends are scan-free.
    const first = appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Bash" });
    expect(first.seq).toBe(501);
    expect(existsSync(join(dir, "failure-search.outbox.seq.json"))).toBe(true);

    // Discriminator vs the old re-scan: truncate the body so its tail seq is now far
    // BELOW the sidecar. An O(1) append must read the sidecar (next = 502); a full-file
    // scan would derive next from the truncated body tail (would regress to ~2) and the
    // byte-cost would track body length instead of staying invariant.
    writeFileSync(
      outboxPath,
      `${JSON.stringify({
        schemaVersion: 1,
        seq: 1,
        operationId: "op_truncated_tail",
        key: "op_truncated_tail",
        workspaceId: FAILURE_SCOPE.workspaceId,
        projectId: FAILURE_SCOPE.projectId,
        actorId: FAILURE_SCOPE.actorId,
        surface: FAILURE_SCOPE.surface,
        toolName: "Bash",
        createdAt: new Date(0).toISOString()
      })}\n`
    );

    const second = appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Bash" });
    const third = appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Bash" });

    expect(second.seq).toBe(502);
    expect(third.seq).toBe(503);
    expect(JSON.parse(readFileSync(join(dir, "failure-search.outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 504 });
  });

  it("keeps seq monotonic across appends while the daemon never drains", () => {
    const seqs: number[] = [];
    for (let index = 0; index < 8; index += 1) {
      seqs.push(appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Bash" }).seq);
    }

    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(readFailureSearchOutboxRecords(dir).map((record) => record.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(JSON.parse(readFileSync(join(dir, "failure-search.outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 9 });
  });

  it("recovers the high-water seq from a legacy body when the sidecar is absent", () => {
    appendFileSync(
      join(dir, "failure-search.outbox.jsonl"),
      `${JSON.stringify({
        schemaVersion: 1,
        seq: 42,
        operationId: "op_legacy",
        key: "op_legacy",
        workspaceId: FAILURE_SCOPE.workspaceId,
        projectId: FAILURE_SCOPE.projectId,
        actorId: FAILURE_SCOPE.actorId,
        surface: FAILURE_SCOPE.surface,
        toolName: "Bash",
        createdAt: new Date(0).toISOString()
      })}\n`
    );

    const recovered = appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Bash" });

    expect(recovered.seq).toBe(43);
    expect(JSON.parse(readFileSync(join(dir, "failure-search.outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 44 });
  });

  it("reserves a seq before publishing so a failed write cannot make compaction drop a concurrent append", async () => {
    const canonicalDir = realpathSync(dir);
    appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Existing" });

    // Block publication of the sequence sidecar itself. Before the fix the record body was
    // published first and this failure left nextSeq stale; after it, no body is visible until
    // the sequence reservation succeeds. Faulting the DESTINATION rather than a staging name
    // keeps the injection independent of how the writer stages its bytes: the live sidecar is
    // parked and a directory takes its place, so the publishing rename cannot land. Parking
    // (rather than deleting) restores the exact reservation state the old staging-name fault left.
    const seqPath = join(canonicalDir, "failure-search.outbox.seq.json");
    const parkedSeqPath = `${seqPath}.parked`;
    renameSync(seqPath, parkedSeqPath);
    mkdirSync(seqPath);
    expect(() => appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Interrupted" })).toThrow();

    const beforeDrain = readFailureSearchOutboxRecords(canonicalDir);
    expect(beforeDrain.map((record) => record.toolName)).toEqual(["Existing"]);
    // The failed publication cleaned up its staging file.
    expect(readdirSync(canonicalDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    rmSync(seqPath, { recursive: true });
    renameSync(parkedSeqPath, seqPath);

    let concurrentSeq: number | undefined;
    await drainFailureSearchOutbox(canonicalDir, async () => {
      if (concurrentSeq === undefined) {
        concurrentSeq = appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Concurrent" }).seq;
      }
    });

    const remaining = readFailureSearchOutboxRecords(canonicalDir);
    expect(concurrentSeq).toBeGreaterThan(Math.max(...beforeDrain.map((record) => record.seq)));
    expect(remaining.map((record) => record.seq)).toEqual([concurrentSeq]);
    expect(remaining.map((record) => record.toolName)).toEqual(["Concurrent"]);
  });

  it("never reuses a seq whose body append failed, and the gap does not hold the reader back", async () => {
    const canonicalDir = realpathSync(dir);
    const outboxPath = join(canonicalDir, "failure-search.outbox.jsonl");
    const first = appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "First" });

    // The reservation succeeds, then the body append fails: the outbox file is (briefly) a
    // directory, so the record never becomes visible.
    const parked = `${outboxPath}.parked`;
    renameSync(outboxPath, parked);
    mkdirSync(outboxPath);
    expect(() => appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Lost" })).toThrow();
    rmSync(outboxPath, { recursive: true });
    renameSync(parked, outboxPath);

    const afterGap = appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "AfterGap" });
    const last = appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Last" });

    // The burnt seq is skipped, never handed out again, and nothing claims the lost record exists.
    expect([first.seq, afterGap.seq, last.seq]).toEqual([1, 3, 4]);
    expect(readFailureSearchOutboxRecords(canonicalDir).map((record) => [record.seq, record.toolName]))
      .toEqual([[1, "First"], [3, "AfterGap"], [4, "Last"]]);

    // The reader walks straight over the gap, in order, and drains the outbox to empty.
    const searched: number[] = [];
    const result = await drainFailureSearchOutbox(canonicalDir, async (record) => { searched.push(record.seq); });
    expect(searched).toEqual([1, 3, 4]);
    expect(result).toMatchObject({ searched: 3, deferred: false, errors: [] });
    expect(readFailureSearchOutboxRecords(canonicalDir)).toEqual([]);
    expect(appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Next" }).seq).toBe(5);
  });

  it("keeps a deferred record behind a gap retryable instead of dropping or renumbering it", async () => {
    const canonicalDir = realpathSync(dir);
    const seqPath = join(canonicalDir, "failure-search.outbox.seq.json");
    appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Head" });
    // A reservation that fails publishes nothing and burns nothing. Fault the sidecar's own path
    // so the injection does not depend on the writer's staging-name shape.
    const parkedSeqPath = `${seqPath}.parked`;
    renameSync(seqPath, parkedSeqPath);
    mkdirSync(seqPath);
    expect(() => appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Unreserved" })).toThrow();
    rmSync(seqPath, { recursive: true });
    renameSync(parkedSeqPath, seqPath);
    expect(readFailureSearchOutboxRecords(canonicalDir).map((record) => record.toolName)).toEqual(["Head"]);
    const tail = appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Tail" });
    expect(tail.seq).toBe(2);

    const first = await drainFailureSearchOutbox(canonicalDir, async (record) => {
      if (record.toolName === "Tail") throw new Error("mem0 temporarily unavailable");
    });
    expect(first).toMatchObject({ searched: 1, deferred: true });
    expect(readFailureSearchOutboxRecords(canonicalDir)).toMatchObject([{ seq: 2, toolName: "Tail", attempts: 1 }]);

    const second = await drainFailureSearchOutbox(canonicalDir, async () => undefined);
    expect(second).toMatchObject({ searched: 1, deferred: false });
    expect(readFailureSearchOutboxRecords(canonicalDir)).toEqual([]);
  });
});

describe("drainFailureSearchOutbox", () => {
  const FAILURE_SCOPE = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  it("quarantines an unparseable pending line while compacting acknowledged records", async () => {
    const canonicalDir = realpathSync(dir);
    const outboxPath = join(canonicalDir, "failure-search.outbox.jsonl");
    appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Acknowledged" });
    appendFileSync(outboxPath, "malformed-pending-line\n");
    appendFailureSearchOutboxRecord(canonicalDir, { ...FAILURE_SCOPE, toolName: "Deferred" });
    const malformedBefore = readFileSync(outboxPath, "utf8").split("\n").filter((line) => line === "malformed-pending-line").length;

    const result = await drainFailureSearchOutbox(canonicalDir, async (record) => {
      if (record.toolName === "Deferred") throw new Error("retry later");
    });

    const malformedAfter = readFileSync(outboxPath, "utf8").split("\n").filter((line) => line === "malformed-pending-line").length;
    expect(malformedBefore).toBe(1);
    expect(malformedAfter).toBe(0);
    expect(summarizeFailureSearchOutboxQuarantine(canonicalDir)).toEqual({ count: 1, unreadable: false });
    expect(result).toMatchObject({ searched: 1, deferred: true });
    expect(readFailureSearchOutboxRecords(canonicalDir)).toMatchObject([{ seq: 2, toolName: "Deferred", attempts: 1 }]);
  });

  it("moves unclassifiable lines to a bounded quarantine and drains every valid record around them", async () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    // Two unclassifiable shapes: not JSON at all, and JSON that is not an outbox record.
    const garbage = "garbage-not-json";
    const wrongShape = JSON.stringify({ seq: "7", note: "not an outbox record" });
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Before" });
    appendFileSync(outboxPath, `${garbage}\n`);
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Between" });
    appendFileSync(outboxPath, `${wrongShape}\n`);
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "After" });

    const delivered: unknown[] = [];
    const search = async (record: unknown) => {
      delivered.push(record);
    };

    const first = await drainFailureSearchOutbox(dir, search);

    // The lines behind a retained line are not blocked by it.
    expect(first).toMatchObject({ searched: 3, deferred: false, errors: [] });
    expect(delivered.map((record) => (record as { toolName: string }).toolName)).toEqual(["Before", "Between", "After"]);
    expect(readFileSync(outboxPath, "utf8")).toBe("");
    expect(summarizeFailureSearchOutboxQuarantine(dir)).toEqual({ count: 2, unreadable: false });
    expect(readFailureSearchOutboxRecords(dir)).toEqual([]);

    // Later ticks neither redeliver anything nor duplicate quarantined lines.
    for (let tick = 0; tick < 3; tick += 1) {
      expect(await drainFailureSearchOutbox(dir, search)).toEqual({ searched: 0, merged: 0, deferred: false, errors: [] });
    }
    expect(delivered).toHaveLength(3);
    expect(summarizeFailureSearchOutboxQuarantine(dir)).toEqual({ count: 2, unreadable: false });
    expect(readFailureSearchOutboxDeadLetters(dir)).toEqual([]);

    // A later valid record still drains.
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Later" });
    expect(await drainFailureSearchOutbox(dir, search)).toMatchObject({ searched: 1, deferred: false });
    expect(delivered).toHaveLength(4);
    expect(readFileSync(outboxPath, "utf8")).toBe("");
  });

  it("caps quarantine bytes and reports unreadable quarantine without throwing", async () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    for (let index = 0; index < 80; index += 1) appendFileSync(outboxPath, `${"x".repeat(1024)}-${index}\n`);
    await drainFailureSearchOutbox(dir, async () => undefined);
    expect(Buffer.byteLength(readFileSync(join(dir, "failure-search.quarantine.jsonl")))).toBeLessThanOrEqual(FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES);
    rmSync(join(dir, "failure-search.quarantine.jsonl"));
    mkdirSync(join(dir, "failure-search.quarantine.jsonl"));
    expect(summarizeFailureSearchOutboxQuarantine(dir)).toEqual({ count: 0, unreadable: true });
    appendFileSync(outboxPath, "must-not-be-lost\n");
    await drainFailureSearchOutbox(dir, async () => undefined);
    expect(readFileSync(outboxPath, "utf8")).toBe("must-not-be-lost\n");
  });

  it("does not rewrite the queue on a quiet tick with nothing acknowledged, retried or quarantined", async () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    writeFileSync(outboxPath, "");
    const past = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(outboxPath, past, past);
    expect(await drainFailureSearchOutbox(dir, async () => undefined)).toEqual({ searched: 0, merged: 0, deferred: false, errors: [] });
    expect(statSync(outboxPath).mtimeMs).toBe(past.getTime());
    expect(existsSync(join(dir, "failure-search.quarantine.jsonl"))).toBe(false);
  });

  it("summarizes dead letters by fixed error kind and counts malformed or unreadable data", () => {
    const path = join(dir, "failure-search.dlq.jsonl");
    writeFileSync(path, `${JSON.stringify({ seq: 1, errorKind: "permanent", error: "secret backend text" })}\nnot-json\n${JSON.stringify({ seq: 2, errorKind: "unknown" })}\n`);
    expect(summarizeFailureSearchOutboxDeadLetters(dir)).toEqual({
      count: 1,
      byErrorKind: { permanent: 1 },
      malformed: 2,
      unreadable: false
    });
    rmSync(path);
    mkdirSync(path);
    expect(summarizeFailureSearchOutboxDeadLetters(dir)).toEqual({ count: 0, byErrorKind: {}, malformed: 0, unreadable: true });
  });

  it("keeps a torn tail intact while the record appended after it drains", async () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Complete" });
    // A writer died mid-line: no closing brace and no trailing newline.
    const torn = '{"schemaVersion":1,"seq":2,"workspaceId":"ws_demo","toolNa';
    appendFileSync(outboxPath, torn);
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "AfterTear" });

    const delivered: string[] = [];
    const drained = await drainFailureSearchOutbox(dir, async (record) => {
      delivered.push(record.toolName);
    });

    expect(drained).toMatchObject({ searched: 2, deferred: false, errors: [] });
    expect(delivered).toEqual(["Complete", "AfterTear"]);
    expect(readFileSync(outboxPath, "utf8")).toBe("");
    expect(summarizeFailureSearchOutboxQuarantine(dir)).toEqual({ count: 1, unreadable: false });
  });

  it("dead-letters a poison record and drains past it without dropping the unparseable line between them", async () => {
    const outboxPath = join(dir, "failure-search.outbox.jsonl");
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Forbidden" });
    appendFileSync(outboxPath, "garbage-not-json\n");
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Healthy" });

    const drained = await drainFailureSearchOutbox(dir, async (record) => {
      if (record.toolName === "Forbidden") throw new Error("mem0 search returned HTTP 403");
      return { merged: 1 };
    });

    expect(drained).toMatchObject({ searched: 1, merged: 1, deferred: false });
    expect(readFailureSearchOutboxDeadLetters(dir)).toMatchObject([{ toolName: "Forbidden", errorKind: "permanent" }]);
    expect(readFileSync(outboxPath, "utf8")).toBe("");
    expect(summarizeFailureSearchOutboxQuarantine(dir)).toEqual({ count: 1, unreadable: false });
  });

  it("dead-letters a record whose search always throws once the attempt bound is hit, then drains the records behind it", async () => {
    // Head record (seq 1) is a poison pill; the record behind it (seq 2) is healthy.
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "PoisonPill" });
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Healthy" });

    let healthySearched = 0;
    const search = async (record: { toolName: string }) => {
      if (record.toolName === "PoisonPill") throw new Error("transient blip during search");
      healthySearched += 1;
      return { merged: 1 };
    };

    // Fails-before: with no attempt cap the head stalls forever and the healthy
    // record behind it never drains. Drive MAX_FAILURE_SEARCH_OUTBOX_ATTEMPTS (5) ticks.
    for (let tick = 0; tick < 4; tick += 1) {
      const drained = await drainFailureSearchOutbox(dir, search);
      // Still stuck at the head: nothing past it acked, nothing dead-lettered yet.
      expect(drained.deferred).toBe(true);
      expect(healthySearched).toBe(0);
      expect(readFailureSearchOutboxDeadLetters(dir)).toHaveLength(0);
      expect(readFailureSearchOutboxRecords(dir).map((record) => record.toolName)).toEqual(["PoisonPill", "Healthy"]);
    }

    // The 5th attempt exhausts the bound: the poison pill is dead-lettered and the
    // drain advances past it, so the healthy record finally drains in the same tick.
    const final = await drainFailureSearchOutbox(dir, search);
    expect(healthySearched).toBe(1);
    expect(final.searched).toBe(1);
    expect(final.merged).toBe(1);

    const dlq = readFailureSearchOutboxDeadLetters(dir);
    expect(dlq).toHaveLength(1);
    expect(dlq[0]).toMatchObject({ toolName: "PoisonPill", errorKind: "attempts-exhausted", attempts: 5 });

    // Both records are gone from the live outbox: ackedThrough advanced past the head.
    expect(readFailureSearchOutboxRecords(dir)).toEqual([]);
  });

  it("dead-letters immediately on a known-permanent HTTP 401/403/404 without burning the full attempt budget", async () => {
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Forbidden" });
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Healthy" });

    let healthySearched = 0;
    const search = async (record: { toolName: string }) => {
      if (record.toolName === "Forbidden") throw new Error("mem0 search returned HTTP 403");
      healthySearched += 1;
      return { merged: 2 };
    };

    const drained = await drainFailureSearchOutbox(dir, search);

    expect(healthySearched).toBe(1);
    expect(drained.searched).toBe(1);
    expect(drained.merged).toBe(2);
    const dlq = readFailureSearchOutboxDeadLetters(dir);
    expect(dlq).toHaveLength(1);
    expect(dlq[0]).toMatchObject({ toolName: "Forbidden", errorKind: "permanent", attempts: 1 });
    expect(readFailureSearchOutboxRecords(dir)).toEqual([]);
  });

  it("defers a transient failure without dead-lettering while attempts remain", async () => {
    appendFailureSearchOutboxRecord(dir, { ...FAILURE_SCOPE, toolName: "Flaky" });

    const search = async () => {
      throw new Error("network econnreset");
    };

    const drained = await drainFailureSearchOutbox(dir, search);

    expect(drained.deferred).toBe(true);
    expect(readFailureSearchOutboxDeadLetters(dir)).toHaveLength(0);
    // The record is still queued with its attempt counter bumped for the next tick.
    const remaining = readFailureSearchOutboxRecords(dir);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ toolName: "Flaky", attempts: 1 });
  });
});

describe("drainOutbox", () => {
  it("replays hook audit writes into a target store and is idempotent across repeated drains", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId: "sess_drain",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolOutput: { ok: true }
    });
    persistHookEvaluationOnHostStore({ store: mirror, evaluation, ...SCOPE, sessionId: "sess_drain", toolName: "Bash" });

    const methods = readOutboxRecords(dir).map((record) => record.method);
    expect(methods).toContain("appendReceipt");
    expect(methods).toContain("appendHookEvent");

    const target = new InMemoryHubStore(createDemoDataset());
    const first = await drainOutbox(dir, target);

    expect(first.deferred).toBe(false);
    expect(first.pushed).toBeGreaterThanOrEqual(2);
    expect(target.snapshot().receipts.some((item) => item.id === evaluation.receipt?.id)).toBe(true);
    expect(target.snapshot().hookEvents.some((item) => item.id === evaluation.event.id)).toBe(true);

    // Second drain advances past the same high-water mark: nothing re-pushed, no dupes.
    const second = await drainOutbox(dir, target);
    expect(second.pushed).toBe(0);
    expect(target.snapshot().receipts.filter((item) => item.id === evaluation.receipt?.id)).toHaveLength(1);
    expect(readSyncState(dir).lastPushedSeq).toBe(first.lastSeq);
  });

  it("replays scratchpad note creates and resolves through the mirror outbox idempotently", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const created = mirror.createScratchpadNote({
      dataset: mirror.snapshot(),
      ...SCOPE,
      sessionId: "sess_scratchpad_outbox",
      kind: "bug",
      area: "mirror-outbox",
      body: "Scratchpad note must replay with its receipt."
    });

    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual([
      "appendScratchpadNote",
      "appendReceipt"
    ]);

    const target = new InMemoryHubStore(createDemoDataset());
    const first = await drainOutbox(dir, target);

    expect(first.pushed).toBe(2);
    expect(target.snapshot().scratchpadNotes.filter((note) => note.id === created.record.id)).toHaveLength(1);
    expect(target.snapshot().receipts.filter((receipt) => receipt.id === created.receipt.id)).toHaveLength(1);

    const replay = await drainOutbox(dir, target);
    expect(replay.pushed).toBe(0);
    expect(target.snapshot().scratchpadNotes.filter((note) => note.id === created.record.id)).toHaveLength(1);
    expect(target.snapshot().receipts.filter((receipt) => receipt.id === created.receipt.id)).toHaveLength(1);

    const resolved = mirror.resolveScratchpadNote({
      dataset: mirror.snapshot(),
      ...SCOPE,
      actorId: "agent_claude",
      noteId: created.record.id,
      status: "resolved",
      reason: "mirrored"
    });
    const resolvedDrain = await drainOutbox(dir, target);

    expect(resolvedDrain.pushed).toBe(2);
    expect(target.snapshot().scratchpadNotes.find((note) => note.id === created.record.id)).toMatchObject({
      id: created.record.id,
      status: "resolved"
    });
    expect(target.snapshot().receipts.filter((receipt) => receipt.id === resolved.receipt.id)).toHaveLength(1);
  });

  it("replays atomic scratchpad intake with its occurrence through the mirror outbox exactly once", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const built = buildScratchpadIntake({
      dataset: mirror.snapshot(),
      ...SCOPE,
      sessionId: "sess_atomic_scratchpad_outbox",
      kind: "bug",
      area: "mirror-outbox",
      body: "Atomic scratchpad intake must replay its occurrence."
    });
    const created = await mirror.intakeScratchpadNote(built.request);

    expect(readOutboxRecords(dir).map((record) => record.method)).toEqual([
      "intakeScratchpadNote"
    ]);

    const target = new InMemoryHubStore(createDemoDataset());
    const first = await drainOutbox(dir, target);

    expect(first).toMatchObject({ pushed: 1, deferred: false, errors: [] });
    expect(target.snapshot().scratchpadNotes.filter((note) => note.id === created.note.id)).toHaveLength(1);
    expect(target.snapshot().scratchpadNoteOccurrences.filter(
      (occurrence) => occurrence.id === built.request.occurrence.id
    )).toEqual([
      expect.objectContaining({ noteId: created.note.id })
    ]);

    const replay = await drainOutbox(dir, target);
    expect(replay.pushed).toBe(0);
    expect(target.snapshot().scratchpadNotes.filter((note) => note.id === created.note.id)).toHaveLength(1);
    expect(target.snapshot().scratchpadNoteOccurrences.filter(
      (occurrence) => occurrence.id === built.request.occurrence.id
    )).toHaveLength(1);
  });

  it("defers the batch (does not advance) when the push flush fails, so it retries next tick", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    mirror.appendReceipt(createReceipt({ ...SCOPE, sessionId: "sess_defer", toolName: "hub.defer", riskLevel: "write", status: "planned", input: {} }));
    const target = new InMemoryHubStore(createDemoDataset());

    const failingFlush = async () => {
      throw new Error("supabase 503");
    };
    const result = await drainOutbox(dir, target, failingFlush);

    expect(result.deferred).toBe(true);
    expect(result.pushed).toBe(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    // The record is still queued for a later tick.
    expect(readOutboxRecords(dir)).toHaveLength(1);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "flush-deferred",
      ackedSeq: 0,
      firstBlocked: { method: "flush", classification: "flush", attempts: 1 }
    });
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { method: "flush", classification: "flush", attempts: 1 }
    ]);
  });

  it("DLQs permanent records, stops at retryable records, and only checkpoints the ACKed prefix", async () => {
    const ok = createReceipt({ ...SCOPE, sessionId: "sess_wal_ok", toolName: "hub.ok", riskLevel: "write", status: "planned", input: {} });
    const permanent = createReceipt({ ...SCOPE, sessionId: "sess_wal_perm", toolName: "hub.permanent", riskLevel: "write", status: "planned", input: {} });
    const retry = createReceipt({ ...SCOPE, sessionId: "sess_wal_retry", toolName: "hub.retry", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [ok]);
    appendOutboxRecord(dir, "appendReceipt", [permanent]);
    appendOutboxRecord(dir, "appendReceipt", [retry]);
    class ClassifyingStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        if (receipt.toolName === "hub.permanent") throw new PermanentOutboxError("malformed permanent row");
        if (receipt.toolName === "hub.retry") throw new RetryableOutboxError("temporary retry");
        return super.appendReceipt(receipt);
      }
    }
    const target = new ClassifyingStore(createDemoDataset());

    const result = await drainOutbox(dir, target);

    expect(result.deferred).toBe(true);
    expect(result.pushed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.lastSeq).toBe(2);
    expect(readSyncState(dir).lastPushedSeq).toBe(2);
    expect(readOutboxDeadLetters(dir)).toMatchObject([
      { seq: 2, method: "appendReceipt", errorKind: "permanent" }
    ]);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([3]);
    expect(target.snapshot().receipts.some((item) => item.toolName === "hub.ok")).toBe(true);
    expect(target.snapshot().receipts.some((item) => item.toolName === "hub.permanent")).toBe(false);
    expect(target.snapshot().receipts.some((item) => item.toolName === "hub.retry")).toBe(false);
  });

  it("defers the DLQ append across a flush failure so a permanent record is dead-lettered exactly once", async () => {
    // Regression: drainOutbox used to append the dead-letter in-loop but only checkpoint
    // after flush. A flush failure skipped the checkpoint, so the same permanent seq
    // re-DLQ'd every tick (append-only DLQ, no dedup). The DLQ write must be atomic with
    // the high-water-mark advance: dropped on a failed flush, written once on success.
    const ok1 = createReceipt({ ...SCOPE, sessionId: "sess_flush_ok1", toolName: "hub.ok1", riskLevel: "write", status: "planned", input: {} });
    const permanent = createReceipt({ ...SCOPE, sessionId: "sess_flush_perm", toolName: "hub.permanent", riskLevel: "write", status: "planned", input: {} });
    const ok2 = createReceipt({ ...SCOPE, sessionId: "sess_flush_ok2", toolName: "hub.ok2", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [ok1]);
    appendOutboxRecord(dir, "appendReceipt", [permanent]);
    appendOutboxRecord(dir, "appendReceipt", [ok2]);

    class PermanentClassifyingStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        if (receipt.toolName === "hub.permanent") throw new PermanentOutboxError("malformed permanent row");
        return super.appendReceipt(receipt);
      }
    }
    const target = new PermanentClassifyingStore(createDemoDataset());

    let flushCalls = 0;
    const flushFailsOnce = async () => {
      flushCalls += 1;
      if (flushCalls === 1) throw new Error("supabase 503");
    };

    // Tick 1: replay succeeds for the two ok records and dead-letters the permanent one,
    // but the flush throws — the deferred DLQ write is dropped and nothing checkpoints.
    const first = await drainOutbox(dir, target, flushFailsOnce);
    expect(first.deferred).toBe(true);
    expect(first.pushed).toBe(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readOutboxDeadLetters(dir)).toHaveLength(0);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "flush-deferred",
      ackedSeq: 0,
      firstBlocked: { method: "flush", classification: "flush", attempts: 1 }
    });

    // Tick 2: clean flush — the permanent record dead-letters exactly once (no duplicate).
    const second = await drainOutbox(dir, target, flushFailsOnce);
    expect(second.deferred).toBe(false);
    expect(readSyncState(dir).lastPushedSeq).toBe(3);
    expect(readOutboxDeadLetters(dir)).toMatchObject([
      { seq: 2, method: "appendReceipt", errorKind: "permanent" }
    ]);
    expect(readOutboxDeadLetters(dir)).toHaveLength(1);
  });

  it("leaves a retryable first record queued without advancing the checkpoint or DLQing it", async () => {
    const retry = createReceipt({ ...SCOPE, sessionId: "sess_retry_first", toolName: "hub.retry", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [retry]);
    class RetryStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        if (receipt.toolName === "hub.retry") throw new RetryableOutboxError("network 503");
        return super.appendReceipt(receipt);
      }
    }

    const result = await drainOutbox(dir, new RetryStore(createDemoDataset()));

    expect(result.deferred).toBe(true);
    expect(result.lastSeq).toBe(0);
    expect(readSyncState(dir)).toMatchObject({
      lastPushedSeq: 0,
      outboxDrain: {
        classification: "replay-deferred",
        ackedSeq: 0,
        firstBlocked: { seq: 1, method: "appendReceipt", classification: "replay-retryable", attempts: 1 }
      }
    });
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { seq: 1, method: "appendReceipt", classification: "replay-retryable", attempts: 1 }
    ]);
    expect(readOutboxDeadLetters(dir)).toHaveLength(0);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([1]);

    const secondResult = await drainOutbox(dir, new RetryStore(createDemoDataset()));
    expect(secondResult.deferred).toBe(true);
    expect(readOutboxRetryState(dir).entries).toMatchObject([
      { seq: 1, method: "appendReceipt", classification: "replay-retryable", attempts: 2 }
    ]);
    expect(readSyncState(dir).outboxDrain?.firstBlocked).toMatchObject({ seq: 1, attempts: 2 });
  });

  it("moves unknown outbox methods to the DLQ before advancing", async () => {
    writeFileSync(
      join(dir, "outbox.jsonl"),
      `${JSON.stringify({
        schemaVersion: 2,
        seq: 1,
        operationId: "op_unknown",
        key: "op_unknown",
        method: "missing.method",
        args: [],
        createdAt: new Date().toISOString()
      })}\n`
    );

    const result = await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));

    expect(result.deferred).toBe(false);
    expect(result.skipped).toBe(1);
    expect(result.lastSeq).toBe(1);
    expect(readOutboxDeadLetters(dir)).toMatchObject([
      { seq: 1, method: "missing.method", errorKind: "unknown-method" }
    ]);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("DLQs a recordRunEvent replay against a genuinely-absent run instead of wedging on substring inference", async () => {
    // A 'not found' message must NOT be treated as retryable: app-level retryability
    // comes from RetryableOutboxError, not substring inference. Structural absence is
    // permanent, so the record must dead-letter and the high-water mark must advance
    // rather than deferring the suffix forever.
    appendOutboxRecord(dir, "recordRunEvent", [
      { runId: "run_absent", kind: "note", payload: {}, actorId: SCOPE.actorId, surface: SCOPE.surface }
    ]);
    class AbsentRunStore extends InMemoryHubStore {
      override recordRunEvent(input: Parameters<InMemoryHubStore["recordRunEvent"]>[0]): ReturnType<InMemoryHubStore["recordRunEvent"]> {
        throw new Error(`Run ${input.runId} not found in scope.`);
      }
    }

    const result = await drainOutbox(dir, new AbsentRunStore(createDemoDataset()));

    expect(result.deferred).toBe(false);
    expect(result.lastSeq).toBe(1);
    expect(readSyncState(dir).lastPushedSeq).toBe(1);
    expect(readOutboxDeadLetters(dir)).toMatchObject([
      { seq: 1, method: "recordRunEvent", errorKind: "permanent" }
    ]);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("deletes fully ACKed outbox segments instead of rewriting a monolith", async () => {
    const receipt = createReceipt({ ...SCOPE, sessionId: "sess_segment_ack", toolName: "hub.segment.ack", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [receipt]);
    const segmentsDir = join(dir, "outbox.segments");
    expect(readdirSync(segmentsDir)).toHaveLength(1);

    const result = await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));

    expect(result.deferred).toBe(false);
    expect(readOutboxRecords(dir)).toHaveLength(0);
    expect(readdirSync(segmentsDir)).toHaveLength(0);
  });

  it("compacts acknowledged records without advancing the cloud-truth high-water mark", () => {
    const acknowledged = createReceipt({ ...SCOPE, sessionId: "sess_compact_ack", toolName: "hub.compact.ack", riskLevel: "write", status: "planned", input: {} });
    const pending = createReceipt({ ...SCOPE, sessionId: "sess_compact_pending", toolName: "hub.compact.pending", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [acknowledged]);
    appendOutboxRecord(dir, "appendReceipt", [pending]);
    writeSyncState(dir, { schemaVersion: MIRROR_SCHEMA_VERSION, lastPushedSeq: 1, pushedKeys: [] });

    const result = compactOutboxThroughHighWater(dir);

    expect(result).toEqual({ compactedThroughSeq: 1 });
    expect(readSyncState(dir).lastPushedSeq).toBe(1);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([2]);
  });

  it("preserves malformed physical lines while compacting acknowledged records", () => {
    const acknowledged = createReceipt({ ...SCOPE, sessionId: "sess_compact_corrupt", toolName: "hub.compact.corrupt", riskLevel: "write", status: "planned", input: {} });
    appendOutboxRecord(dir, "appendReceipt", [acknowledged]);
    const sidecar = JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8")) as { activeSegment: string };
    const segmentPath = join(dir, "outbox.segments", sidecar.activeSegment);
    appendFileSync(segmentPath, "not-json\n");
    writeSyncState(dir, { schemaVersion: MIRROR_SCHEMA_VERSION, lastPushedSeq: 1, pushedKeys: [] });

    compactOutboxThroughHighWater(dir);

    expect(readFileSync(segmentPath, "utf8")).toBe("not-json\n");
    expect(readSyncState(dir).lastPushedSeq).toBe(1);
  });

});

describe("observation outbox embedding drain parity", () => {
  it("drain payloads for stripped PostToolUse observations equal the unstripped drain payloads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    const peerDir = mkdtempSync(join(tmpdir(), "serai-mirror-drain-parity-"));
    try {
      const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
      const base = createDemoDataset().skillForgeObservations[0];
      if (!base) throw new Error("Demo dataset must include a Skill Forge observation.");
      const observations = ["PostToolUse", "UserPromptSubmit", "Stop"].map((eventName, index) => ({
        ...base, ...DB_SCOPE,
        actorId: "10000000-0000-4000-8000-000000000003", sessionId: undefined,
        id: `observation_parity_${index}`, sourceObservationId: `observation_parity_${index}`,
        eventName: eventName as "PostToolUse" | "UserPromptSubmit" | "Stop",
        workflowFingerprint: "a".repeat(64), sourceReceiptIds: [],
        embedding: Array.from({ length: 1_536 }, (_, i) => Math.sin(i)),
        embeddingProvenance: { provider: "fixture", model: "fixture", inputVersion: "fixture", dims: 1_536 },
        mintInputHash: "b".repeat(64), correctionHash: undefined
      }));
      for (const observation of observations) {
        mirror.appendSkillForgeObservation(observation);
        appendOutboxRecord(peerDir, "appendSkillForgeObservation", [observation]);
      }
      async function drainPayloads(mirrorDir: string): Promise<string[]> {
        const payloads: string[] = [];
        let requestPayload: Record<string, unknown> = {};
        const recorder = createDbRequestRecorder((request) => {
          if (request.table !== "rpc/merge_skill_forge_observation_atomic") return undefined;
          const { version: _version, observed_at: observedAt, ...row } = requestPayload;
          const canonical = JSON.stringify({ ...row, created_at: observedAt });
          return { body: {
            version: requestPayload.version, replayed: false,
            source_observation_id: requestPayload.source_observation_id,
            canonical_id: requestPayload.id, occurrenceDelta: 1, provenanceDelta: 0,
            projectionCodec: "postgres-jsonb-text.v1", projectionCanonical: canonical,
            projectionDigest: createHash("sha256").update(canonical).digest("hex"),
            projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "1" }
          } };
        });
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          if (request.url.includes("/rpc/merge_skill_forge_observation_atomic")) {
            const body = await request.clone().text();
            payloads.push(body);
            requestPayload = (JSON.parse(body) as { p_request: Record<string, unknown> }).p_request;
          }
          return recorder.fetch(request);
        };
        const client = createClient(DB_FIXTURE_URL, ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"), {
          auth: { persistSession: false, autoRefreshToken: false }, global: { fetch }
        });
        const store = new SupabaseHubStore(createEmptyDataset(), {
          url: DB_FIXTURE_URL, serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"), client
        });
        const result = await drainOutbox(mirrorDir, store, () => store.flush());
        expect(result.deferred).toBe(false);
        expect(readOutboxDeadLetters(mirrorDir)).toEqual([]);
        expect(payloads).toHaveLength(observations.length);
        return payloads;
      }
      expect(await drainPayloads(dir)).toEqual(await drainPayloads(peerDir));
    } finally {
      vi.useRealTimers();
      rmSync(peerDir, { recursive: true, force: true });
    }
  });
});

describe("drainAndPersistMirror", () => {
  it("persists the snapshot with the drained rows when the flush succeeds", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const optimistic = mirror.appendReceipt(
      createReceipt({ ...SCOPE, sessionId: "sess_ok", toolName: "hub.ok", riskLevel: "write", status: "executed", outputHash: "out", input: {} })
    );
    const target = new InMemoryHubStore(createDemoDataset());

    // No flush callback → drainOutbox treats the push as succeeded (not deferred).
    const { drained, persisted } = await drainAndPersistMirror(dir, target, undefined, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(drained.deferred).toBe(false);
    expect(persisted?.syncedAt).toBeTruthy();
    // The published snapshot reflects the durable, flushed row.
    const snapshot = loadMirrorSnapshot(dir);
    expect(snapshot?.dataset.receipts.some((item) => item.id === optimistic.id)).toBe(true);
  });

  it("does NOT publish the optimistic snapshot when the flush fails (deferred drain)", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const optimistic = mirror.appendReceipt(
      createReceipt({ ...SCOPE, sessionId: "sess_defer", toolName: "hub.defer", riskLevel: "write", status: "executed", outputHash: "out", input: {} })
    );
    // The authoritative remote view (no optimistic row); seed snapshot.json from it as
    // the warm baseline that a deferred tick must leave untouched.
    const target = new InMemoryHubStore(createDemoDataset());
    persistMirrorSnapshot(dir, target.snapshot(), { workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(loadMirrorSnapshot(dir)?.dataset.receipts.some((item) => item.id === optimistic.id)).toBe(false);

    const failingFlush = async () => {
      throw new Error("supabase 503");
    };
    const { drained, persisted } = await drainAndPersistMirror(dir, target, failingFlush, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(drained.deferred).toBe(true);
    expect(persisted).toBeUndefined();
    // Mechanism: drainOutbox mutated the in-memory target BEFORE the (failed) flush and
    // did not roll back, so the optimistic row is sitting in the live store...
    expect(target.snapshot().receipts.some((item) => item.id === optimistic.id)).toBe(true);
    // ...but it must NOT have been published to snapshot.json — the baseline stays warm,
    // so the next warm-boot hook never reads the un-flushed row as durable hub state.
    expect(loadMirrorSnapshot(dir)?.dataset.receipts.some((item) => item.id === optimistic.id)).toBe(false);
    // And the record stays queued for a later tick.
    expect(readOutboxRecords(dir).some((record) => record.method === "appendReceipt")).toBe(true);
  });

  // The deferred batch must start past drainOutbox's 500-record flush default (drainAndPersistMirror
  // does not take a batch size), so this case appends 501 outbox records and then drains 500 of
  // them through real files. Measured 0.6-2.0 s in this file on a loaded laptop; on the
  // POOL-CI runner it took 2.9 s and 3.8 s, and 5.1 s in a run that failed the 5 s default.
  // Only this case gets a scoped 20 s budget; the workload and every assertion are unchanged.
  it("publishes only an acknowledged prefix when a later batch is deferred", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const receipts = Array.from({ length: 501 }, (_, index) => mirror.appendReceipt(
      createReceipt({
        ...SCOPE,
        sessionId: `sess_partial_${index}`,
        toolName: "hub.partial",
        riskLevel: "write",
        status: "executed",
        outputHash: "out",
        input: {}
      })
    ));
    const target = new InMemoryHubStore(createEmptyDataset());
    let flushes = 0;
    const partialFlush = async () => {
      flushes += 1;
      if (flushes === 2) throw new Error("later batch unavailable");
    };

    const { drained, persisted } = await drainAndPersistMirror(dir, target, partialFlush, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(drained).toMatchObject({ pushed: 500, lastSeq: 500, deferred: true });
    expect(drained.errors).toMatchObject([
      { seq: 501, method: "flush", error: expect.stringMatching(/^later batch unavailable$/) }
    ]);
    expect(persisted).toBeDefined();
    const snapshot = loadMirrorSnapshot(dir);
    const snapshotIds = new Set(snapshot?.dataset.receipts.map((item) => item.id));
    expect(receipts.slice(0, 500).every((item) => snapshotIds.has(item.id))).toBe(true);
    expect(snapshotIds.has(receipts[500]!.id)).toBe(false);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([501]);
  }, 20_000);

  it("does NOT publish a flush-quarantined optimistic row after a non-deferred drain", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const optimistic = mirror.appendReceipt(
      createReceipt({ ...SCOPE, sessionId: "sess_quarantine", toolName: "hub.quarantine", riskLevel: "write", status: "executed", outputHash: "out", input: {} })
    );
    const target = new InMemoryHubStore(createDemoDataset());
    persistMirrorSnapshot(dir, target.snapshot(), { workspaceId: "ws_demo", projectId: "proj_serai" });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const permanentFlush = async () => {
        throw Object.assign(new Error("new row violates check constraint receipts_status_check"), { code: "23514" });
      };
      const { drained, persisted } = await drainAndPersistMirror(dir, target, permanentFlush, {
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      });

      expect(drained).toMatchObject({ deferred: false, pushed: 0, skipped: 1, lastSeq: 1 });
      expect(drained.errors).toMatchObject([{ seq: 1, method: "flush" }]);
      expect(persisted).toBeUndefined();
      expect(target.snapshot().receipts.some((item) => item.id === optimistic.id)).toBe(true);
      expect(loadMirrorSnapshot(dir)?.dataset.receipts.some((item) => item.id === optimistic.id)).toBe(false);
      expect(readOutboxDeadLetters(dir)).toMatchObject([{ seq: 1, errorKind: "permanent" }]);
      expect(readOutboxRecords(dir)).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("MirrorSnapshotStore.recordOutbox — no-loss outbox append", () => {
  it("throws (does not swallow) when the outbox append fails for appendReceipt", () => {
    const faultDir = mkdtempSync(join(tmpdir(), "serai-mirror-append-fault-"));
    try {
      // Deterministic injected fault without chmod or global module mocks: make the
      // segment directory path a regular file so the outbox append path fails.
      writeFileSync(join(faultDir, "outbox.segments"), "not a directory");

      const store = new MirrorSnapshotStore(createEmptyDataset(), faultDir);
      const receipt = createReceipt({
        ...SCOPE,
        sessionId: "sess_mirror_fault",
        toolName: "hub.mirror_guard",
        riskLevel: "write",
        status: "planned",
        input: { step: "one" }
      });

      expect(() => store.appendReceipt(receipt)).toThrow(
        /Mirror outbox append failed for appendReceipt/
      );
      expect(store.snapshot().receipts).not.toContainEqual(receipt);
      expect(store.hasPendingOutbox()).toBe(false);
    } finally {
      rmSync(faultDir, { recursive: true, force: true });
    }
  });
});

describe("file lock", () => {
  it("propagates a callback EEXIST once without replaying its completed side effects", () => {
    const target = join(dir, "operation");
    const sideEffects = join(dir, "side-effects");
    const alreadyExists = join(dir, "existing");
    mkdirSync(alreadyExists);
    let original: unknown;
    let thrown: unknown;
    try {
      withPathLock(target, () => {
        appendFileSync(sideEffects, "effect\n");
        try { mkdirSync(alreadyExists); } catch (error) { original ??= error; throw error; }
      }, { timeoutMs: 10 });
    } catch (error) { thrown = error; }
    expect(thrown).toBe(original);
    expect(readFileSync(sideEffects, "utf8")).toBe("effect\n");
    expect(existsSync(`${target}.lock`)).toBe(false);
    expect(withPathLock(target, () => "recovered")).toBe("recovered");
  });

  it("releases an async lock when its callback rejects with EEXIST", async () => {
    const target = join(dir, "async-operation");
    const existing = join(dir, "async-existing");
    mkdirSync(existing);
    let calls = 0;
    await expect(tryWithPathLockAsync(target, async () => {
      calls += 1;
      mkdirSync(existing);
    })).rejects.toMatchObject({ code: "EEXIST" });
    expect(calls).toBe(1);
    expect(existsSync(`${target}.lock`)).toBe(false);
    expect(await tryWithPathLockAsync(target, async () => "recovered")).toBe("recovered");
  });

  it("runs locked operations in order and releases the lock", () => {
    const path = join(dir, "outbox.jsonl");
    const order: number[] = [];

    withPathLock(path, () => order.push(1));
    withPathLock(path, () => order.push(2));

    expect(order).toEqual([1, 2]);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("tryWithPathLockAsync single-flights: skips when a live holder owns the lock", async () => {
    const path = join(dir, "sync");
    const lockFd = openSync(`${path}.lock`, "wx"); // simulate a live tick holding the lock
    try {
      let ran = false;
      const result = await tryWithPathLockAsync(path, async () => {
        ran = true;
        return "ran";
      });
      expect(result).toBeUndefined();
      expect(ran).toBe(false);
    } finally {
      closeSync(lockFd);
      rmSync(`${path}.lock`, { force: true });
    }
  });

  it("tryWithPathLockAsync acquires, runs, and releases when the lock is free", async () => {
    const path = join(dir, "sync");

    const result = await tryWithPathLockAsync(path, async () => "ran");

    expect(result).toBe("ran");
    expect(existsSync(`${path}.lock`)).toBe(false);
    // Proves a clean release: a second acquire succeeds instead of single-flight-skipping.
    expect(await tryWithPathLockAsync(path, async () => "again")).toBe("again");
  });

  it("fails closed when outbox maintenance cannot acquire the live append lock", async () => {
    const path = join(dir, "outbox.jsonl");
    let releaseHolder!: () => void;
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => { markAcquired = resolve; });
    const release = new Promise<void>((resolve) => { releaseHolder = resolve; });
    const holder = tryWithPathLockAsync(path, async () => {
      markAcquired();
      await release;
      return "released";
    });
    await acquired;
    try {
      await expect(withOutboxMutationLock(dir, async () => "must-not-run")).rejects.toThrow(
        /Mirror outbox is busy; retry after the active append completes/
      );
    } finally {
      releaseHolder();
    }
    await expect(holder).resolves.toBe("released");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});

// A-STORE-4 pin, written before store/mirror.ts was split: every runtime export stays importable
// from the module itself (the closeout-evidence family and the failure-search outbox may move
// behind it, but importers keep their paths).
describe("store/mirror.ts runtime export surface", () => {
  it("keeps every runtime export", async () => {
    const mirror = await import("../src/store/mirror.js");
    expect(Object.keys(mirror).sort()).toEqual([
      "DEAD_LETTER_READ_CHUNK_BYTES",
      "FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES",
      "MIRROR_PROJECTION_DROPPED_CLUSTER_FIELDS",
      "MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS",
      "MIRROR_PROJECTION_VERSION",
      "MIRROR_SCHEMA_VERSION",
      "MirrorSnapshotStore",
      "OUTBOX_CAPTURE_METHODS",
      "OUTBOX_TRIAGE_TOMBSTONE_METHOD",
      "OUTBOX_WRITE_METHODS",
      "OutboxFlushDeadlineError",
      "OutboxFlushWedgeError",
      "PermanentOutboxError",
      "RetryableOutboxError",
      "acknowledgeOutboxDlqLoss",
      "appendFailureSearchOutboxRecord",
      "appendOutboxRecord",
      "beginMirrorOutboxCapture",
      "compactOutboxThroughHighWater",
      "consumeMirrorOutboxCapture",
      "countOutboxDeadLetters",
      "drainAndPersistMirror",
      "drainFailureSearchOutbox",
      "drainOutbox",
      "forEachJsonlLine",
      "invalidateMirrorSnapshotForRulesChange",
      "invalidateMirrorSnapshotForTuningChange",
      "loadMirrorSnapshot",
      "mirrorSnapshotContractHash",
      "outboxCapBytes",
      "outboxPendingDepth",
      "persistMirrorSnapshot",
      "projectMirrorSnapshotDataset",
      "readFailureSearchOutboxDeadLetters",
      "readFailureSearchOutboxRecords",
      "readMirrorSnapshotStaleFacets",
      "readMirrorSnapshotSyncedAt",
      "readOutboxDeadLetters",
      "readOutboxDlqLossReceipt",
      "readOutboxDlqStats",
      "readOutboxRecords",
      "readOutboxRetryState",
      "readSyncState",
      "recordSyncCycleResult",
      "recordSyncCycleStart",
      "runWithMirrorOutboxCapture",
      "summarizeFailureSearchOutboxDeadLetters",
      "summarizeFailureSearchOutboxQuarantine",
      "syncLockPath",
      "withOutboxMutationLock",
      "writeSyncState"
    ]);
  });

  it("keeps PermanentOutboxError one class wherever it is imported from", async () => {
    const mirror = await import("../src/store/mirror.js");
    expect(mirror.PermanentOutboxError).toBe(PermanentOutboxError);
    expect(new mirror.PermanentOutboxError("x")).toBeInstanceOf(Error);
    expect(new mirror.PermanentOutboxError("x").name).toBe("PermanentOutboxError");
  });
});
