import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyContextExposurePatch,
  markContextCitationUse,
  markRendered,
  recordContextCitationUse,
  recordContextExposureOutcome,
  recordContextExposures,
  summarizeContextExposures,
  type ContextExposureItemRef,
  type ContextExposureRepository
} from "../src/context/exposure.js";
import {
  persistContextArtifacts,
  persistRenderedContextArtifacts
} from "../src/context/bundle.js";
import { createDemoDataset } from "../src/fixtures.js";
import { compileContextFrameForHost } from "../src/host-integration.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { withWriteDispatchContext } from "../src/supabase/context.js";
import {
  markSchemaCapability,
  resetSchemaCapabilities
} from "../src/supabase/schema-capabilities.js";
import type { HubDataset, RetrievalItem, RetrievalReceipt } from "../src/types.js";

const NOW = "2026-07-16T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
const RECEIPT_ID = "retrieval_context_v4";
const MEMORY: ContextExposureItemRef = { sourceKind: "memories", sourceId: "memory_a" };
const DOC: ContextExposureItemRef = { sourceKind: "docs", sourceId: "document_a" };
const SKILL: ContextExposureItemRef = { sourceKind: "skills", sourceId: "skill_a" };
const TOOL: ContextExposureItemRef = { sourceKind: "tools", sourceId: "tool_a" };
const MEMORY_CITATION = "citation_memory_a";
const DOC_CITATION = "citation_document_a";
const SKILL_CITATION = "citation_skill_a";
const USED_AT = "2026-07-16T12:05:00.000Z";
const USED_AT_CAPABILITY = "context_exposures.used_at";

function retrievalReceipt(id = RECEIPT_ID): RetrievalReceipt {
  return {
    id,
    ...SCOPE,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    query: "context v4",
    budget: {
      tier: "custom",
      maxTokens: 1_000,
      maxItems: 4,
      perSourceSoftCap: 1,
      budgetMode: "content"
    },
    itemIds: ["item_memory", "item_doc", "item_skill"],
    citationIds: [],
    truncated: false,
    cacheStatus: "miss",
    sourceCounts: { memories: 1, docs: 1, skills: 1, tools: 1 },
    createdAt: NOW
  };
}

function retrievalItem(
  sourceKind: RetrievalItem["sourceKind"],
  sourceId: string,
  citationId: string,
  score: number
): RetrievalItem {
  return {
    id: `item_${sourceId}`,
    ...SCOPE,
    scope: "project",
    sourceKind,
    sourceId,
    title: sourceId,
    content: `${sourceId} content`,
    score,
    tokenCount: 4,
    citationId,
    scopePath: `${sourceKind}/${sourceId}`,
    semanticPath: sourceId,
    redactedForEmbedding: false
  };
}

function seed(): HubDataset {
  const dataset = createEmptyDataset();
  dataset.retrievalReceipts.push(retrievalReceipt());
  return dataset;
}

function writeDecision(store: ContextExposureRepository) {
  return recordContextExposures(store, {
    ...SCOPE,
    sessionId: "session_a",
    retrievalReceipt: retrievalReceipt(),
    recordedAt: NOW,
    candidates: [
      { itemRef: MEMORY, rank: 1, score: 0.9, selected: true },
      { itemRef: DOC, rank: 2, score: 0.8, selected: true },
      { itemRef: SKILL, rank: 4, score: 0.7, selected: true },
      { itemRef: TOOL, rank: 11, score: 0.2, selected: false, dropReason: "budget" }
    ]
  });
}

function citationReceipt() {
  const items = [
    { citationId: MEMORY_CITATION, sourceKind: MEMORY.sourceKind, sourceId: MEMORY.sourceId },
    { citationId: DOC_CITATION, sourceKind: DOC.sourceKind, sourceId: DOC.sourceId },
    { citationId: SKILL_CITATION, sourceKind: SKILL.sourceKind, sourceId: SKILL.sourceId }
  ];
  return {
    ...retrievalReceipt(),
    citationIds: items.map((item) => item.citationId),
    metadata: { items }
  };
}

function completeDecision(store: ContextExposureRepository): void {
  writeDecision(store);
  applyContextExposurePatch(store, markRendered(RECEIPT_ID, [MEMORY, DOC, SKILL]));
  applyContextExposurePatch(store, markContextCitationUse(RECEIPT_ID, [MEMORY], USED_AT));
  recordContextExposureOutcome(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [MEMORY], outcome: "helped" });
  recordContextExposureOutcome(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [DOC], outcome: "ignored" });
  recordContextExposureOutcome(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [SKILL], outcome: "unknown" });
}

interface SupabaseHarness {
  dataset: HubDataset;
  store: SupabaseHubStore;
  client: SupabaseClient;
  batches: Array<Array<Record<string, unknown>>>;
  updates: Array<{ values: Record<string, unknown>; filters: Array<[string, unknown]> }>;
  drain(): Promise<void>;
}

/**
 * The real store queue and flush against the existing scripted PostgREST transport pattern. `updateError` / `upsertError` return
 * the error object PostgREST would produce for a given payload, which is how the pre-apply schema
 * (PGRST204 on `used_at`) is reproduced without a live database.
 */
function supabaseHarness(options: {
  dataset?: HubDataset;
  upsertError?: (rows: Array<Record<string, unknown>>) => { code?: string; message: string } | undefined;
  updateError?: (values: Record<string, unknown>) => { code?: string; message: string } | undefined;
} = {}): SupabaseHarness {
  const dataset = options.dataset ?? seed();
  const batches: Array<Array<Record<string, unknown>>> = [];
  const updates: Array<{ values: Record<string, unknown>; filters: Array<[string, unknown]> }> = [];
  const client = {
    from: (table: string) => ({
      select: () => {
        expect(["workspaces", "projects"]).toContain(table);
        const query = {
          eq: () => query,
          order: () => query,
          limit: () => query,
          abortSignal: () => query,
          maybeSingle: async () => ({
            data: {
              id: table === "workspaces" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
              owner_id: "33333333-3333-4333-8333-333333333333"
            },
            error: null
          })
        };
        return query;
      },
      upsert: (input: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === "retrieval_receipts") {
          expect(Array.isArray(input)).toBe(false);
          return { select: () => ({ single: async () => ({ data: input, error: null }) }) };
        }
        expect(table).toBe("context_exposures");
        expect(Array.isArray(input)).toBe(true);
        const rows = input as Array<Record<string, unknown>>;
        batches.push(rows);
        return Promise.resolve({ error: options.upsertError?.(rows) ?? null });
      },
      update: (values: Record<string, unknown>) => {
        const filters: Array<[string, unknown]> = [];
        const query = {
          eq(field: string, value: unknown) {
            expect(table).toBe("context_exposures");
            filters.push([field, value]);
            return query;
          },
          async select() {
            updates.push({ values, filters });
            const error = options.updateError?.(values);
            return error
              ? { data: null, error }
              : { data: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }], error: null };
          }
        };
        return query;
      }
    })
  } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
  return {
    get dataset() { return store.snapshot(); },
    batches,
    updates,
    store,
    client: withWriteDispatchContext(client),
    async drain() { await store.flush(); }
  };
}

const directories: string[] = [];
const sqliteStores: SqliteHubStore[] = [];

beforeEach(() => {
  // The probe cache is process-lifetime by design; reset it so no case inherits another's verdict.
  resetSchemaCapabilities();
});

afterEach(() => {
  resetSchemaCapabilities();
  vi.restoreAllMocks();
  for (const store of sqliteStores.splice(0)) {
    try {
      store.close();
    } catch {
      // A round-trip test can close before reopening the same file.
    }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("context exposure ledger", () => {
  // Regression: the ledger keys a row on (workspace, project, receiptId, itemRef) and refuses to
  // mutate its decision evidence, but the retrieval receipt id used to hash only
  // query/budget/now/itemIds — never the scores. Repeated boot reads at one frozen instant return
  // the same items in the same order while `persistContextArtifacts` appends skill-usage rows that
  // shift the ranking boosts, so a drifted score landed on an existing exposure identity and threw
  // straight out of `getContext` — reached live through the CLI and MCP context-frame paths, not
  // only under fake timers.
  it("mints a distinct receipt when repeated reads drift per-item decision evidence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const read = (sessionIntent?: string | null) =>
        store.getContext({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_claude_code",
          surface: "claude-code",
          framePurpose: "boot",
          task: "context",
          ...(sessionIntent === undefined ? {} : { sessionIntent })
        } as Parameters<typeof store.getContext>[0]);

      // (ii) None of these reads may throw. Before the fix the seventh call aborted `getContext`
      // with "already exists and cannot mutate its decision evidence".
      const decisions = [
        read("security review"),
        read("docs only"),
        read(),
        read(null),
        read(),
        read("restore me"),
        read(""),
        read()
      ].map((bundle) => ({
        receiptId: bundle.retrievalReceipt.id,
        evidence: bundle.items.map((item, index) => ({
          sourceKind: item.sourceKind,
          sourceId: item.sourceId,
          rank: index + 1,
          score: item.score
        }))
      }));
      const itemSequence = (decision: (typeof decisions)[number]) =>
        JSON.stringify(decision.evidence.map((item) => [item.sourceKind, item.sourceId]));

      // Guard the fixture itself: the bug needs two reads over the SAME items in the SAME order
      // whose scores drifted. If the demo corpus stops producing that pair, this test stops
      // proving anything and must be re-grounded rather than silently passing.
      const driftedPairs = decisions.flatMap((left, index) =>
        decisions.slice(index + 1).filter((right) =>
          itemSequence(left) === itemSequence(right) &&
          JSON.stringify(left.evidence) !== JSON.stringify(right.evidence)
        ).map((right) => [left, right] as const)
      );
      expect(driftedPairs.length).toBeGreaterThan(0);

      // (i) The drifted decision minted its own receipt instead of colliding on the existing one.
      for (const [left, right] of driftedPairs) expect(left.receiptId).not.toBe(right.receiptId);

      // Receipt identity is at least as discriminating as the evidence the ledger pins immutable:
      // a reused receipt id implies byte-identical decision evidence. The converse does not hold —
      // two different queries may legitimately score an identical slate and still be two decisions.
      const evidenceByReceipt = new Map<string, string>();
      for (const decision of decisions) {
        const serialized = JSON.stringify(decision.evidence);
        const seen = evidenceByReceipt.get(decision.receiptId);
        if (seen !== undefined) expect(serialized).toEqual(seen);
        evidenceByReceipt.set(decision.receiptId, serialized);
      }
      expect(evidenceByReceipt.size).toBeGreaterThanOrEqual(
        new Set(decisions.map((decision) => JSON.stringify(decision.evidence))).size
      );

      // (iii) Every decision keeps its own exposure rows carrying its own rank and score.
      const exposures = store.snapshot().contextExposures;
      for (const decision of decisions) {
        for (const item of decision.evidence) {
          expect(exposures).toContainEqual(expect.objectContaining({
            retrievalReceiptId: decision.receiptId,
            itemRef: { sourceKind: item.sourceKind, sourceId: item.sourceId },
            rank: item.rank,
            score: item.score,
            selected: true
          }));
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists served and exact rendered rows, then records receipt-bound citation use once", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const memory = retrievalItem("memories", "memory_live", "citation_memory_live", 0.9);
    const doc = retrievalItem("docs", "document_live", "citation_document_live", 0.8);
    const receipt = {
      ...retrievalReceipt("retrieval_live"),
      itemIds: [memory.id, doc.id],
      citationIds: [memory.citationId, doc.citationId],
      metadata: {
        items: [memory, doc].map((item) => ({
          citationId: item.citationId,
          sourceKind: item.sourceKind,
          sourceId: item.sourceId
        }))
      }
    };
    const artifacts = { retrievalReceipt: receipt, skillUsage: [], items: [memory, doc] };

    persistContextArtifacts(store, artifacts);
    expect(store.snapshot().contextExposures).toMatchObject([
      { retrievalReceiptId: receipt.id, itemRef: { sourceId: memory.sourceId }, rank: 1, selected: true, rendered: false },
      { retrievalReceiptId: receipt.id, itemRef: { sourceId: doc.sourceId }, rank: 2, selected: true, rendered: false }
    ]);

    persistRenderedContextArtifacts(store, artifacts, {
      retrieval: { items: [memory], citations: [] }
    });
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === memory.sourceId)?.rendered).toBe(true);
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === doc.sourceId)?.rendered).toBe(false);

    const first = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: receipt.id,
      citationIds: [memory.citationId, doc.citationId, "citation_missing"],
      usedAt: "2026-07-16T12:05:00.000Z"
    });
    expect(first).toMatchObject({
      status: "recorded",
      matchedCitationCount: 2,
      newlyRecordedCount: 1,
      usageIncrementCount: 1,
      skippedCitationIds: [doc.citationId, "citation_missing"]
    });
    const usedRow = () => store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === memory.sourceId);
    expect(usedRow()?.usedAt).toBe("2026-07-16T12:05:00.000Z");
    expect(usedRow()?.outcome).toBeUndefined();
    expect(store.snapshot().retrievalUsage).toMatchObject([
      { sourceKind: "memories", sourceId: memory.sourceId, useCount: 1 }
    ]);
    expect(() => persistContextArtifacts(store, artifacts)).not.toThrow();
    expect(usedRow()).toMatchObject({ rendered: true, usedAt: "2026-07-16T12:05:00.000Z" });
    expect(usedRow()?.outcome).toBeUndefined();

    const replay = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: receipt.id,
      citationIds: [memory.citationId],
      usedAt: "2026-07-16T12:06:00.000Z"
    });
    expect(replay).toMatchObject({ status: "already-recorded", newlyRecordedCount: 0, usageIncrementCount: 0 });
    expect(store.snapshot().retrievalUsage[0]?.useCount).toBe(1);
    expect(recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: "retrieval_other",
      citationIds: [memory.citationId],
      usedAt: "2026-07-16T12:07:00.000Z"
    }).status).toBe("receipt-not-found");
  });

  // Regression (gptpro-0916 W-37-10, Pro issue-37 §8/E28): citation use used to stamp
  // `outcome: "unknown"` into the write-once outcome slot, so the FIRST real verdict that arrived
  // afterwards hit the no-rewrite rule and threw. Wiring the citation sensor would therefore have
  // permanently foreclosed helped/misled for every exposure it touched. Use is now its own
  // `usedAt` marker: it proves the item was used, it is the aggregate-increment idempotency key,
  // and it leaves `outcome` free for an evidence-backed verdict.
  it("marks citation use without consuming the write-once outcome slot", () => {
    const dataset = createEmptyDataset();
    dataset.retrievalReceipts.push(citationReceipt());
    const store = new InMemoryHubStore(dataset);
    writeDecision(store);
    applyContextExposurePatch(store, markRendered(RECEIPT_ID, [MEMORY, DOC, SKILL]));
    const memoryRow = () => store.snapshot().contextExposures
      .find((row) => row.itemRef.sourceId === MEMORY.sourceId);

    const first = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: [MEMORY_CITATION],
      usedAt: USED_AT
    });
    expect(first).toMatchObject({
      status: "recorded",
      matchedCitationCount: 1,
      newlyRecordedCount: 1,
      usageIncrementCount: 1
    });
    // (a) use is recorded on its own field; the outcome slot stays empty.
    expect(memoryRow()?.usedAt).toBe(USED_AT);
    expect(memoryRow()?.outcome).toBeUndefined();

    // (c) a replayed citation use is a no-op: no second aggregate increment, first use wins.
    const replay = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: [MEMORY_CITATION],
      usedAt: "2026-07-16T12:06:00.000Z"
    });
    expect(replay).toMatchObject({
      status: "already-recorded",
      newlyRecordedCount: 0,
      usageIncrementCount: 0
    });
    expect(store.snapshot().retrievalUsage).toHaveLength(1);
    expect(store.snapshot().retrievalUsage[0]?.useCount).toBe(1);
    expect(memoryRow()?.usedAt).toBe(USED_AT);

    // (b) the first real verdict still lands, and is counted exactly once.
    recordContextExposureOutcome(store, {
      retrievalReceiptId: RECEIPT_ID,
      itemRefs: [MEMORY],
      outcome: "helped"
    });
    expect(memoryRow()).toMatchObject({ rendered: true, usedAt: USED_AT, outcome: "helped" });
    const totals = summarizeContextExposures(store.snapshot(), SCOPE).totals;
    expect(totals).toMatchObject({ helped: 1, unknown: 0, knownOutcomeCount: 1, outcomeCount: 1 });

    // (d) the write-once rule itself is untouched.
    expect(() => recordContextExposureOutcome(store, {
      retrievalReceiptId: RECEIPT_ID,
      itemRefs: [MEMORY],
      outcome: "misled"
    })).toThrow(/already has outcome helped and cannot be rewritten\.$/);
    expect(memoryRow()?.outcome).toBe("helped");
  });

  it("records citation use after a verdict, refuses unrendered use, and rejects a malformed timestamp", () => {
    const dataset = createEmptyDataset();
    dataset.retrievalReceipts.push(citationReceipt());
    const store = new InMemoryHubStore(dataset);
    writeDecision(store);
    applyContextExposurePatch(store, markRendered(RECEIPT_ID, [MEMORY, DOC]));
    // SKILL was selected but never rendered; TOOL was never selected at all.
    recordContextExposureOutcome(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [DOC], outcome: "ignored" });

    // A verdict does not close the use channel: usage is measured independently of valence.
    const afterVerdict = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: [DOC_CITATION],
      usedAt: USED_AT
    });
    expect(afterVerdict).toMatchObject({ status: "recorded", newlyRecordedCount: 1, usageIncrementCount: 1 });
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === DOC.sourceId))
      .toMatchObject({ usedAt: USED_AT, outcome: "ignored" });

    // An unrendered item can be cited by id but was never shown, so it records no use.
    const unrendered = recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: [SKILL_CITATION],
      usedAt: USED_AT
    });
    expect(unrendered).toMatchObject({
      status: "no-rendered-match",
      matchedCitationCount: 1,
      newlyRecordedCount: 0,
      usageIncrementCount: 0,
      skippedCitationIds: [SKILL_CITATION]
    });
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === SKILL.sourceId)?.usedAt)
      .toBeUndefined();
    expect(() => applyContextExposurePatch(store, markContextCitationUse(RECEIPT_ID, [SKILL], USED_AT)))
      .toThrow(/cannot record citation use until the item was rendered\.$/);

    expect(() => recordContextCitationUse(store, {
      ...SCOPE,
      retrievalReceiptId: RECEIPT_ID,
      citationIds: [MEMORY_CITATION],
      usedAt: "not-a-timestamp"
    })).toThrow(/Context exposure usedAt must be an ISO timestamp; got not-a-timestamp\.$/);
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === MEMORY.sourceId)?.usedAt)
      .toBeUndefined();
    expect(store.snapshot().retrievalUsage).toHaveLength(1);
  });

  it("refuses an empty patch and re-appends a used decision row without mutating it", () => {
    const dataset = createEmptyDataset();
    dataset.retrievalReceipts.push(citationReceipt());
    const store = new InMemoryHubStore(dataset);
    const offered = writeDecision(store);
    applyContextExposurePatch(store, markRendered(RECEIPT_ID, [MEMORY]));
    applyContextExposurePatch(store, markContextCitationUse(RECEIPT_ID, [MEMORY], USED_AT));

    expect(() => applyContextExposurePatch(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [MEMORY] }))
      .toThrow(/patch must mark rendered, mark citation use, or provide an outcome\.$/);

    // A producer replaying the same offer must not trip the immutable-evidence guard because the
    // stored row has since gained rendered/usedAt state the replay does not carry.
    expect(() => store.appendContextExposures(offered.map((record) => ({
      ...record,
      rendered: false,
      usedAt: undefined,
      outcome: undefined
    })))).not.toThrow();
    expect(store.snapshot().contextExposures.find((row) => row.itemRef.sourceId === MEMORY.sourceId))
      .toMatchObject({ rendered: true, usedAt: USED_AT });
  });

  it("summarizes an empty exposure ledger with finite zero counts and rates", () => {
    const summary = summarizeContextExposures(createEmptyDataset(), SCOPE);
    expect(summary).toEqual({
      evidenceClass: "outcome",
      scope: SCOPE,
      totals: {
        evidenceClass: "outcome",
        offered: 0,
        selected: 0,
        rendered: 0,
        outcomeCount: 0,
        knownOutcomeCount: 0,
        helped: 0,
        ignored: 0,
        misled: 0,
        unknown: 0,
        selectionRate: 0,
        renderCoverage: 0,
        outcomeCoverage: 0,
        conversionRate: 0
      },
      bySourceKind: [],
      byRankBucket: []
    });
    const { evidenceClass, ...countsAndRates } = summary.totals;
    expect(evidenceClass).toBe("outcome");
    for (const value of Object.values(countsAndRates)) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBe(0);
    }
  });

  it("records offered/selected/rendered/outcome stages and computes honest coverage", () => {
    const store = new InMemoryHubStore(seed());
    completeDecision(store);

    const rows = store.snapshot().contextExposures;
    expect(rows).toHaveLength(4);
    expect(rows.find((row) => row.itemRef.sourceId === MEMORY.sourceId)).toMatchObject({
      rank: 1,
      selected: true,
      rendered: true,
      outcome: "helped",
      retrievalReceiptId: RECEIPT_ID
    });
    expect(rows.find((row) => row.itemRef.sourceId === TOOL.sourceId)).toMatchObject({
      rank: 11,
      selected: false,
      rendered: false,
      dropReason: "budget"
    });
    const memoryRow = rows.find((row) => row.itemRef.sourceId === MEMORY.sourceId)!;
    expect(store.appendContextExposures([{ ...memoryRow, id: "alternate_backend_alias" }])[0]?.id).toBe(memoryRow.id);
    expect(store.snapshot().contextExposures).toHaveLength(4);

    expect(summarizeContextExposures(store.snapshot(), SCOPE)).toMatchObject({
      evidenceClass: "outcome",
      totals: {
        evidenceClass: "outcome",
        offered: 4,
        selected: 3,
        rendered: 3,
        outcomeCount: 3,
        knownOutcomeCount: 2,
        helped: 1,
        ignored: 1,
        misled: 0,
        unknown: 1,
        selectionRate: 0.75,
        renderCoverage: 1,
        outcomeCoverage: 1,
        conversionRate: 0.5
      },
      byRankBucket: [
        expect.objectContaining({ rankBucket: "1", offered: 1, conversionRate: 1 }),
        expect.objectContaining({ rankBucket: "2-3", offered: 1, conversionRate: 0 }),
        expect.objectContaining({ rankBucket: "4-10", offered: 1, knownOutcomeCount: 0 }),
        expect.objectContaining({ rankBucket: "11+", offered: 1, rendered: 0 })
      ]
    });
  });

  it("requires selected render state and receipt evidence before accepting outcomes", () => {
    const store = new InMemoryHubStore(seed());
    writeDecision(store);

    expect(() => recordContextExposureOutcome(store, {
      retrievalReceiptId: RECEIPT_ID,
      itemRefs: [MEMORY],
      outcome: "helped"
    })).toThrow(/cannot record an outcome until the item was rendered/);
    expect(() => applyContextExposurePatch(store, markRendered(RECEIPT_ID, [TOOL])))
      .toThrow(/cannot be rendered because it was not selected/);

    applyContextExposurePatch(store, markRendered(RECEIPT_ID, [MEMORY]));
    recordContextExposureOutcome(store, { retrievalReceiptId: RECEIPT_ID, itemRefs: [MEMORY], outcome: "helped" });
    expect(() => recordContextExposureOutcome(store, {
      retrievalReceiptId: RECEIPT_ID,
      itemRefs: [MEMORY],
      outcome: "misled"
    })).toThrow(/already has outcome helped and cannot be rewritten/);

    store.snapshot().retrievalReceipts.splice(0);
    expect(() => applyContextExposurePatch(store, markRendered(RECEIPT_ID, [DOC])))
      .toThrow(/retrieval receipt .* was not found; outcome evidence is required/);
  });

  it("replays the full write/patch/outcome path through JSONL", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-context-exposure-jsonl-"));
    directories.push(directory);
    const file = join(directory, "store.jsonl");
    completeDecision(new JsonlHubStore(seed(), file));

    const reopened = new JsonlHubStore(seed(), file);
    expect(reopened.snapshot().contextExposures).toHaveLength(4);
    expect(reopened.snapshot().contextExposures.find((row) => row.itemRef.sourceId === MEMORY.sourceId))
      .toMatchObject({ rendered: true, usedAt: USED_AT, outcome: "helped" });
    // Use is per-item evidence, not per-receipt: an unused sibling must replay without one.
    expect(reopened.snapshot().contextExposures.find((row) => row.itemRef.sourceId === DOC.sourceId)?.usedAt)
      .toBeUndefined();
  });

  it("round-trips the full write/patch/outcome path through SQLite", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-context-exposure-sqlite-"));
    directories.push(directory);
    const file = join(directory, "store.sqlite");
    const writer = new SqliteHubStore(seed(), file);
    sqliteStores.push(writer);
    completeDecision(writer);
    writer.close();
    sqliteStores.splice(sqliteStores.indexOf(writer), 1);

    const reopened = new SqliteHubStore(seed(), file);
    sqliteStores.push(reopened);
    expect(reopened.snapshot().contextExposures).toHaveLength(4);
    expect(reopened.snapshot().contextExposures.find((row) => row.itemRef.sourceId === DOC.sourceId))
      .toMatchObject({ rendered: true, outcome: "ignored" });
    expect(reopened.snapshot().contextExposures.find((row) => row.itemRef.sourceId === MEMORY.sourceId)?.usedAt)
      .toBe(USED_AT);
  });

  // The Supabase writer runs against whatever schema the operator has applied so far, so these
  // cases are about the PRE-APPLY window for 20260921000200, not only the happy path.
  describe("Supabase repository", () => {
    it("round-trips batched writes and monotonic patches", async () => {
      const harness = supabaseHarness();

      completeDecision(harness.store);
      await harness.drain();

      expect(harness.batches[0]).toHaveLength(4);
      // B2 (REV-L5): an unused exposure must carry NO `used_at` key at all. The previous
      // `used_at: null` pinned the live-breaking shape — before the migration is applied PostgREST
      // answers PGRST204 for any payload naming the column, and this insert is the context-frame
      // hot path enqueued WITHOUT `nonFatal`, so it poisons the next flush().
      expect(harness.batches[0]?.every((row) => !("used_at" in row))).toBe(true);
      expect(harness.updates.some((update) => update.values.used_at === USED_AT)).toBe(true);
      expect(harness.updates.some((update) => update.values.rendered === true && update.values.outcome === "helped")).toBe(true);
      // The monotonic patch never resends immutable decision evidence.
      for (const update of harness.updates) {
        expect(Object.keys(update.values).every((key) => ["rendered", "used_at", "outcome"].includes(key))).toBe(true);
      }
      // A patch that carries no use marker must not send the key as `undefined` either.
      for (const update of harness.updates) {
        if (!("used_at" in update.values)) continue;
        expect(update.values.used_at).toBe(USED_AT);
      }
    });

    it("flushes an unused insert batch against the pre-apply schema without a fatal pending failure", async () => {
      const harness = supabaseHarness({
        upsertError: (rows) => rows.some((row) => "used_at" in row)
          ? { code: "PGRST204", message: "Could not find the 'used_at' column of 'context_exposures' in the schema cache" }
          : undefined
      });
      writeDecision(harness.store);

      await expect(harness.store.flush()).resolves.toEqual({ writtenTables: ["context_exposures"] });
      await expect(harness.store.flush()).resolves.toEqual({ writtenTables: [] });
      expect(harness.batches).toHaveLength(1);
      expect(harness.batches[0]).toHaveLength(4);
      const keys = Object.keys(harness.batches[0]![0]!).sort();
      for (const row of harness.batches[0]!) {
        expect(row).not.toHaveProperty("used_at");
        expect(Object.keys(row).sort()).toEqual(keys);
      }
      expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).toBe("unknown");
    });

    it("builds a host context frame and persists its exposures before the used_at column exists", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOW));
      clearRetrievalCache();
      try {
        const dataset = createDemoDataset();
        // Keep this transport fixture about receipt/exposure persistence, with no skill-usage writes.
        dataset.skills = [];
        dataset.contextExposures = [];
        const absentColumn = () => ({
          code: "PGRST204",
          message: "Could not find the 'used_at' column of 'context_exposures' in the schema cache"
        });
        const harness = supabaseHarness({
          dataset,
          upsertError: (rows) => rows.some((row) => "used_at" in row) ? absentColumn() : undefined,
          updateError: (values) => "used_at" in values ? absentColumn() : undefined
        });
        const bundle = harness.store.getContext({
          ...SCOPE,
          actorId: "agent_codex",
          surface: "codex",
          task: "Serai context memory documents",
          framePurpose: "boot"
        });
        const { frame } = compileContextFrameForHost({ bundle, artifactStore: harness.store });
        expect(frame.version).toBe("context-frame.v1");
        expect(frame.retrieval.items.length).toBeGreaterThan(0);
        await expect(harness.drain()).resolves.toBeUndefined();
        await expect(harness.store.flush()).resolves.toEqual({ writtenTables: [] });

        const persisted = harness.batches.flat();
        expect(persisted.length).toBeGreaterThan(0);
        for (const item of frame.retrieval.items) {
          expect(persisted).toContainEqual(expect.objectContaining({
            source_kind: item.sourceKind,
            source_id: item.sourceId,
            selected: true
          }));
          expect(harness.dataset.contextExposures).toContainEqual(expect.objectContaining({
            itemRef: { sourceKind: item.sourceKind, sourceId: item.sourceId },
            rendered: true,
            selected: true
          }));
        }
        for (const row of persisted) expect(row).not.toHaveProperty("used_at");
        expect(harness.updates.length).toBeGreaterThan(0);
        for (const update of harness.updates) {
          expect(update.values).not.toHaveProperty("used_at");
          expect(update.values.rendered).toBe(true);
        }
        expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).toBe("unknown");
      } finally {
        vi.useRealTimers();
        clearRetrievalCache();
      }
    });

    it("keeps mixed used and unused insert payloads uniform without adding a null use marker", async () => {
      const records = writeDecision(new InMemoryHubStore(seed()));
      const harness = supabaseHarness();
      harness.store.appendContextExposures(records.map((record, index) => index === 0
        ? { ...record, rendered: true, usedAt: USED_AT }
        : record));
      await harness.drain();

      expect(harness.batches.flat()).toHaveLength(4);
      for (const batch of harness.batches) {
        const keys = Object.keys(batch[0]!).sort();
        for (const row of batch) {
          expect(Object.keys(row).sort()).toEqual(keys);
          if (row.source_id === MEMORY.sourceId) expect(row.used_at).toBe(USED_AT);
          else expect(row).not.toHaveProperty("used_at");
        }
      }
    });

    it("preserves fatal failures unrelated to the use column", async () => {
      const harness = supabaseHarness({
        upsertError: () => ({ code: "42501", message: "permission denied for table context_exposures" })
      });
      writeDecision(harness.store);
      await expect(harness.store.flush()).rejects.toThrow("permission denied for table context_exposures");
      expect(harness.batches).toHaveLength(1);
      expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).toBe("unknown");
    });

    it("never names used_at on an insert when the live schema lacks the column", async () => {
      const harness = supabaseHarness();
      markSchemaCapability(USED_AT_CAPABILITY, "absent", harness.client);
      expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).toBe("absent");

      writeDecision(harness.store);
      await harness.drain();

      expect(harness.batches).toHaveLength(1);
      expect(harness.batches[0]).toHaveLength(4);
      for (const row of harness.batches[0] ?? []) expect(Object.keys(row)).not.toContain("used_at");
    });

    it("names used_at only when a record carries one and the column exists", async () => {
      const harness = supabaseHarness();
      writeDecision(harness.store);
      applyContextExposurePatch(harness.store, markRendered(RECEIPT_ID, [MEMORY]));
      applyContextExposurePatch(harness.store, markContextCitationUse(RECEIPT_ID, [MEMORY], USED_AT));
      await harness.drain();

      // Offer-time rows are never "used", so the insert stays narrow even with the column present.
      for (const row of harness.batches[0] ?? []) expect(Object.keys(row)).not.toContain("used_at");
      const useUpdate = harness.updates.find((update) => "used_at" in update.values);
      expect(useUpdate?.values.used_at).toBe(USED_AT);
      expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).not.toBe("absent");
    });

    it("degrades a citation-use write to one warning instead of failing the flush", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      // Exactly what PostgREST answers before 20260921000200 is applied.
      const harness = supabaseHarness({
        updateError: (values) => "used_at" in values
          ? {
              code: "PGRST204",
              message: "Could not find the 'used_at' column of 'context_exposures' in the schema cache"
            }
          : undefined
      });

      writeDecision(harness.store);
      applyContextExposurePatch(harness.store, markRendered(RECEIPT_ID, [MEMORY]));
      applyContextExposurePatch(harness.store, markContextCitationUse(RECEIPT_ID, [MEMORY], USED_AT));
      recordContextExposureOutcome(harness.store, {
        retrievalReceiptId: RECEIPT_ID,
        itemRefs: [MEMORY],
        outcome: "helped"
      });
      // The whole point: the enqueued action must RESOLVE. An unhandled rejection here is a
      // poisoned `flush()` and a dead context frame on live Supabase.
      await expect(harness.drain()).resolves.toBeUndefined();

      expect(harness.store.getSchemaCompatibility().schemaCapabilities[USED_AT_CAPABILITY]?.presence).toBe("absent");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/context_exposures\.used_at/);
      expect(warn.mock.calls[0]?.[0]).toMatch(/20260921000200/);
      // Delivery and verdict evidence still land; only the use marker is dropped.
      const landed = harness.updates.filter((update) => !("used_at" in update.values));
      expect(landed.some((update) => update.values.rendered === true)).toBe(true);
      expect(landed.some((update) => update.values.outcome === "helped")).toBe(true);
      // The in-memory ledger keeps the use marker, and the verdict is NOT corrupted.
      const row = harness.dataset.contextExposures.find((candidate) => candidate.itemRef.sourceId === MEMORY.sourceId);
      expect(row).toMatchObject({ usedAt: USED_AT, outcome: "helped" });

      // The same client remembers absence: later use neither retries nor re-warns.
      const priorUpdates = harness.updates.length;
      applyContextExposurePatch(harness.store, markRendered(RECEIPT_ID, [DOC]));
      applyContextExposurePatch(harness.store, markContextCitationUse(RECEIPT_ID, [DOC], USED_AT));
      await harness.drain();
      expect(harness.updates.slice(priorUpdates).every((update) => !("used_at" in update.values))).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);

      // A separate client has separate schema evidence and still attempts its own wide shape.
      const later = supabaseHarness();
      writeDecision(later.store);
      applyContextExposurePatch(later.store, markRendered(RECEIPT_ID, [DOC]));
      applyContextExposurePatch(later.store, markContextCitationUse(RECEIPT_ID, [DOC], USED_AT));
      await later.drain();
      expect(later.updates.some((update) => "used_at" in update.values)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });
});

describe("JSONL context exposures catch up before a guarded write", () => {
  it("lets a stale writer patch and re-offer a decision a peer process recorded", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-exposure-two-writers-"));
    const filePath = join(dir, "events.jsonl");
    try {
      // Both stores open before either writes: `stale` only learns of the peer's decision rows
      // by catching up under the journal lock before its own guard runs.
      const stale = new JsonlHubStore(seed(), filePath);
      const peer = new JsonlHubStore(seed(), filePath);
      const offered = writeDecision(peer);

      // The exposure exists durably; a stale projection must not reject the patch as "not found".
      applyContextExposurePatch(stale, markRendered(RECEIPT_ID, [MEMORY]));
      // Re-offering the same decision resolves to the peer's rows instead of minting a second set.
      expect(writeDecision(stale).map((record) => record.id).sort())
        .toEqual(offered.map((record) => record.id).sort());
      // The peer in turn sees the stale writer's patch before deciding on its own.
      applyContextExposurePatch(peer, markContextCitationUse(RECEIPT_ID, [MEMORY], USED_AT));

      const reopened = new JsonlHubStore(seed(), filePath).snapshot().contextExposures;
      expect(reopened.map((record) => record.id).sort()).toEqual(offered.map((record) => record.id).sort());
      expect(reopened.find((row) => row.itemRef.sourceId === MEMORY.sourceId))
        .toMatchObject({ rendered: true, usedAt: USED_AT });
      expect(reopened.filter((row) => row.itemRef.sourceId !== MEMORY.sourceId).map((row) => row.rendered))
        .toEqual([false, false, false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
