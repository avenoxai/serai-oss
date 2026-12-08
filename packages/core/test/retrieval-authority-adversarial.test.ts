import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { mergeMem0SearchHits } from "../src/mem0.js";
import { buildContextFrame } from "../src/context.js";
import { createResourceMarking } from "../src/sharing.js";
import {
  buildSearchableRecords,
  retrieveForContext,
  retrieveForContextFromSqlRows,
  retrieveForContextWithVectors
} from "../src/retrieval.js";
import { applyAuthorityDemotion } from "../src/retrieval/engine.js";
import { collectLiveSupersededIds } from "../src/retrieval/records.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, FactRecord, HubDataset, MemoryRecord, RetrievalItem } from "../src/types.js";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const ARMS = ["lexical", "vector", "sql"] as const;
type Arm = typeof ARMS[number];
const CANDIDATE_VALUES = {
  "retrieval.requirePositiveEvidenceEnabled": 1,
  "retrieval.explicitSupersessionDropEnabled": 1,
  "retrieval.authorityAnnotationEnabled": 1,
  "retrieval.authorityDemotionEnabled": 1
};
const CANDIDATE = applyTuningOverrides(DEFAULT_TUNING, CANDIDATE_VALUES, 1);
const DEMOTION_ONLY = applyTuningOverrides(DEFAULT_TUNING, {
  "retrieval.authorityDemotionEnabled": 1
}, 1);
const INPUT: ContextBundleInput = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
  task: "zephyr checksum window", forceRefresh: true,
  budget: { tier: "custom", maxItems: 20, maxTokens: 20_000, perSourceSoftCap: 1 }
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

function memory(id: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    namespace: "authority-adversarial", subject: id,
    content: `zephyr checksum window evidence ${id}`, source: "human", confidence: 1,
    createdAt: NOW.toISOString(), ...extra
  };
}

function fact(id: string, extra: Partial<FactRecord> = {}): FactRecord {
  return {
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    entityType: "zephyr", entityId: id, predicate: "checksum-window",
    value: `zephyr checksum window evidence ${id}`, source: "human", confidence: 1,
    createdAt: NOW.toISOString(), ...extra
  };
}

/** Keep real actor/audience fixtures, but make every searchable row explicit in each test. */
function dataset(): HubDataset {
  const value = createDemoDataset();
  // A real viewer seat must exercise audience denial; the demo owner can read private rows.
  value.actors.find(actor => actor.id === "agent_codex")!.ownerId = "user_reader";
  value.contextSources = [];
  value.documents = [];
  value.documentRevisions = [];
  value.documentChunks = [];
  value.memories = [memory("target"), memory("peer")];
  value.facts = [];
  value.worklogEntries = [];
  value.receipts = [];
  value.compactionArtifacts = [];
  value.integrations = [];
  value.mcpConnections = [];
  value.hookEvents = [];
  value.scratchpadNotes = [];
  value.skills = [];
  value.skillImprovements = [];
  value.tools = [];
  value.resourceVersions = [];
  return value;
}

async function retrieve(
  value: HubDataset, arm: Arm, tuning: HubTuning = CANDIDATE,
  sqlSourceIds?: readonly string[], now = NOW
) {
  const input = { ...INPUT, tuning };
  if (arm === "lexical") return retrieveForContext(value, input, now);
  if (arm === "vector") {
    // Injectable deterministic cosine evidence: no provider or hosted judge is used.
    return retrieveForContextWithVectors(value, input, async () => () => 0.7, now);
  }
  const records = buildSearchableRecords(value, input, now)
    .filter(record => !sqlSourceIds || sqlSourceIds.includes(record.sourceId))
    .sort((left, right) => left.id.localeCompare(right.id));
  return retrieveForContextFromSqlRows(value, input, records.map((record, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    source_metadata: { retrievalRecordId: record.id },
    lexical_score: 1, semantic_score: 0.7, lexical_rrf: 1, semantic_rrf: 1, fused_relevance: 100
  })), now);
}

function rankedShape(items: RetrievalItem[]) {
  return items.map(item => [item.sourceId, item.score]);
}

function addDocument(value: HubDataset, id: string, metadata?: Record<string, unknown>) {
  const common = {
    workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" as const,
    sourceUri: `test://authority/${id}`, path: `authority/${id}.md`, title: id,
    mimeType: "text/markdown", kind: "markdown" as const, createdAt: NOW.toISOString()
  };
  const revisionId = `${id}_revision`;
  const content = `zephyr checksum window evidence ${id}`;
  value.documents.push({
    ...common, id, status: "active", currentRevisionId: revisionId, currentVersion: 1,
    contentHash: `hash_${id}`, createdBy: "agent_codex", updatedBy: "agent_codex", updatedAt: NOW.toISOString()
  });
  value.documentRevisions.push({
    ...common, id: revisionId, documentId: id, version: 1, operation: "create", actorId: "agent_codex",
    extractionMode: "markdown", content, contentHash: `hash_${id}`, byteLength: content.length
  });
  value.documentChunks.push({
    id: `${id}_chunk`, documentId: id, revisionId, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    chunkIndex: 0, content, contentHash: `hash_${id}_chunk`, tokenCount: 8,
    tokenizerName: "o200k_base", tokenizerLibrary: "js-tiktoken", tokenizerLibraryVersion: "1.0.0",
    chunkerVersion: "test-1", embeddingModel: "test-embed", embeddingDimensions: 8,
    scopePath: `docs/${id}`, semanticPath: id, createdAt: NOW.toISOString(), ...(metadata ? { metadata } : {})
  });
}

describe.each(ARMS)("readable authority in the %s arm", arm => {
  it.each(["foreign workspace", "other project", "private audience", "inferred fact"] as const)(
    "cannot demote a visible source using a superseder from %s", async kind => {
      const value = dataset();
      const before = await retrieve(value, arm);
      const hidden = memory("hidden", { supersedes: ["target"] });
      if (kind === "foreign workspace") hidden.workspaceId = "ws_foreign";
      if (kind === "other project") hidden.projectId = "proj_foreign";
      if (kind === "private audience") {
        value.resourceMarkings.push(createResourceMarking({
          workspaceId: "ws_demo", projectId: "proj_serai", resourceKind: "memory", resourceId: hidden.id,
          audience: "seat-private", seatOwnerId: "user_another", createdBy: "user_another", now: NOW.toISOString()
        }));
      }
      if (kind === "inferred fact") {
        value.facts.push(fact("hidden", { provenance: "inferred", supersedes: ["target"] }));
      } else value.memories.push(hidden);
      const after = await retrieve(value, arm);
      expect(before.items.map(item => item.sourceId)).toContain("target");
      expect(after.items.map(item => item.sourceId)).not.toContain("hidden");
      expect(rankedShape(after.items)).toEqual(rankedShape(before.items));
    }
  );

  it("exercises the declared cosine evidence of the retrieval arm", async () => {
    const result = await retrieve(dataset(), arm);
    expect(result.receipt.metadata?.semanticCoverage).toMatchObject({
      mode: arm === "lexical" ? "lexical-only" : "complete-vector",
      invalidVectorScoreCount: 0,
      scorerErrorCount: 0
    });
  });

  it("does not grant retirement authority to a merged provider recall", async () => {
    const value = dataset();
    const projection = mergeMem0SearchHits(value, {
      workspaceId: INPUT.workspaceId, projectId: INPUT.projectId, actorId: INPUT.actorId!,
      now: NOW.toISOString(), hits: [{ id: "advisory", memory: "zephyr checksum window lunch begins at noon", metadata: {
        workspaceId: INPUT.workspaceId, projectId: INPUT.projectId, actorId: INPUT.actorId,
        namespace: "advisory", subject: "lunch"
      } }]
    })[0]!;
    projection.supersedes = ["target"];
    const assembled = buildSearchableRecords(value, { ...INPUT, tuning: CANDIDATE }, NOW)
      .find(record => record.sourceId === projection.id)!;
    expect(assembled.metadata?.authority).toBe("external-recall");
    expect(assembled.metadata?.supersedes).toBeUndefined();
    expect(collectLiveSupersededIds(value, NOW)).not.toContain("target");
    const authorityItems = [{
      id: "item_target", sourceId: "target", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" as const,
      sourceKind: "memories" as const, title: "target", content: "zephyr checksum window evidence target", score: 1,
      tokenCount: 5, citationId: "citation_target", scopePath: "authority", semanticPath: "target", redactedForEmbedding: false
    }];
    expect(applyAuthorityDemotion(authorityItems, value, DEMOTION_ONLY, NOW)).toBe(authorityItems);
    const frame = buildContextFrame(value, { ...INPUT, tuning: CANDIDATE });
    expect(frame.retrieval.items.find(item => item.sourceId === "target")?.content)
      .not.toContain("[authority: superseded]");
    const result = await retrieve(value, arm);
    expect(result.items.map(item => item.sourceId)).toContain("target");
    expect(value.memories.find(item => item.id === "target")?.invalidAt).toBeUndefined();
  });

  it("does not let self-supersession change a record's admission or score", async () => {
    const value = dataset();
    const before = await retrieve(value, arm);
    value.memories[0]!.supersedes = ["target", "retr_memory_target"];
    const after = await retrieve(value, arm);
    expect(before.items.map(item => item.sourceId)).toContain("target");
    expect(rankedShape(after.items)).toEqual(rankedShape(before.items));
  });

  it("still demotes a readable live superseder's target under the independent demotion knob", async () => {
    const value = dataset();
    value.memories.push(memory("replacement", { supersedes: ["target"] }));
    const off = await retrieve(value, arm, DEFAULT_TUNING);
    const on = await retrieve(value, arm, DEMOTION_ONLY);
    const offTarget = off.items.find(item => item.sourceId === "target");
    const onTarget = on.items.find(item => item.sourceId === "target");
    expect(offTarget).toBeDefined();
    expect(onTarget).toBeDefined();
    expect(onTarget!.score).toBeCloseTo(offTarget!.score * 0.15, 6);
    const stable = (items: RetrievalItem[]) => rankedShape(items.filter(item => item.sourceId !== "target"));
    expect(stable(on.items)).toEqual(stable(off.items));
  });

  it.each([
    { label: "validAt exactly now", extra: { validAt: "2026-08-08T12:00:00.000Z" }, active: true },
    { label: "validAt in the future", extra: { validAt: "2026-08-08T12:00:00.001Z" }, active: false },
    { label: "invalidAt exactly now", extra: { invalidAt: "2026-08-08T12:00:00.000Z" }, active: false },
    { label: "validUntil exactly now", extra: { validUntil: "2026-08-08T12:00:00.000Z" }, active: false },
    { label: "validUntil after now", extra: { validUntil: "2026-08-08T12:00:00.001Z" }, active: true },
    { label: "equivalent timezone instant", extra: { validAt: "2026-08-08T15:00:00.000+03:00" }, active: true }
  ])("uses the half-open temporal interval at $label", async ({ extra, active }) => {
    const value = dataset();
    value.memories.push(memory("replacement", { supersedes: ["target"], ...extra }));
    const result = await retrieve(value, arm);
    const ids = result.items.map(item => item.sourceId);
    expect(ids.includes("replacement")).toBe(active);
    expect(ids.includes("target")).toBe(!active);
    expect(ids).toContain("peer");
  });

  it.each([2, 3])("withholds all %s cycle members without choosing a side or hiding independent evidence", async size => {
    const value = dataset();
    value.memories = [memory("independent"), ...Array.from({ length: size }, (_, index) =>
      memory(`cycle${index}`, { supersedes: [`cycle${(index + 1) % size}`] }))];
    const before = structuredClone(value);
    const result = await retrieve(value, arm);
    expect(result.items.map(item => item.sourceId)).toEqual(["independent"]);
    expect(value).toEqual(before);
    value.memories.reverse();
    const reversed = await retrieve(value, arm);
    expect(reversed.items.map(item => item.sourceId)).toEqual(["independent"]);
    const historical = await retrieve(value, arm, DEFAULT_TUNING);
    expect(historical.items).toHaveLength(size + 1);
  });

  it("keeps the live head of a supersession chain and withholds both intermediate records", async () => {
    const value = dataset();
    value.memories = [
      memory("first"), memory("second", { supersedes: ["first"] }),
      memory("third", { supersedes: ["second"] }), memory("independent")
    ];
    const result = await retrieve(value, arm);
    expect(result.items.map(item => item.sourceId).sort()).toEqual(["independent", "third"]);
  });

  it("keeps unretired contradictions and does not grant a human source field extra rank authority", async () => {
    const value = dataset();
    value.memories = [
      memory("fifteen", { content: "zephyr checksum window is fifteen minutes", source: "agent" }),
      memory("fortyfive", { content: "zephyr checksum window is forty-five minutes", source: "human" })
    ];
    const result = await retrieve(value, arm);
    expect(result.items.map(item => item.sourceId).sort()).toEqual(["fifteen", "fortyfive"]);
    value.memories[0]!.source = "human";
    value.memories[1]!.source = "agent";
    const swapped = await retrieve(value, arm);
    expect(rankedShape(swapped.items)).toEqual(rankedShape(result.items));
  });
});

describe("SQL result windows do not supply retirement authority", () => {
  it.each(["memory", "fact"] as const)("withholds a target even when its readable %s superseder is outside the SQL result window", async kind => {
    const value = dataset();
    if (kind === "memory") value.memories.push(memory("replacement", { supersedes: ["target"] }));
    else value.facts.push(fact("replacement", { supersedes: ["target"] }));
    const native = await retrieve(value, "lexical");
    const sql = await retrieve(value, "sql", CANDIDATE, ["target", "peer"]);
    expect(native.items.map(item => item.sourceId)).not.toContain("target");
    expect(sql.items.map(item => item.sourceId)).toEqual(["peer"]);
    expect(sql.receipt.metadata?.admissionSelection).toMatchObject({
      explicitlySupersededRejectedCount: 1,
      drops: [{ sourceId: "target", sourceKind: "memories", dropReason: "explicitly-superseded" }]
    });
    const historical = await retrieve(value, "sql", DEFAULT_TUNING, ["target", "peer"]);
    expect(historical.items.map(item => item.sourceId).sort()).toEqual(["peer", "target"]);
    const demoted = await retrieve(value, "sql", DEMOTION_ONLY, ["target", "peer"]);
    expect(demoted.items.find(item => item.sourceId === "target")!.score).toBeCloseTo(
      historical.items.find(item => item.sourceId === "target")!.score * 0.15, 6
    );
  });

  it("reports only returned cycle members as drops when the other member is outside the SQL window", async () => {
    const value = dataset();
    value.memories[0]!.supersedes = ["replacement"];
    value.memories.push(memory("replacement", { supersedes: ["target"] }));
    const result = await retrieve(value, "sql", CANDIDATE, ["target", "peer"]);
    expect(result.items.map(item => item.sourceId)).toEqual(["peer"]);
    expect(result.receipt.metadata?.admissionSelection).toMatchObject({
      explicitlySupersededRejectedCount: 1,
      drops: [{ sourceId: "target", sourceKind: "memories", dropReason: "explicitly-superseded" }]
    });
  });

  it("honors a reverse document supersededBy edge when its readable replacement is outside the SQL window", async () => {
    const value = dataset();
    value.memories = [];
    addDocument(value, "old_document", { supersededBy: "new_document" });
    addDocument(value, "new_document");
    const native = await retrieve(value, "lexical");
    expect(native.items.map(item => item.sourceId)).toEqual(["new_document_chunk"]);
    const sql = await retrieve(value, "sql", CANDIDATE, ["old_document_chunk"]);
    expect(sql.items).toEqual([]);
    expect(sql.receipt.metadata?.admissionSelection).toMatchObject({
      explicitlySupersededRejectedCount: 1,
      drops: [{ sourceId: "old_document_chunk", sourceKind: "docs", dropReason: "explicitly-superseded" }]
    });
    // Removing the replacement removes its authority; metadata alone does not authorize a drop.
    value.documents.find(document => document.id === "new_document")!.projectId = "proj_foreign";
    const unavailable = await retrieve(value, "sql", CANDIDATE, ["old_document_chunk"]);
    expect(unavailable.items.map(item => item.sourceId)).toEqual(["old_document_chunk"]);
  });
});

describe("legacy item-list authority projection", () => {
  function item(): RetrievalItem {
    return {
      id: "item_target", sourceId: "target", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      sourceKind: "memories", title: "target", content: "zephyr checksum window", score: 1, tokenCount: 5,
      citationId: "citation_target", scopePath: "authority", semanticPath: "target", redactedForEmbedding: false
    };
  }

  it("ignores inferred facts as retiring authorities in the existing exported item-list API", () => {
    const value = dataset();
    value.facts.push(fact("guess", { provenance: "inferred", supersedes: ["target"] }));
    const items = [item()];
    expect(applyAuthorityDemotion(items, value, DEMOTION_ONLY, NOW)).toBe(items);
    value.facts[0]!.provenance = "confirmed";
    expect(applyAuthorityDemotion(items, value, DEMOTION_ONLY, NOW)[0]!.score).toBe(0.15);
  });

  it("ignores a durable self-supersession in the existing exported item-list API", () => {
    const value = dataset();
    value.memories[0]!.supersedes = ["target"];
    const items = [item()];
    expect(applyAuthorityDemotion(items, value, DEMOTION_ONLY, NOW)).toBe(items);
  });
});
