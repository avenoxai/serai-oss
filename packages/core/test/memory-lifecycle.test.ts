import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createMemoryDeletionTombstone,
  listHubMemories,
  searchHubMemories
} from "../src/memory.js";
import { buildSearchableRecords, clearRetrievalCache, retrieveForContext, retrieveForContextFromSqlRows, retrieveForContextWithVectors } from "../src/retrieval.js";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createResourceVersion, listResourceVersions } from "../src/versioning.js";
import type { MemoryRecord } from "../src/types.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import {
  cliDispatchHydrationOptions,
  hydrationSectionsForCliCommand
} from "../src/store/hydration.js";
import { InMemoryHubStore } from "../src/store.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const NOW = "2026-07-10T13:00:00.000Z";
const contextInput = {
  workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "codex" as const,
  task: "expiryprobe canonical memory", forceRefresh: true,
  budget: { tier: "custom" as const, maxItems: 20, maxTokens: 20_000 }
};

function expiryDataset(validity: Partial<MemoryRecord> = {}) {
  const dataset = createDemoDataset();
  dataset.memories = [{
    id: "expiryprobe_memory", workspaceId: WS, projectId: PROJECT, scope: "project",
    namespace: "expiryprobe", subject: "canonical memory", content: "expiryprobe canonical memory evidence",
    source: "human", confidence: 1, createdAt: "2026-07-10T12:00:00.000Z", ...validity
  }];
  dataset.facts = [];
  dataset.resourceVersions = [];
  return dataset;
}

describe("memory world-validity in context", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
  });
  afterEach(() => { vi.useRealTimers(); clearRetrievalCache(); });

  it.each([
    ["past", "2026-07-10T12:59:59.999Z", false],
    ["exactly now", NOW, false],
    ["future", "2026-07-10T13:00:00.001Z", true],
    ["missing", undefined, true],
    ["invalid", "not-a-date", true],
    ["empty", "", true],
    ["timezone at now", "2026-07-10T16:00:00+03:00", false],
    ["timezone in future", "2026-07-10T08:00:00.001-05:00", true]
  ])("aligns direct reads, candidates, bundles and frames for %s validUntil", (_label, validUntil, live) => {
    const dataset = expiryDataset({ validUntil });
    const expected = live ? ["expiryprobe_memory"] : [];
    expect(listHubMemories(dataset, contextInput).map(item => item.id)).toEqual(expected);
    expect(searchHubMemories(dataset, { ...contextInput, query: contextInput.task }).map(item => item.id)).toEqual(expected);
    expect(buildSearchableRecords(dataset, contextInput).filter(item => item.resourceKind === "memory").map(item => item.sourceId)).toEqual(expected);
    const bundle = buildContextBundle(dataset, contextInput);
    expect(bundle.memories.map(item => item.id)).toEqual(expected);
    expect(bundle.items.filter(item => item.sourceId === "expiryprobe_memory")).toHaveLength(Number(live));
    const frame = buildContextFrameFromBundle(bundle, { include: ["memories"], maxFrameTokens: 20_000 });
    expect(JSON.stringify(frame).includes("expiryprobe canonical memory evidence")).toBe(live);
  });

  it.each([
    { validAt: "2026-07-10T13:00:00.001Z" },
    { invalidAt: NOW },
    { invalidAt: "2026-07-10T12:59:59.999Z" }
  ])("keeps existing temporal gates with a future expiry: %j", validity => {
    const dataset = expiryDataset({ ...validity, validUntil: "2026-07-11T13:00:00Z" });
    expect(buildSearchableRecords(dataset, contextInput).filter(item => item.resourceKind === "memory")).toEqual([]);
    expect(buildContextBundle(dataset, contextInput).memories).toEqual([]);
  });

  it.each(["boot", "reanchor"] as const)("excludes expired evidence from %s session context", framePurpose => {
    const bundle = buildContextBundle(expiryDataset({ validUntil: NOW }), { ...contextInput, framePurpose });
    const frame = buildContextFrameFromBundle(bundle, { framePurpose, include: ["memories"] });
    expect(bundle.memories).toEqual([]);
    expect(JSON.stringify(frame)).not.toContain("expiryprobe canonical memory evidence");
  });

  it("rechecks expiry before serving a retrieval cache hit", () => {
    const dataset = expiryDataset({ validUntil: "2026-07-10T13:00:01Z" });
    const input = { ...contextInput, forceRefresh: false };
    expect(retrieveForContext(dataset, input).items.some(item => item.sourceId === "expiryprobe_memory")).toBe(true);
    expect(retrieveForContext(dataset, input).receipt.cacheStatus).toBe("hit");
    vi.setSystemTime(new Date("2026-07-10T13:00:01Z"));
    expect(retrieveForContext(dataset, input).items.some(item => item.sourceId === "expiryprobe_memory")).toBe(false);
  });

  it("rejects expired SQL hits even when old embedding metadata omits expiry", () => {
    const dataset = expiryDataset({ validUntil: NOW });
    const row = {
      id: "embedding_expiryprobe", source_metadata: { retrievalRecordId: "retr_memory_expiryprobe_memory" },
      exact_score: 1, lexical_score: 1, semantic_score: 1, fused_relevance: 1, has_exact_anchor: true
    };
    expect(retrieveForContextFromSqlRows(dataset, contextInput, [row]).items).toEqual([]);
    dataset.memories[0]!.validUntil = "2026-07-11T13:00:00Z";
    expect(retrieveForContextFromSqlRows(dataset, contextInput, [row]).items.map(item => item.sourceId)).toEqual(["expiryprobe_memory"]);
  });

  it("rejects expired memories from the local vector arm", async () => {
    const dataset = expiryDataset({ validUntil: NOW });
    const scorer = async () => () => 1;
    expect((await retrieveForContextWithVectors(dataset, contextInput, scorer)).items.some(item => item.sourceId === "expiryprobe_memory")).toBe(false);
    dataset.memories[0]!.validUntil = "2026-07-11T13:00:00Z";
    expect((await retrieveForContextWithVectors(dataset, contextInput, scorer)).items.some(item => item.sourceId === "expiryprobe_memory")).toBe(true);
  });

  it.each([
    { actorId: undefined }, { projectId: undefined }, { projectId: "other_project" }, { workspaceId: "other_workspace" }
  ])("keeps scope and audience gates for unexpired memories: %j", input => {
    expect(buildSearchableRecords(expiryDataset({ validUntil: "2026-07-11T13:00:00Z" }), { ...contextInput, ...input })
      .filter(item => item.resourceKind === "memory")).toEqual([]);
  });

  it.each([
    [NOW, NOW],
    [NOW, undefined],
    ["2026-07-11T13:00:00Z", NOW],
    [undefined, NOW]
  ])("withholds expired memory versions while retaining explicit history (row %s, snapshot %s)", (validUntil, snapshotExpiry) => {
    const dataset = expiryDataset({ validUntil });
    const memory = dataset.memories[0]!;
    const { version } = createResourceVersion({
      dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      resourceKind: "memory", resourceId: memory.id, resourceName: memory.subject,
      snapshot: { ...memory, validUntil: snapshotExpiry }, changeSummary: "expiryprobe canonical memory history"
    });
    dataset.resourceVersions.push(version);
    expect(buildSearchableRecords(dataset, contextInput).some(item => item.sourceId === version.id)).toBe(false);
    expect(buildSearchableRecords(dataset, contextInput).some(item => item.sourceId === memory.id)).toBe(validUntil !== NOW);
    expect(buildContextBundle(dataset, contextInput).versionLedger.latestVersions).toEqual([]);
    expect(listResourceVersions(dataset, WS, PROJECT, { resourceKind: "memory", resourceId: memory.id })).toEqual([version]);
    expect(dataset.memories).toEqual([memory]);
  });
});

function recordMemory(store: InMemoryHubStore, subject: string, content: string) {
  return store.recordMemory({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    namespace: "dogfood",
    subject,
    content
  }).memory;
}

describe("hub memory lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T13:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds a seconds-old exact marker in hub search and context retrieval", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const store = new InMemoryHubStore(dataset);
    const memory = recordMemory(store, "dfm1 recall probe", "the dfm1 probe phrase is quorum-sampler-echo-42");

    const search = searchHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      query: "quorum-sampler-echo-42 probe phrase"
    });
    expect(search).toEqual([
      expect.objectContaining({
        id: memory.id,
        namespace: "dogfood",
        subject: "dfm1 recall probe",
        score: expect.any(Number),
        provenance: expect.objectContaining({ createdAt: "2026-07-10T13:00:00.000Z" })
      })
    ]);

    const context = retrieveForContext(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskHint: "quorum-sampler-echo-42 probe phrase",
      forceRefresh: true
    });
    expect(context.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "memories", sourceId: memory.id })
    ]));
  });

  it("uses an available semantic scorer for paraphrase-like matches", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const store = new InMemoryHubStore(dataset);
    const memory = recordMemory(store, "preferred release ritual", "Verify the live commit after deploying.");

    const hits = searchHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      query: "production rollout validation",
      semanticScore: ({ memory: candidate }) => candidate.id === memory.id ? 0.91 : undefined
    });

    expect(hits).toEqual([
      expect.objectContaining({ id: memory.id, score: 0.91, match: "semantic" })
    ]);
  });

  it("lists live memories newest-first and keeps a seat-private write visible to its writer", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const store = new InMemoryHubStore(dataset);
    const first = recordMemory(store, "first", "alpha marker");
    vi.advanceTimersByTime(1_000);
    const second = recordMemory(store, "second", "beta marker");

    const listed = listHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    });

    expect(listed.map((item) => item.id)).toEqual([second.id, first.id]);
    expect(searchHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      query: "beta marker"
    })[0]?.id).toBe(second.id);
    expect(searchHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      query: "beta marker"
    })).toEqual([]);
  });

  it("deletes by appending a tombstone that supersedes the target", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const store = new InMemoryHubStore(dataset);
    const memory = recordMemory(store, "temporary choice", "Use the cobalt deployment path.");
    vi.advanceTimersByTime(1_000);

    const tombstone = createMemoryDeletionTombstone(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      memoryId: memory.id,
      reason: "decision was reversed"
    });
    store.appendMemory(tombstone);

    expect(tombstone.invalidAt).toBe(tombstone.createdAt);
    expect(tombstone.supersedes).toEqual([memory.id]);
    expect(store.snapshot().memories.find((item) => item.id === memory.id)?.invalidAt).toBe(tombstone.createdAt);
    expect(listHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    })).toEqual([]);
    expect(searchHubMemories(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      query: "cobalt deployment"
    })).toEqual([]);
    expect(() => createMemoryDeletionTombstone(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      memoryId: memory.id
    })).toThrow(/already deleted/i);
  });

  it("executes governed record/delete mutations and reports the landing scope", async () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const store = new InMemoryHubStore(dataset);
    const tool = store.snapshot().tools.find((item) => item.name === "hub.record_memory");
    expect(tool).toBeDefined();

    const sourceReceiptId = dataset.receipts.find((receipt) => receipt.status === "executed")!.id;
    const addProposal = {
      operation: "ADD" as const,
      candidate: {
        namespace: "dogfood",
        subject: "governed lifecycle",
        content: "governed marker content",
        source: "agent" as const,
        confidence: 0.9,
        audience: { audience: "seat-private" as const, seatOwnerId: "user_avenox" }
      },
      priors: [],
      sourceReceiptIds: [sourceReceiptId],
      rationale: "Exercise governed atomic lifecycle."
    };
    store.appendToolInvocationOutboxRecord({
      id: "memory-add-invocation",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      toolName: "hub.record_memory",
      provider: "native",
      inputHash: sha256(addProposal),
      inputPayload: addProposal,
      idempotent: true,
      finalReceiptId: "memory-add-final",
      providerIdempotencyKey: "memory-add-key",
      state: "pending_effect",
      attemptCount: 1,
      createdAt: "2026-07-10T13:00:00.000Z",
      updatedAt: "2026-07-10T13:00:00.000Z"
    });
    const recorded = await executeGovernedTool({
      dataset: store.snapshot(),
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      tool: tool!,
      invocationId: "memory-add-invocation",
      finalReceiptId: "memory-add-final",
      inputHash: sha256(addProposal),
      idempotencyKey: "memory-add-key",
      toolInput: addProposal,
      executorBackend: "direct"
    });
    expect(recorded).toEqual(expect.objectContaining({
      outcome: "executed",
      output: expect.objectContaining({
        accepted: true,
        landing: expect.stringMatching(/^hub store; atomic: true; visibility: /)
      })
    }));
    const memoryId = (recorded.output as { result: { memory: { id: string } } }).result.memory.id;

    const deleteProposal = {
      operation: "DELETE" as const,
      priors: [{ id: memoryId, expectedRevision: 1, relation: "supersedes" as const }],
      sourceReceiptIds: [sourceReceiptId],
      rationale: "Exercise revision-checked tombstone."
    };
    store.appendToolInvocationOutboxRecord({
      id: "memory-delete-invocation",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      toolName: "hub.record_memory",
      provider: "native",
      inputHash: sha256(deleteProposal),
      inputPayload: deleteProposal,
      idempotent: true,
      finalReceiptId: "memory-delete-final",
      providerIdempotencyKey: "memory-delete-key",
      state: "pending_effect",
      attemptCount: 1,
      createdAt: "2026-07-10T13:00:00.000Z",
      updatedAt: "2026-07-10T13:00:00.000Z"
    });
    const deleted = await executeGovernedTool({
      dataset: store.snapshot(),
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      tool: tool!,
      invocationId: "memory-delete-invocation",
      finalReceiptId: "memory-delete-final",
      inputHash: sha256(deleteProposal),
      idempotencyKey: "memory-delete-key",
      toolInput: deleteProposal,
      executorBackend: "direct"
    });
    expect(deleted).toEqual(expect.objectContaining({
      outcome: "executed",
      output: expect.objectContaining({
        accepted: true,
        result: expect.objectContaining({
          status: "applied",
          operation: "DELETE",
          retired: [{ id: memoryId, revision: 2 }]
        })
      })
    }));
  });

  it("rejects unknown delete targets with a clear error", () => {
    expect(() => createMemoryDeletionTombstone(createDemoDataset(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      memoryId: "missing-memory"
    })).toThrow(/missing-memory.*not found in the hub store/i);
  });

  it("assigns explicit lean diets and kernel-only hard requirements to every nested verb", () => {
    expect(hydrationSectionsForCliCommand("memory:search")).toEqual([
      "kernel", "memory", "retrieval", "resourceAudience"
    ]);
    expect(hydrationSectionsForCliCommand("memory:list")).toEqual([
      "kernel", "memory", "resourceAudience"
    ]);
    expect(hydrationSectionsForCliCommand("memory:record")).toEqual(expect.arrayContaining([
      "kernel", "memory", "capabilities", "approvals", "resourceAudience"
    ]));
    expect(hydrationSectionsForCliCommand("memory:delete")).toEqual(expect.arrayContaining([
      "kernel", "memory", "capabilities", "approvals", "resourceAudience"
    ]));
    for (const command of ["memory:record", "memory:search", "memory:list", "memory:delete"]) {
      expect(cliDispatchHydrationOptions(command).requiredSections).toEqual(["kernel"]);
    }
  });
});
