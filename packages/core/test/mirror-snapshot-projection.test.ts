import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildContextBundle, projectScopedDatasetView } from "../src/context.js";
import { recordContextCitationUse, recordContextExposureOutcome, type ContextCitationUseStore } from "../src/context/exposure.js";
import { computeHubHealth } from "../src/hub-health.js";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveSessionCloseoutEvidence } from "../src/skill-closeout-enforcement.js";
import {
  MIRROR_PROJECTION_DROPPED_CLUSTER_FIELDS,
  MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SCHEMA_VERSION,
  MirrorSnapshotStore,
  createEmptyDataset,
  loadMirrorSnapshot,
  mirrorSnapshotContractHash,
  persistMirrorSnapshot,
  projectMirrorSnapshotDataset,
  readOutboxRecords
} from "../src/store.js";
import type { MirrorSnapshotFile } from "../src/store.js";
import type { ContextBundle, ContextBundleInput, HubDataset, SkillForgeCluster } from "../src/types.js";

/**
 * The mirror snapshot's CONTENT projection contract (gptpro-0916 W-36-11..13).
 *
 * `projectMirrorSnapshotDataset` is the seam that makes `snapshot.json` an explicit projection
 * rather than a verbatim copy of the scoped dataset. These tests pin the two halves that make the
 * seam safe: (1) the projection version bump hard-rejects every pre-projection snapshot on disk so
 * a stale shape can never be served under the new contract, and (2) every collection the projection
 * touches is proven output-equivalent by differential comparison against the unprojected dataset.
 */

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const ACTOR_SCOPE = { ...SCOPE, actorId: "agent_codex", surface: "claude-code" as const };
const SESSION_ID = "sess_mirror_projection";
const NOW = "2026-07-16T12:00:00.000Z";

function seededDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes.push({
    id: "note_projection",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    ownerId: "user_avenox",
    createdBy: "agent_codex",
    surface: "codex",
    runtimeFamily: "codex",
    sessionId: SESSION_ID,
    kind: "bug",
    status: "open",
    title: "projection note",
    body: "PROJECTION_BODY_SENTINEL ".repeat(64),
    area: "mirror",
    severity: "high",
    sourceReceiptIds: [],
    metadata: { detail: "PROJECTION_METADATA_SENTINEL" },
    createdAt: NOW,
    updatedAt: NOW
  } as unknown as HubDataset["scratchpadNotes"][number]);
  return dataset;
}

/** Every (workspaceId, sessionId) the fixture can prove closeout evidence for. */
function fixtureSessions(dataset: HubDataset): Array<{ workspaceId: string; sessionId: string }> {
  const keys = new Map<string, { workspaceId: string; sessionId: string }>();
  const collect = (rows: ReadonlyArray<{ workspaceId?: string; sessionId?: string }>): void => {
    for (const row of rows) {
      if (typeof row.workspaceId !== "string" || typeof row.sessionId !== "string") continue;
      keys.set(`${row.workspaceId}::${row.sessionId}`, { workspaceId: row.workspaceId, sessionId: row.sessionId });
    }
  };
  collect(dataset.hookEvents);
  collect(dataset.skillOutcomeEvents);
  collect(dataset.scratchpadNotes);
  return [...keys.values()];
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-projection-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSnapshotAtProjectionVersion(projectionVersion: number, dataset: HubDataset): void {
  const tuningVersion = "serai-tuning.v1";
  const file: MirrorSnapshotFile = {
    schemaVersion: MIRROR_SCHEMA_VERSION,
    projectionVersion,
    tuningVersion,
    syncedAt: NOW,
    scope: SCOPE,
    contractHash: mirrorSnapshotContractHash({ projectionVersion, tuningVersion }),
    dataset: projectScopedDatasetView(dataset, SCOPE.workspaceId, SCOPE.projectId)
  };
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(file));
}

describe("projectMirrorSnapshotDataset", () => {
  it("is the identity on collections with a mirror-reachable reader of every field", () => {
    const dataset = seededDataset();

    const projected = projectMirrorSnapshotDataset(projectScopedDatasetView(dataset, SCOPE.workspaceId, SCOPE.projectId));

    // W-36-11: scratchpad notes keep their bodies and metadata — the read trace proves the mirror
    // context path and `hub scratchpad:list` both consume them.
    expect(projected.scratchpadNotes).toEqual(
      projectScopedDatasetView(dataset, SCOPE.workspaceId, SCOPE.projectId).scratchpadNotes
    );
  });

  it("leaves the caller's dataset unmutated", () => {
    const dataset = seededDataset();
    const before = JSON.stringify(dataset);

    projectMirrorSnapshotDataset(dataset);

    expect(JSON.stringify(dataset)).toBe(before);
  });

  it("tolerates an empty dataset", () => {
    expect(() => projectMirrorSnapshotDataset(createEmptyDataset())).not.toThrow();
  });
});

describe("mirror projection version", () => {
  it("projects input content before acquiring the publication lock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    try {
      const dataset = seededDataset();
      const notes = dataset.scratchpadNotes;
      const lockStates: boolean[] = [];
      Object.defineProperty(dataset, "scratchpadNotes", {
        enumerable: true,
        get() {
          lockStates.push(existsSync(join(dir, "closeout-evidence.json.lock")));
          return notes;
        }
      });
      persistMirrorSnapshot(dir, dataset, SCOPE);
      expect(lockStates.length).toBeGreaterThan(0);
      expect(lockStates).not.toContain(true);
      expect(loadMirrorSnapshot(dir)?.dataset.scratchpadNotes).toEqual(notes);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[1, 2], [2, 1]])("always publishes local projection %s over foreign version %s and warns once per transition", (consumerVersion, foreignVersion) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const dataset = seededDataset();
      const options = { expectedScope: SCOPE, projectionVersion: consumerVersion, allowLegacyHeader: false };
      persistMirrorSnapshot(dir, dataset, SCOPE, { projectionVersion: consumerVersion });
      expect(warn).not.toHaveBeenCalled();
      for (let replacement = 0; replacement < 3; replacement++) {
        writeSnapshotAtProjectionVersion(foreignVersion, dataset);
        expect(loadMirrorSnapshot(dir, options)).toBeUndefined();
        expect(() => persistMirrorSnapshot(dir, dataset, SCOPE, { projectionVersion: consumerVersion })).not.toThrow();
        expect(loadMirrorSnapshot(dir, options)?.projectionVersion).toBe(consumerVersion);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(`${foreignVersion} -> ${consumerVersion}`));
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("restart long-running mirror consumers"));
      }
      // A later distinct foreign version must produce a new warning, and still heal.
      writeSnapshotAtProjectionVersion(3, dataset);
      persistMirrorSnapshot(dir, dataset, SCOPE, { projectionVersion: consumerVersion });
      expect(loadMirrorSnapshot(dir, options)?.projectionVersion).toBe(consumerVersion);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(`3 -> ${consumerVersion}`));
      persistMirrorSnapshot(dir, dataset, SCOPE, { projectionVersion: consumerVersion });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stamps an accepted header-less snapshot as legacy, never as the current projection", () => {
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({
      schemaVersion: MIRROR_SCHEMA_VERSION, syncedAt: NOW, scope: SCOPE, dataset: seededDataset()
    }));
    const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
    expect(loaded?.projectionVersion).toBe(0);
    expect(loaded?.contractHash).toBe(mirrorSnapshotContractHash({ projectionVersion: 0 }));
    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE, allowLegacyHeader: false })).toBeUndefined();
  });

  it("is 3 — workspace tuning survives project projection", () => {
    expect(MIRROR_PROJECTION_VERSION).toBe(3);
  });

  it.each([1, 2])("rejects a snapshot written under projection version %i", (version) => {
    writeSnapshotAtProjectionVersion(version, seededDataset());

    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE, allowLegacyHeader: false })).toBeUndefined();
  });

  it.each([1, 2])("boots a store cold from a v%i snapshot instead of serving the stale shape", (version) => {
    writeSnapshotAtProjectionVersion(version, seededDataset());

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, {
      expectedScope: SCOPE,
      allowLegacyHeader: false
    });

    expect(store.snapshot().scratchpadNotes).toEqual([]);
  });

  it.each([1, 2])("writes projection version 3 when a v%i snapshot is reseeded", (version) => {
    writeSnapshotAtProjectionVersion(version, seededDataset());

    const header = persistMirrorSnapshot(dir, seededDataset(), SCOPE);
    const reloaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE, allowLegacyHeader: false });

    expect(header.projectionVersion).toBe(3);
    expect(reloaded?.projectionVersion).toBe(3);
    expect(reloaded?.contractHash).toBe(header.contractHash);
  });
});

describe("closeout parity over the projected snapshot (W-36-11)", () => {
  it("yields identical closeout evidence for every fixture session", () => {
    const dataset = seededDataset();
    persistMirrorSnapshot(dir, dataset, SCOPE);
    const snapshot = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
    const sessions = fixtureSessions(dataset);

    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) {
      expect(JSON.stringify(resolveSessionCloseoutEvidence(snapshot!.dataset, session)))
        .toBe(JSON.stringify(resolveSessionCloseoutEvidence(dataset, session)));
    }
  });

  it("still proves the testing-stage note positive through the store's union read", async () => {
    persistMirrorSnapshot(dir, seededDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });

    const signals = await store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });

    expect(signals.testingStageNotePresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("reports no evidence for an unknown session without claiming authority", async () => {
    persistMirrorSnapshot(dir, seededDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });

    const signals = await store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: "sess_unknown" });

    expect(signals.authoritative).toBe(false);
    expect(signals.testingStageNotePresent).toBeUndefined();
  });
});

describe("outbox path is untouched by the snapshot projection (W-36-11)", () => {
  it("journals a pending scratchpad note whole, body included", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });

    await store.appendScratchpadNote({
      id: "note_pending",
      ...ACTOR_SCOPE,
      scope: "project",
      ownerId: "user_avenox",
      createdBy: "agent_codex",
      surface: "codex",
      runtimeFamily: "codex",
      sessionId: SESSION_ID,
      kind: "bug",
      status: "open",
      title: "pending note",
      body: "PENDING_BODY_SENTINEL",
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW
    } as never);

    const journalled = readOutboxRecords(dir).filter((record) => record.method === "appendScratchpadNote");
    expect(journalled).toHaveLength(1);
    expect(JSON.stringify(journalled[0]?.args?.[0])).toContain("PENDING_BODY_SENTINEL");
    expect(existsSync(join(dir, "snapshot.json"))).toBe(true);
  });

  it("finds a pending note's closeout positive even though the snapshot predates it", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });

    await store.appendScratchpadNote({
      id: "note_pending_closeout",
      ...ACTOR_SCOPE,
      scope: "project",
      ownerId: "user_avenox",
      createdBy: "agent_codex",
      surface: "codex",
      runtimeFamily: "codex",
      sessionId: SESSION_ID,
      kind: "bug",
      status: "open",
      title: "pending note",
      body: "PENDING_BODY_SENTINEL",
      sourceReceiptIds: [],
      createdAt: NOW,
      updatedAt: NOW
    } as never);

    const signals = await store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });

    expect(signals.testingStageNotePresent).toBe(true);
  });
});

describe("persisted snapshot content (W-36-11)", () => {
  it("keeps every scratchpad note field on disk", () => {
    persistMirrorSnapshot(dir, seededDataset(), SCOPE);

    const onDisk = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as MirrorSnapshotFile;
    const note = onDisk.dataset.scratchpadNotes.find((row) => row.id === "note_projection");

    expect(note?.body).toContain("PROJECTION_BODY_SENTINEL");
    expect(note?.metadata).toEqual({ detail: "PROJECTION_METADATA_SENTINEL" });
  });
});

/**
 * W-36-12. The brief proposed narrowing cluster rows to the nine `summarizeSkillForgeCluster`
 * fields; the read trace disproves that (see `mirror-projection-read-trace.test.ts`). What is
 * provably unread is `centroidEmbedding` — written by aggregation, only ever overwritten with
 * `undefined` on the read side, never emitted by a bundle. These tests are the differential half of
 * that proof: identical bundle output from the projected dataset, not merely "nothing looked at it".
 */

const OWNER_VIEWER = { actorId: "agent_codex", surface: "codex" as const };
/** A seat with no stake in either demo cluster: exercises the cross-seat opaque-ref branch. */
const FOREIGN_VIEWER = { actorId: "agent_readonly", surface: "cli" as const };

function clusterFixture(overrides: Partial<SkillForgeCluster> & Pick<SkillForgeCluster, "id">): SkillForgeCluster {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    workflowFingerprint: `fingerprint_${overrides.id}`,
    observationIds: ["obs_a", "obs_b"],
    observationCount: 2,
    sessionCount: 1,
    actorIds: ["agent_codex"],
    signalKinds: ["repeat"],
    centroidEmbedding: Array.from({ length: 96 }, (_, index) => index / 96),
    recommendedAction: "create",
    recommendedSkillId: "skill_demo",
    confidence: 0.8,
    createdAt: NOW,
    updatedAt: NOW,
    revision: 3,
    correctionHash: "correction_hash",
    metadata: { candidateName: "candidate", flywheelSettlement: { status: "open" } },
    ...overrides
  } as SkillForgeCluster;
}

function bundleInput(viewer: { actorId: string; surface: ContextBundleInput["surface"] }): ContextBundleInput {
  return { ...SCOPE, ...viewer, task: "mirror projection differential", forceRefresh: true, limit: 50 };
}

function scopedView(dataset: HubDataset): HubDataset {
  return projectScopedDatasetView(dataset, SCOPE.workspaceId, SCOPE.projectId);
}

/** The exact slices `skillForgeClusters` can influence in a bundle. */
function clusterFacets(bundle: ContextBundle): string {
  return JSON.stringify({
    clusters: bundle.skillForge.clusters,
    count: bundle.diagnostics.counts.skillForgeClusters,
    truncated: bundle.diagnostics.truncatedCollections.includes("skillForgeClusters"),
    state: bundle.state.collections.skillForgeClusters,
    freshness: bundle.diagnostics.freshness.skillForgeClusters,
    improvements: bundle.skillImprovements
  });
}

/**
 * Both bundles are built inside ONE frozen instant. `freshness.ageSeconds` is derived from the wall
 * clock, so a differential run across a second boundary would otherwise report a one-second drift
 * as a projection difference.
 */
function differentialFacets(dataset: HubDataset, viewer: { actorId: string; surface: ContextBundleInput["surface"] }): {
  full: string;
  projected: string;
} {
  const scoped = scopedView(dataset);
  const projected = projectMirrorSnapshotDataset(scoped);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-20T12:30:00.000Z"));
  try {
    return {
      full: clusterFacets(buildContextBundle(scoped, bundleInput(viewer))),
      projected: clusterFacets(buildContextBundle(projected, bundleInput(viewer)))
    };
  } finally {
    vi.useRealTimers();
  }
}

describe("skillForgeClusters projection (W-36-12)", () => {
  it("names centroidEmbedding as the only dropped cluster field", () => {
    expect([...MIRROR_PROJECTION_DROPPED_CLUSTER_FIELDS]).toEqual(["centroidEmbedding"]);
  });

  it("drops the embedding from the persisted snapshot and keeps every other field byte-identical", () => {
    const dataset = seededDataset();
    dataset.skillForgeClusters.push(clusterFixture({ id: "cluster_projection" }));
    persistMirrorSnapshot(dir, dataset, SCOPE);

    const onDisk = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as MirrorSnapshotFile;
    const persisted = onDisk.dataset.skillForgeClusters.find((row) => row.id === "cluster_projection");
    const { centroidEmbedding, ...expected } = clusterFixture({ id: "cluster_projection" });

    expect(centroidEmbedding).toHaveLength(96);
    expect(persisted).not.toHaveProperty("centroidEmbedding");
    expect(persisted).toEqual(expected);
  });

  it("returns a cluster without an embedding untouched, by identity", () => {
    const cluster = clusterFixture({ id: "cluster_no_embedding", centroidEmbedding: undefined });
    const dataset = createEmptyDataset();
    dataset.skillForgeClusters.push(cluster);

    expect(projectMirrorSnapshotDataset(dataset).skillForgeClusters[0]).toBe(cluster);
  });

  it("keeps the caller's cluster rows unmutated", () => {
    const dataset = createEmptyDataset();
    dataset.skillForgeClusters.push(clusterFixture({ id: "cluster_unmutated" }));

    projectMirrorSnapshotDataset(dataset);

    expect(dataset.skillForgeClusters[0]?.centroidEmbedding).toHaveLength(96);
  });

  it.each([
    ["an aligned owner viewer", OWNER_VIEWER],
    ["a cross-seat viewer", FOREIGN_VIEWER]
  ])("produces byte-identical cluster facets for %s over the demo fixture", (_label, viewer) => {
    const { full, projected } = differentialFacets(createDemoDataset(), viewer);

    expect(projected).toBe(full);
  });

  it.each([
    ["an aligned owner viewer", OWNER_VIEWER],
    ["a cross-seat viewer", FOREIGN_VIEWER]
  ])("produces byte-identical cluster facets for %s over clusters carrying extra fields", (_label, viewer) => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters.push(
      clusterFixture({ id: "cluster_extra", metadata: { candidateName: "x", extra: { deep: [1, 2, 3] } } })
    );

    const { full, projected } = differentialFacets(dataset, viewer);

    expect(projected).toBe(full);
  });

  it("preserves ordering ties between clusters sharing an updatedAt", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters.push(
      clusterFixture({ id: "cluster_tie_a", updatedAt: "2026-07-20T00:00:00.000Z" }),
      clusterFixture({ id: "cluster_tie_b", updatedAt: "2026-07-20T00:00:00.000Z" })
    );
    const scoped = scopedView(dataset);

    const fullOrder = buildContextBundle(scoped, bundleInput(OWNER_VIEWER)).skillForge.clusters.map((c) => c.id);
    const projectedOrder = buildContextBundle(projectMirrorSnapshotDataset(scoped), bundleInput(OWNER_VIEWER))
      .skillForge.clusters.map((c) => c.id);

    expect(fullOrder.slice(0, 2)).toEqual(["cluster_tie_a", "cluster_tie_b"]);
    expect(projectedOrder).toEqual(fullOrder);
  });

  it("degrades a cluster missing a projected field exactly as the unprojected dataset does", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeClusters.push(
      clusterFixture({ id: "cluster_sparse", recommendedSkillId: undefined, signalKinds: [] })
    );
    const scoped = scopedView(dataset);

    const full = buildContextBundle(scoped, bundleInput(OWNER_VIEWER)).skillForge.clusters
      .find((cluster) => cluster.id === "cluster_sparse");
    const projected = buildContextBundle(projectMirrorSnapshotDataset(scoped), bundleInput(OWNER_VIEWER))
      .skillForge.clusters.find((cluster) => cluster.id === "cluster_sparse");

    expect(full?.recommendedSkillId).toBeUndefined();
    expect(full?.signalKinds).toEqual([]);
    expect(JSON.stringify(projected)).toBe(JSON.stringify(full));
  });

  it("shrinks the persisted snapshot for a fixture carrying cluster embeddings", () => {
    const dataset = createDemoDataset();
    for (let index = 0; index < 40; index += 1) {
      dataset.skillForgeClusters.push(clusterFixture({ id: `cluster_bulk_${index}` }));
    }
    const projectedBytes = Buffer.byteLength(JSON.stringify(projectMirrorSnapshotDataset(scopedView(dataset))));
    const fullBytes = Buffer.byteLength(JSON.stringify(scopedView(dataset)));

    expect(projectedBytes).toBeLessThan(fullBytes);
    // 40 clusters x 96 floats: the embedding is the dominant per-cluster cost.
    expect(fullBytes - projectedBytes).toBeGreaterThan(40 * 96);
  });
});

/**
 * W-36-13. `retrievalReceipts` is the heaviest mirror collection and the brief proposed omitting it.
 * The read trace found three mirror-reachable readers (see `mirror-projection-read-trace.test.ts`),
 * so the rows stay as an id-keyed index and only the decision-record half of `metadata` is dropped.
 */

const RECEIPT_ID = "retrieval_index";
const DECISION_RECORD_KEYS = [
  "consumedTuning",
  "receiptCoverage",
  "nearDedup",
  "goal",
  "intent",
  "scoreScale",
  "admissionSelection",
  "classifierRule"
] as const;

function receiptFixture(id = RECEIPT_ID): HubDataset["retrievalReceipts"][number] {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    task: "mirror projection",
    taskHint: "hint",
    eventName: "UserPromptSubmit",
    query: "mirror projection query",
    budget: { tier: "custom", maxTokens: 1_000, maxItems: 4, perSourceSoftCap: 1, budgetMode: "content" },
    itemIds: ["item_memory_index"],
    citationIds: ["citation_index"],
    truncated: false,
    cacheStatus: "miss",
    sourceCounts: { memories: 1 },
    createdAt: NOW,
    metadata: {
      items: [{ citationId: "citation_index", sourceKind: "memories", sourceId: "memory_index", feedbackPenalty: 1 }],
      execution: "in_memory_token_overlap",
      retrievalExecution: { arm: "in_memory_token_overlap", degraded: false },
      degraded: false,
      droppedRelevantCount: 0,
      mode: "document-search",
      sessionId: SESSION_ID,
      documentId: "document_index",
      documentIds: ["document_index"],
      consumedTuning: { revisionId: "rev", contentHash: "hash", knobs: Array.from({ length: 40 }, (_, i) => `knob_${i}`) },
      receiptCoverage: { retained: 100, total: 100, oldestRetainedAt: NOW },
      nearDedup: { embeddingProvider: "sha256-token-hash", similarityThreshold: 0.92, suppressedIds: [], suppressions: [] },
      goal: { id: "goal", name: "goal", anchorsPreview: Array.from({ length: 20 }, (_, i) => `anchor_${i}`) },
      intent: { label: "work", confidence: 0.4 },
      scoreScale: { score: "rrf-fused+boosts (typical top < 0.15)", semanticSimilarity: "cosine 0..1 (vector arms only)" },
      admissionSelection: { requirePositiveEvidence: true, drops: [] },
      classifierRule: "default"
    }
  } as unknown as HubDataset["retrievalReceipts"][number];
}

function exposureFixture(retrievalReceiptId: string, sourceId: string, id = `exposure_${sourceId}`): HubDataset["contextExposures"][number] {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    retrievalReceiptId,
    itemRef: { sourceKind: "memories", sourceId },
    rank: 1,
    score: 0.9,
    selected: true,
    rendered: true,
    recordedAt: NOW,
    createdAt: NOW
  } as unknown as HubDataset["contextExposures"][number];
}

function receiptSeededDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.retrievalReceipts.push(receiptFixture());
  dataset.contextExposures.push(exposureFixture(RECEIPT_ID, "memory_index"));
  // An exposure whose receipt is absent from the dataset entirely: the fail-closed case.
  dataset.contextExposures.push(exposureFixture("retrieval_absent", "memory_orphan"));
  return dataset;
}

function mirrorStoreOver(dataset: HubDataset): MirrorSnapshotStore {
  persistMirrorSnapshot(dir, dataset, SCOPE);
  return new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
}

describe("retrievalReceipts projection (W-36-13)", () => {
  it("keeps the collection and every top-level receipt field", () => {
    const projected = projectMirrorSnapshotDataset(scopedView(receiptSeededDataset()));
    const row = projected.retrievalReceipts.find((receipt) => receipt.id === RECEIPT_ID);
    const original = receiptFixture();

    expect(projected.retrievalReceipts).toHaveLength(1);
    for (const [key, value] of Object.entries(original)) {
      if (key === "metadata") continue;
      expect(row?.[key as keyof typeof original]).toEqual(value);
    }
  });

  it("narrows metadata to exactly the retained key set", () => {
    const projected = projectMirrorSnapshotDataset(scopedView(receiptSeededDataset()));
    const row = projected.retrievalReceipts.find((receipt) => receipt.id === RECEIPT_ID);

    expect(Object.keys(row?.metadata ?? {}).sort()).toEqual(
      [...MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS].sort()
    );
    for (const dropped of DECISION_RECORD_KEYS) {
      expect(row?.metadata).not.toHaveProperty(dropped);
    }
  });

  it("keeps a retained key's whole value rather than truncating it (ruling D2)", () => {
    const projected = projectMirrorSnapshotDataset(scopedView(receiptSeededDataset()));
    const row = projected.retrievalReceipts.find((receipt) => receipt.id === RECEIPT_ID);

    expect(row?.metadata?.items).toEqual(receiptFixture().metadata?.items);
    expect(row?.metadata?.retrievalExecution).toEqual({ arm: "in_memory_token_overlap", degraded: false });
  });

  it.each([
    ["metadata already within the retained set", { items: [] }],
    ["no metadata at all", undefined]
  ])("returns a receipt with %s by identity", (_label, metadata) => {
    const receipt = { ...receiptFixture(), metadata } as HubDataset["retrievalReceipts"][number];
    const dataset = createEmptyDataset();
    dataset.retrievalReceipts.push(receipt);

    expect(projectMirrorSnapshotDataset(dataset).retrievalReceipts[0]).toBe(receipt);
  });

  it("leaves the caller's receipt rows unmutated", () => {
    const dataset = createEmptyDataset();
    dataset.retrievalReceipts.push(receiptFixture());

    projectMirrorSnapshotDataset(dataset);

    expect(dataset.retrievalReceipts[0]?.metadata).toHaveProperty("consumedTuning");
  });

  it("still records citation use on a mirror store booted from the projected snapshot", () => {
    const store = mirrorStoreOver(receiptSeededDataset());

    const result = recordContextCitationUse(store as unknown as ContextCitationUseStore, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: ["citation_index"],
      usedAt: "2026-07-16T12:05:00.000Z"
    });

    expect(result).toMatchObject({ status: "recorded", matchedCitationCount: 1, newlyRecordedCount: 1 });
  });

  it("still resolves the receipt when an exposure outcome is recorded on a mirror store", () => {
    const store = mirrorStoreOver(receiptSeededDataset());

    const patched = recordContextExposureOutcome(store, {
      retrievalReceiptId: RECEIPT_ID,
      itemRefs: [{ sourceKind: "memories", sourceId: "memory_index" }],
      outcome: "helped"
    });

    expect(patched.map((record) => record.outcome)).toEqual(["helped"]);
  });

  it("fails closed with an exact message when the receipt is absent from the mirror", () => {
    const store = mirrorStoreOver(receiptSeededDataset());

    expect(() =>
      recordContextExposureOutcome(store, {
        retrievalReceiptId: "retrieval_absent",
        itemRefs: [{ sourceKind: "memories", sourceId: "memory_orphan" }],
        outcome: "helped"
      })
    ).toThrow(
      /^Context exposure retrieval receipt retrieval_absent was not found; outcome evidence is required\.$/
    );
  });

  it("produces a context bundle byte-identical to one built with the collection emptied", () => {
    const dataset = scopedView(receiptSeededDataset());
    const without = { ...dataset, retrievalReceipts: [] };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T12:30:00.000Z"));
    try {
      const withReceipts = buildContextBundle(dataset, bundleInput(OWNER_VIEWER));
      const withoutReceipts = buildContextBundle(without, bundleInput(OWNER_VIEWER));
      expect(JSON.stringify(withoutReceipts)).toBe(JSON.stringify(withReceipts));
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the retrieval health axis over the projected dataset", () => {
    const dataset = scopedView(receiptSeededDataset());

    const full = computeHubHealth(dataset, SCOPE, { now: new Date("2026-07-20T12:30:00.000Z") });
    const projected = computeHubHealth(projectMirrorSnapshotDataset(dataset), SCOPE, {
      now: new Date("2026-07-20T12:30:00.000Z")
    });

    expect(JSON.stringify(projected)).toBe(JSON.stringify(full));
  });

  it("shrinks the persisted snapshot for a fixture carrying receipt decision records", () => {
    const dataset = createDemoDataset();
    for (let index = 0; index < 40; index += 1) dataset.retrievalReceipts.push(receiptFixture(`retrieval_bulk_${index}`));
    const scoped = scopedView(dataset);

    const fullBytes = Buffer.byteLength(JSON.stringify(scoped));
    const projectedBytes = Buffer.byteLength(JSON.stringify(projectMirrorSnapshotDataset(scoped)));

    expect(projectedBytes).toBeLessThan(fullBytes);
    expect((fullBytes - projectedBytes) / 40).toBeGreaterThan(500);
  });
});
