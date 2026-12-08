import { describe, expect, it } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext, retrieveForContextWithVectors } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, HubDataset } from "../src/types.js";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ABSTENTION_LINE_ITEMS: unknown[] = [];

function tuning(overrides: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(overrides)) {
    const knob = knobs[key];
    if (!knob) throw new Error(`missing knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  return { tuningVersion: `${DEFAULT_TUNING.tuningVersion}+admission`, knobs };
}

/** Demo dataset with every retrievable collection emptied, so the candidate set is exactly what a test seeds. */
function bareDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.contextSources = [];
  dataset.documents = [];
  dataset.documentRevisions = [];
  dataset.documentChunks = [];
  dataset.memories = [];
  dataset.facts = [];
  dataset.worklogEntries = [];
  dataset.receipts = [];
  dataset.compactionArtifacts = [];
  dataset.integrations = [];
  dataset.mcpConnections = [];
  dataset.hookEvents = [];
  dataset.scratchpadNotes = [];
  dataset.skills = [];
  dataset.skillImprovements = [];
  dataset.tools = [];
  dataset.resourceVersions = [];
  return dataset;
}

function addMemory(
  dataset: HubDataset,
  id: string,
  content: string,
  extra: { supersedes?: string[]; projectId?: string } = {}
): void {
  dataset.memories.push({
    id,
    workspaceId: WORKSPACE_ID,
    projectId: extra.projectId ?? PROJECT_ID,
    scope: "project",
    namespace: "admission-gates",
    subject: id,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString(),
    ...(extra.supersedes ? { supersedes: extra.supersedes } : {})
  });
}

/** Minimal document + current revision + one chunk per content entry, so chunk metadata is test-controlled. */
function addDocument(
  dataset: HubDataset,
  id: string,
  content: string,
  chunkMetadata?: Record<string, unknown>
): void {
  const revisionId = `${id}_rev`;
  dataset.documents.push({
    id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    sourceUri: `test://admission/${id}`,
    path: `admission/${id}.md`,
    title: id,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash: `hash_${id}`,
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    lastIndexedAt: NOW.toISOString()
  });
  dataset.documentRevisions.push({
    id: revisionId,
    documentId: id,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: `test://admission/${id}`,
    path: `admission/${id}.md`,
    title: id,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content,
    contentHash: `hash_${id}`,
    byteLength: content.length,
    createdAt: NOW.toISOString()
  });
  dataset.documentChunks.push({
    id: `${id}_chunk`,
    documentId: id,
    revisionId,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    chunkIndex: 0,
    content,
    contentHash: `hash_${id}_0`,
    tokenCount: 8,
    tokenizerName: "o200k_base",
    tokenizerLibrary: "js-tiktoken",
    tokenizerLibraryVersion: "1.0.0",
    chunkerVersion: "test-1",
    embeddingModel: "test-embed",
    embeddingDimensions: 8,
    scopePath: `docs/${id}`,
    semanticPath: id,
    createdAt: NOW.toISOString(),
    ...(chunkMetadata ? { metadata: chunkMetadata } : {})
  });
}

const BASE_INPUT = {
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  actorId: "agent_codex",
  surface: "codex" as const,
  budget: { tier: "custom" as const, maxItems: 6, maxTokens: 20_000, perSourceSoftCap: 1 },
  forceRefresh: true
};

function admissionSelection(metadata: Record<string, unknown> | undefined): {
  requirePositiveEvidence: boolean;
  explicitSupersessionDrop: boolean;
  zeroEvidenceRejectedCount: number;
  explicitlySupersededRejectedCount: number;
  drops: Array<{ sourceId: string; sourceKind: string; dropReason: string }>;
} | undefined {
  return metadata?.admissionSelection as never;
}

/** Three same-source memories with no query overlap, scored by an injected cosine per source id. */
async function evidenceRun(
  scores: Record<string, number>,
  resolvedTuning: HubTuning,
  input: Partial<ContextBundleInput> = {}
) {
  const dataset = bareDataset();
  for (const id of ["needle", "middle", "tail"]) addMemory(dataset, id, "unrelated payload");
  const collector = createBufferingBenchTraceCollector({ idFactory: () => "trace_admission" });
  const result = await retrieveForContextWithVectors(
    dataset,
    { ...BASE_INPUT, task: "unseenquery", ...input, tuning: resolvedTuning },
    async () => (record) => scores[record.sourceId],
    NOW,
    collector
  );
  const trace = collector.drain()[0];
  if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing retrieval trace");
  return { dataset, result, candidates: new Map(trace.payload.candidates.map((item) => [item.sourceId, item])) };
}

describe("retrieval.requirePositiveEvidenceEnabled admission gate", () => {
  it("pins the incumbent defect while dark: a zero-evidence record is admitted on rank position alone", async () => {
    const { result, candidates } = await evidenceRun({ needle: 0.4, middle: 0, tail: 0 }, DEFAULT_TUNING);

    expect(result.items.map((item) => item.sourceId)).toEqual(["needle", "middle", "tail"]);
    const middle = candidates.get("middle");
    expect(middle).toMatchObject({ selected: true, lexicalScore: 0, semanticScore: 0 });
    // The defect itself: no evidence in either arm, yet RRF over rank positions still pays it.
    expect(middle?.fusedScore).toBeGreaterThan(0);
    expect(result.receipt.metadata).not.toHaveProperty("admissionSelection");
  });

  it("rejects zero-evidence candidates before the budget walk when enabled", async () => {
    const { result, candidates } = await evidenceRun(
      { needle: 0.4, middle: 0, tail: 0 },
      tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 })
    );

    expect(result.items.map((item) => item.sourceId)).toEqual(["needle"]);
    expect(candidates.get("middle")).toMatchObject({
      selected: false,
      dropReason: "zero-evidence",
      rejectReason: "zero-evidence"
    });
    expect(candidates.get("tail")).toMatchObject({ selected: false, rejectReason: "zero-evidence" });
    expect(candidates.get("needle")?.selected).toBe(true);
    expect(admissionSelection(result.receipt.metadata)).toMatchObject({
      requirePositiveEvidence: true,
      explicitSupersessionDrop: false,
      zeroEvidenceRejectedCount: 2,
      explicitlySupersededRejectedCount: 0
    });
    expect(admissionSelection(result.receipt.metadata)?.drops).toEqual([
      { sourceId: "middle", sourceKind: "memories", dropReason: "zero-evidence" },
      { sourceId: "tail", sourceKind: "memories", dropReason: "zero-evidence" }
    ]);
  });

  it("admits a lexical-only candidate — one arm of evidence is enough", async () => {
    const dataset = bareDataset();
    addMemory(dataset, "lexical_only", "unseenquery lives here");
    addMemory(dataset, "silent", "unrelated payload");
    const result = await retrieveForContextWithVectors(
      dataset,
      {
        ...BASE_INPUT,
        task: "unseenquery",
        tuning: tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 })
      },
      async () => () => 0,
      NOW
    );

    expect(result.items.map((item) => item.sourceId)).toEqual(["lexical_only"]);
  });

  it("never rejects an exact-anchor match — naming the resource is evidence even at zero cosine", async () => {
    const anchor = "0b7e4a52-9c1d-4f6e-8a3b-2d5c7e9f1a4b";
    const dataset = bareDataset();
    addMemory(dataset, "anchored", `decision ${anchor} pins the settlement lane`);
    addMemory(dataset, "silent", "unrelated payload");
    const result = await retrieveForContextWithVectors(
      dataset,
      {
        ...BASE_INPUT,
        task: `verify decision ${anchor}`,
        tuning: tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 })
      },
      async () => () => 0,
      NOW
    );

    expect(result.items.map((item) => item.sourceId)).toContain("anchored");
    expect(result.items.map((item) => item.sourceId)).not.toContain("silent");
  });

  it("abstains rather than filling the frame when every candidate is zero-evidence", async () => {
    const { result } = await evidenceRun(
      { needle: 0, middle: 0, tail: 0 },
      tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 })
    );

    expect(result.items).toEqual(ABSTENTION_LINE_ITEMS);
    expect(result.summary.abstained).toBe(true);
    expect(admissionSelection(result.receipt.metadata)?.zeroEvidenceRejectedCount).toBe(3);
  });

  it("is byte-identical to the incumbent while explicitly off", async () => {
    const scores = { needle: 0.4, middle: 0, tail: 0 };
    const incumbent = await evidenceRun(scores, DEFAULT_TUNING);
    const explicitOff = await evidenceRun(scores, tuning({
      "retrieval.requirePositiveEvidenceEnabled": 0,
      "retrieval.explicitSupersessionDropEnabled": 0
    }));

    expect(explicitOff.result.items).toEqual(incumbent.result.items);
    expect(explicitOff.result.citations).toEqual(incumbent.result.citations);
    expect(explicitOff.result.summary).toEqual(incumbent.result.summary);
    expect(explicitOff.result.receipt.metadata).not.toHaveProperty("admissionSelection");
  });
});

describe("retrieval.explicitSupersessionDropEnabled admission gate", () => {
  function supersessionDataset(options: { supersederInScope?: boolean } = {}): HubDataset {
    const dataset = bareDataset();
    addMemory(dataset, "retired_addr", "settlement payout address is old-lane");
    addMemory(dataset, "current_addr", "settlement payout address is new-lane", {
      supersedes: ["retired_addr"],
      ...(options.supersederInScope === false ? { projectId: "proj_other" } : {})
    });
    addMemory(dataset, "unrelated_note", "settlement runbook overview");
    return dataset;
  }

  function supersessionRun(dataset: HubDataset, resolvedTuning: HubTuning) {
    return retrieveForContext(
      dataset,
      { ...BASE_INPUT, task: "settlement payout address", tuning: resolvedTuning },
      NOW
    );
  }

  it("keeps an explicitly retired record in the frame while dark", () => {
    const result = supersessionRun(supersessionDataset(), DEFAULT_TUNING);

    expect(result.items.map((item) => item.sourceId)).toContain("retired_addr");
    expect(result.receipt.metadata).not.toHaveProperty("admissionSelection");
  });

  it("drops the retired record when its live superseder is in the candidate set", () => {
    const result = supersessionRun(
      supersessionDataset(),
      tuning({ "retrieval.explicitSupersessionDropEnabled": 1 })
    );
    const ids = result.items.map((item) => item.sourceId);

    expect(ids).not.toContain("retired_addr");
    expect(ids).toContain("current_addr");
    expect(result.summary.selectionRejectedRelevantCount).toBeGreaterThan(0);
    expect(result.summary.droppedRelevantCount).toBe(
      (result.summary.budgetDroppedRelevantCount ?? 0) + (result.summary.selectionRejectedRelevantCount ?? 0)
    );
    expect(admissionSelection(result.receipt.metadata)).toMatchObject({
      requirePositiveEvidence: false,
      explicitSupersessionDrop: true,
      explicitlySupersededRejectedCount: 1,
      zeroEvidenceRejectedCount: 0,
      drops: [{ sourceId: "retired_addr", sourceKind: "memories", dropReason: "explicitly-superseded" }]
    });
  });

  it("keeps the retired record when the superseder is out of scope — no present superseder, no drop", () => {
    const result = supersessionRun(
      supersessionDataset({ supersederInScope: false }),
      tuning({ "retrieval.explicitSupersessionDropEnabled": 1 })
    );

    expect(result.items.map((item) => item.sourceId)).toContain("retired_addr");
    expect(admissionSelection(result.receipt.metadata)?.explicitlySupersededRejectedCount).toBe(0);
  });

  it("honors the reverse supersededBy edge only when the named superseder is a candidate", () => {
    const present = bareDataset();
    addDocument(present, "doc_new", "settlement payout runbook current lane");
    addDocument(present, "doc_old", "settlement payout runbook retired lane", { supersededBy: "doc_new" });
    const dangling = bareDataset();
    addDocument(dangling, "doc_old", "settlement payout runbook retired lane", { supersededBy: "doc_absent" });

    const resolvedTuning = tuning({ "retrieval.explicitSupersessionDropEnabled": 1 });
    const withSuperseder = supersessionRun(present, resolvedTuning);
    const withoutSuperseder = supersessionRun(dangling, resolvedTuning);

    expect(withSuperseder.items.map((item) => item.sourceId)).not.toContain("doc_old_chunk");
    expect(withSuperseder.items.map((item) => item.sourceId)).toContain("doc_new_chunk");
    expect(admissionSelection(withSuperseder.receipt.metadata)?.drops).toEqual([
      { sourceId: "doc_old_chunk", sourceKind: "docs", dropReason: "explicitly-superseded" }
    ]);
    expect(withoutSuperseder.items.map((item) => item.sourceId)).toContain("doc_old_chunk");
    expect(admissionSelection(withoutSuperseder.receipt.metadata)?.explicitlySupersededRejectedCount).toBe(0);
  });

  it("never lets a record retire itself through its own resource id", () => {
    const dataset = bareDataset();
    addDocument(dataset, "doc_self", "settlement payout self reference", { supersededBy: "doc_self" });
    const result = supersessionRun(dataset, tuning({ "retrieval.explicitSupersessionDropEnabled": 1 }));

    expect(result.items.map((item) => item.sourceId)).toContain("doc_self_chunk");
    expect(admissionSelection(result.receipt.metadata)?.explicitlySupersededRejectedCount).toBe(0);
  });

  it("withholds both sides of a mutual supersession — an explicit two-way conflict has no current side", () => {
    const dataset = bareDataset();
    addMemory(dataset, "claim_a", "settlement payout address is lane-a", { supersedes: ["claim_b"] });
    addMemory(dataset, "claim_b", "settlement payout address is lane-b", { supersedes: ["claim_a"] });
    const result = supersessionRun(dataset, tuning({ "retrieval.explicitSupersessionDropEnabled": 1 }));

    expect(result.items).toEqual([]);
    expect(result.summary.abstained).toBe(true);
    expect(admissionSelection(result.receipt.metadata)?.explicitlySupersededRejectedCount).toBe(2);
  });

  it("is byte-identical to the incumbent while explicitly off", () => {
    const incumbent = supersessionRun(supersessionDataset(), DEFAULT_TUNING);
    const explicitOff = supersessionRun(
      supersessionDataset(),
      tuning({ "retrieval.explicitSupersessionDropEnabled": 0 })
    );

    expect(explicitOff.items).toEqual(incumbent.items);
    expect(explicitOff.summary).toEqual(incumbent.summary);
    expect(explicitOff.receipt.metadata).not.toHaveProperty("admissionSelection");
  });

  it("keeps the two gates independent — neither knob performs the other's rejection", () => {
    const dataset = () => {
      const built = bareDataset();
      addMemory(built, "retired_addr", "settlement payout address is old-lane");
      addMemory(built, "current_addr", "settlement payout address is new-lane", { supersedes: ["retired_addr"] });
      addMemory(built, "zero_evidence", "quokka lithography");
      return built;
    };
    const evidenceOnly = supersessionRun(dataset(), tuning({ "retrieval.requirePositiveEvidenceEnabled": 1 }));
    const supersessionOnly = supersessionRun(dataset(), tuning({ "retrieval.explicitSupersessionDropEnabled": 1 }));

    expect(evidenceOnly.items.map((item) => item.sourceId)).toContain("retired_addr");
    expect(evidenceOnly.items.map((item) => item.sourceId)).not.toContain("zero_evidence");
    expect(supersessionOnly.items.map((item) => item.sourceId)).toContain("zero_evidence");
    expect(supersessionOnly.items.map((item) => item.sourceId)).not.toContain("retired_addr");
  });
});
