import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createReceipt } from "../src/receipt.js";
import { analyzeContextStats } from "../src/context-stats.js";
import { computeHubHealth } from "../src/hub-health.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { listScratchpadNotes } from "../src/scratchpad.js";
import { recordContextCitationUse, type ContextCitationUseStore } from "../src/context/exposure.js";
import { summarizeSkillForgeCluster } from "../src/context/internal.js";
import {
  MirrorSnapshotStore,
  MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS,
  loadMirrorSnapshot,
  persistMirrorSnapshot
} from "../src/store.js";
import { traceDatasetReads, type DatasetReadTrace } from "./mirror-read-trace.js";
import type { HookEventName, HubDataset } from "../src/types.js";

/**
 * READ-TRACE PROOF for the mirror snapshot content projection (gptpro-0916 W-36-11..13).
 *
 * The issue-36 brief proposed dropping or collapsing three of the snapshot's heaviest collections
 * on the strength of inspection. Inspection is not proof here: `MirrorSnapshotStore` subclasses
 * `InMemoryHubStore`, so every inherited read method is mirror-reachable and a consumer can sit
 * arbitrarily far from `store/mirror.ts`. These tests run the real hook spine, the real context
 * bundle and the real mirror-read verbs over a mirror store whose dataset is a recording proxy,
 * and assert what is ACTUALLY read.
 *
 * What the trace is and is not: a field appears in the inventory when any own-property read touched
 * it, including a pass-through spread whose copy is discarded downstream. So the inventory is a
 * conservative SUPERSET of the load-bearing set — which is why a field is only admitted for removal
 * when a differential byte-equality test over the real outputs also holds
 * (`mirror-snapshot-projection.test.ts`).
 */

const ACTOR_SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code" as const
};
const MIRROR_SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
/** A seat with no stake in either demo cluster: exercises the cross-seat projection branch. */
const FOREIGN_VIEWER = { actorId: "agent_readonly", surface: "cli" as const };
const SESSION_ID = "sess_mirror_read_trace";
const NOW = "2026-07-16T12:00:00.000Z";
const TRACED = ["scratchpadNotes", "skillForgeClusters", "retrievalReceipts"] as const;

const HOOK_EVENTS: Array<[label: string, eventName: HookEventName, extra: Record<string, unknown>]> = [
  ["SessionStart", "SessionStart", {}],
  ["UserPromptSubmit", "UserPromptSubmit", {}],
  ["PreToolUse", "PreToolUse", { toolName: "Bash", toolInput: { command: "ls" } }],
  ["PostToolUse success", "PostToolUse", { toolName: "Bash", toolOutput: { ok: true } }],
  ["PostToolUse failure", "PostToolUse", { toolName: "Bash", toolOutput: { ok: false, error: "boom" } }],
  ["PreCompact", "PreCompact", {}],
  ["Stop", "Stop", {}]
];

/**
 * A fixture that actually populates the three collections: the shipped demo dataset carries zero
 * scratchpad notes and zero retrieval receipts, so a trace over it would prove nothing by absence.
 */
function seededDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes.push({
    id: "note_trace_open",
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
    title: "mirror read trace note",
    body: "NOTE_BODY_SENTINEL ".repeat(32),
    agentLabel: "codex lane",
    area: "mirror",
    severity: "high",
    sourceReceiptIds: [],
    metadata: { detail: "NOTE_METADATA_SENTINEL" },
    createdAt: NOW,
    updatedAt: NOW
  } as unknown as HubDataset["scratchpadNotes"][number]);
  dataset.retrievalReceipts.push({
    id: "retrieval_trace",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    query: "mirror read trace",
    budget: { tier: "custom", maxTokens: 1_000, maxItems: 4, perSourceSoftCap: 1, budgetMode: "content" },
    itemIds: ["item_memory_trace"],
    citationIds: ["citation_trace"],
    truncated: false,
    cacheStatus: "miss",
    sourceCounts: { memories: 1 },
    createdAt: NOW,
    metadata: {
      documentId: "document_trace",
      sessionId: SESSION_ID,
      items: [{ citationId: "citation_trace", sourceKind: "memories", sourceId: "memory_trace", feedbackPenalty: 1 }],
      consumedTuning: { revisionId: "rev_trace", contentHash: "hash_trace" },
      nearDedup: { embeddingProvider: "sha256-token-hash", suppressions: [] }
    }
  } as unknown as HubDataset["retrievalReceipts"][number]);
  dataset.contextExposures.push({
    id: "exposure_trace",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    retrievalReceiptId: "retrieval_trace",
    itemRef: { sourceKind: "memories", sourceId: "memory_trace" },
    rank: 1,
    score: 0.9,
    selected: true,
    rendered: true,
    recordedAt: NOW,
    createdAt: NOW
  } as unknown as HubDataset["contextExposures"][number]);
  for (const cluster of dataset.skillForgeClusters) {
    cluster.centroidEmbedding = Array.from({ length: 64 }, (_, index) => index / 64);
    cluster.correctionHash = "correction_trace";
    cluster.metadata = { candidateName: "trace candidate" };
  }
  return dataset;
}

let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-read-trace-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A mirror store whose `this.dataset` IS the recording proxy. The `preloaded` hand-off is a
 * take-ownership transfer that the store re-validates and then adopts by reference, so the real
 * boot path runs and only the accounting is added — nothing here mocks a core internal.
 */
function tracedMirrorStore(dataset = seededDataset(), unprojected = false): { store: MirrorSnapshotStore; trace: DatasetReadTrace } {
  persistMirrorSnapshot(dir, dataset, MIRROR_SCOPE);
  const loaded = loadMirrorSnapshot(dir, { expectedScope: MIRROR_SCOPE });
  if (!loaded) throw new Error("expected the persisted snapshot to load");
  const traced = traceDatasetReads(unprojected ? dataset : loaded.dataset, TRACED);
  const store = new MirrorSnapshotStore(createDemoDataset(), dir, {
    expectedScope: MIRROR_SCOPE,
    preloaded: { ...loaded, dataset: traced.dataset }
  });
  traced.trace.enable();
  return { store, trace: traced.trace };
}

function driveHookEvent(
  store: MirrorSnapshotStore,
  eventName: HookEventName,
  extra: Record<string, unknown>
): void {
  const input = { ...ACTOR_SCOPE, sessionId: SESSION_ID, eventName, ...extra } as never;
  const evaluation = evaluateHookEvent(store.snapshot(), input);
  persistHookEvaluationOnHostStore({
    store,
    evaluation,
    workspaceId: ACTOR_SCOPE.workspaceId,
    projectId: ACTOR_SCOPE.projectId,
    actorId: ACTOR_SCOPE.actorId,
    surface: ACTOR_SCOPE.surface,
    sessionId: SESSION_ID,
    ...(typeof extra.toolName === "string" ? { toolName: extra.toolName } : {})
  });
}

describe("mirror snapshot read trace", () => {
  describe("scratchpadNotes (W-36-11)", () => {
    it("reads note bodies, titles and metadata on the mirror context path", () => {
      const { store, trace } = tracedMirrorStore();

      store.getContext({ ...MIRROR_SCOPE, actorId: ACTOR_SCOPE.actorId, surface: "claude-code", task: "trace" });

      // buildSearchableRecords feeds the retrieval corpus from whole notes. A snapshot carrying
      // only closeout tuples — or notes with stripped bodies — would silently shrink that corpus.
      expect(trace.fieldsFor("scratchpadNotes")).toEqual(
        expect.arrayContaining(["body", "title", "metadata", "area", "severity", "agentLabel", "sourceReceiptIds"])
      );
    });

    it("returns whole notes through the mirror-read list verb", () => {
      const { store, trace } = tracedMirrorStore();

      const notes = listScratchpadNotes(store.snapshot(), MIRROR_SCOPE);

      expect(trace.collections.has("scratchpadNotes")).toBe(true);
      expect(notes.find((note) => note.id === "note_trace_open")?.body).toContain("NOTE_BODY_SENTINEL");
    });

    it("reads only the session tuple on the closeout path", async () => {
      const { store, trace } = tracedMirrorStore();

      await store.readSessionCloseoutSignals({ workspaceId: ACTOR_SCOPE.workspaceId, sessionId: SESSION_ID });

      // The narrow closeout read is real — it is simply not the ONLY mirror consumer, which is why
      // the collection keeps its full rows.
      expect(trace.fieldsFor("scratchpadNotes")).toEqual(["sessionId", "workspaceId"]);
    });
  });

  describe("skillForgeClusters (W-36-12)", () => {
    it("reads cluster fields outside the nine-field context summary", () => {
      const summaryFields = Object.keys(
        summarizeSkillForgeCluster(seededDataset().skillForgeClusters[0]!)
      );
      const { store, trace } = tracedMirrorStore();

      store.getContext({ ...MIRROR_SCOPE, ...FOREIGN_VIEWER, task: "trace" });

      expect(summaryFields).toHaveLength(9);
      const read = trace.fieldsFor("skillForgeClusters");
      expect(read).toEqual(expect.arrayContaining(["workspaceId", "scope", "projectId", "actorIds"]));
      expect(read.filter((field) => !summaryFields.includes(field)).length).toBeGreaterThan(0);
    });

    it("reads cluster scope and ordering fields — never the embedding or metadata — on the closeout hook spine", () => {
      const { store, trace } = tracedMirrorStore();

      driveHookEvent(store, "Stop", {});

      // runOpportunisticSkillForgeAggregationOnStore scope-scans the whole collection and orders it
      // by `updatedAt`; nothing on that spine consults the cluster's embedding or metadata blob.
      const read = trace.fieldsFor("skillForgeClusters");
      expect(read).toEqual(expect.arrayContaining(["id", "workspaceId", "scope", "projectId", "updatedAt"]));
      expect(read).not.toContain("centroidEmbedding");
      expect(read).not.toContain("metadata");
    });
  });

  describe("retrievalReceipts (W-36-13)", () => {
    it.each([false, true])("traces every retained metadata key on real consumers (unprojected=%s)", (unprojected) => {
      const { store, trace } = tracedMirrorStore(seededDataset(), unprojected);
      computeHubHealth(store.snapshot(), MIRROR_SCOPE, { now: new Date(NOW) });
      analyzeContextStats({ dataset: store.snapshot(), ...MIRROR_SCOPE, sinceHours: 24, now: new Date(NOW) });
      recordContextCitationUse(store as unknown as ContextCitationUseStore, {
        ...MIRROR_SCOPE, retrievalReceiptId: "retrieval_trace", citationIds: ["citation_trace"], usedAt: NOW
      });
      expect(trace.fieldsFor("retrievalReceipts.metadata"))
        .toEqual([...MIRROR_PROJECTION_RETAINED_RECEIPT_METADATA_KEYS].sort());
      expect(trace.fieldsFor("retrievalReceipts.metadata.items.0"))
        .toEqual(expect.arrayContaining(["citationId", "sourceKind", "sourceId"]));
    });

    it("builds failure-precedent tuning metadata in process rather than reading cached receipts", () => {
      const dataset = seededDataset();
      dataset.receipts.push(createReceipt({
        ...ACTOR_SCOPE, toolName: "github.push_branch", riskLevel: "write", status: "failed", input: {}
      }));
      const { store, trace } = tracedMirrorStore(dataset, true);
      const result = evaluateHookEvent(store.snapshot(), {
        ...ACTOR_SCOPE, sessionId: SESSION_ID, eventName: "PostToolUse", toolName: "github.push_branch",
        toolOutput: { ok: false, exitCode: 1 }
      });
      const fresh = result.contextArtifacts?.retrievalReceipt;
      expect(fresh).toBeDefined();
      expect(dataset.retrievalReceipts.map((receipt) => receipt.id)).not.toContain(fresh!.id);
      expect(fresh!.metadata?.consumedTuning).toBeDefined();
      expect(result.receipt?.metadata?.failurePrecedentConsumedTuning).toEqual(fresh!.metadata?.consumedTuning);
      expect(trace.fieldsFor("retrievalReceipts.metadata")).not.toContain("consumedTuning");
    });

    it("records missing nested reads and separates shared objects by collection path", () => {
      const metadata = { nested: { kept: true } };
      const { dataset, trace } = traceDatasetReads({ a: [{ metadata }], b: [{ metadata }] }, ["a", "b"]);
      trace.enable();
      expect(dataset.a[0]!.metadata.nested.kept).toBe(true);
      expect(Reflect.get(dataset.b[0]!.metadata, "dropped")).toBeUndefined();
      expect(trace.fieldsFor("a.metadata.nested")).toEqual(["kept"]);
      expect(trace.fieldsFor("b.metadata")).toEqual(["dropped"]);
    });

    it("is read by the citation-use path on a mirror store, so the collection cannot be dropped", () => {
      const { store, trace } = tracedMirrorStore();

      const result = recordContextCitationUse(store as unknown as ContextCitationUseStore, {
        ...MIRROR_SCOPE,
        retrievalReceiptId: "retrieval_trace",
        citationIds: ["citation_trace"],
        usedAt: "2026-07-16T12:05:00.000Z"
      });

      expect(result.status).toBe("recorded");
      expect(trace.collections.has("retrievalReceipts")).toBe(true);
      expect(trace.fieldsFor("retrievalReceipts")).toEqual(["id", "metadata", "projectId", "workspaceId"]);
    });

    it("is read by the exposure patch path on a mirror store", () => {
      const { store, trace } = tracedMirrorStore();

      store.patchContextExposures({
        retrievalReceiptId: "retrieval_trace",
        itemRefs: [{ sourceKind: "memories", sourceId: "memory_trace" }],
        outcome: "helped"
      });

      expect(trace.fieldsFor("retrievalReceipts")).toEqual(expect.arrayContaining(["id", "workspaceId"]));
    });

    it("fails closed with an exact message when the receipt is absent from the mirror", () => {
      const { store } = tracedMirrorStore();

      expect(() =>
        store.patchContextExposures({
          retrievalReceiptId: "retrieval_trace",
          itemRefs: [{ sourceKind: "memories", sourceId: "memory_absent" }],
          outcome: "helped"
        })
      ).toThrow(/Context exposure memories:memory_absent was not found for retrieval receipt retrieval_trace\./);
    });
  });

  describe("hook event classes", () => {
    it.each(HOOK_EVENTS)(
      "%s never reads a scratchpad note body off the mirror snapshot",
      (_label, eventName, extra) => {
        const { store, trace } = tracedMirrorStore();

        driveHookEvent(store, eventName, extra);

        // SessionStart builds a full bundle, so it DOES read bodies; every other class must not.
        const read = trace.fieldsFor("scratchpadNotes");
        if (eventName === "SessionStart") expect(read).toContain("body");
        else expect(read).not.toContain("body");
      }
    );

    it.each(HOOK_EVENTS)("%s never reads a cluster centroidEmbedding off the mirror snapshot", (_label, eventName, extra) => {
      const { store, trace } = tracedMirrorStore();

      driveHookEvent(store, eventName, extra);

      expect(trace.fieldsFor("skillForgeClusters")).not.toContain("centroidEmbedding");
    });

    it.each(HOOK_EVENTS)("%s reads at most the receipt id off the mirror snapshot", (_label, eventName, extra) => {
      const { store, trace } = tracedMirrorStore();

      driveHookEvent(store, eventName, extra);

      // The only hook-path touch is the append-time upsert index on `id`; no hook reads a receipt body.
      expect(trace.fieldsFor("retrievalReceipts").filter((field) => field !== "id")).toEqual([]);
    });
  });
});
