import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval/index.js";
import {
  buildRetrievalUsageIndex,
  incrementDocumentInjectionFeedback,
  incrementRetrievalUsage,
  MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK,
  RETRIEVAL_USAGE_MAX_BOOST,
  retrievalUsageBoost,
  retrievalUsageRecordId,
  type DocumentInjectionFeedbackSignal
} from "../src/retrieval/usage.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRecord, RetrievalUsageRecord } from "../src/types.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");

function usageRecord(overrides: Partial<RetrievalUsageRecord> = {}): RetrievalUsageRecord {
  return {
    id: retrievalUsageRecordId("ws_demo", "memories", "memory_a"),
    workspaceId: "ws_demo",
    scope: "global",
    sourceKind: "memories",
    sourceId: "memory_a",
    useCount: 3,
    lastUsedAt: NOW.toISOString(),
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides
  };
}

// P2.A5: retrieval usage-feedback loop — bounded, recency-decayed ranking boost fed by
// `useful` enrichment feedback.
describe("retrieval usage (P2.A5)", () => {
  describe("retrievalUsageBoost", () => {
    it("is exactly 1 for unknown or never-used sources", () => {
      expect(retrievalUsageBoost(undefined, NOW)).toBe(1);
      expect(retrievalUsageBoost({ useCount: 0, lastUsedAt: NOW.toISOString() }, NOW)).toBe(1);
    });

    it("is bounded by 1 + RETRIEVAL_USAGE_MAX_BOOST even at extreme counts", () => {
      const boost = retrievalUsageBoost({ useCount: 1_000_000, lastUsedAt: NOW.toISOString() }, NOW);
      expect(boost).toBeGreaterThan(1);
      expect(boost).toBeLessThanOrEqual(1 + RETRIEVAL_USAGE_MAX_BOOST);
    });

    it("saturates: each extra use adds less than the one before", () => {
      const at = (useCount: number) => retrievalUsageBoost({ useCount, lastUsedAt: NOW.toISOString() }, NOW) - 1;
      expect(at(2) - at(1)).toBeLessThan(at(1));
      expect(at(6) - at(5)).toBeLessThan(at(2) - at(1));
    });

    it("decays with a 30-day half-life since last use", () => {
      const fresh = retrievalUsageBoost({ useCount: 5, lastUsedAt: NOW.toISOString() }, NOW) - 1;
      const aged = retrievalUsageBoost(
        { useCount: 5, lastUsedAt: new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString() },
        NOW
      ) - 1;
      expect(aged).toBeCloseTo(fresh / 2, 10);
    });

    it("treats an unparsable lastUsedAt as fully decayed, never as fresh", () => {
      expect(retrievalUsageBoost({ useCount: 50, lastUsedAt: "not-a-date" }, NOW)).toBe(1);
    });
  });

  describe("buildRetrievalUsageIndex", () => {
    it("indexes by sourceKind:sourceId and ignores other workspaces", () => {
      const index = buildRetrievalUsageIndex([
        usageRecord(),
        usageRecord({ id: "other", workspaceId: "ws_other", sourceId: "memory_foreign" })
      ], "ws_demo");
      expect(index.get("memories:memory_a")?.useCount).toBe(3);
      expect(index.get("memories:memory_foreign")).toBeUndefined();
    });

    it("tolerates an undefined collection (older snapshots)", () => {
      expect(buildRetrievalUsageIndex(undefined, "ws_demo").size).toBe(0);
    });
  });

  describe("incrementRetrievalUsage", () => {
    it("creates a workspace-level aggregate with a deterministic id on first use", () => {
      const [record] = incrementRetrievalUsage({
        existing: [],
        workspaceId: "ws_demo",
        items: [{ sourceKind: "docs", sourceId: "doc_a" }],
        usedAt: NOW.toISOString()
      });
      expect(record).toMatchObject({
        id: retrievalUsageRecordId("ws_demo", "docs", "doc_a"),
        workspaceId: "ws_demo",
        scope: "global",
        sourceKind: "docs",
        sourceId: "doc_a",
        useCount: 1,
        lastUsedAt: NOW.toISOString()
      });
    });

    it("increments an existing aggregate without mutating the input", () => {
      const existing = usageRecord();
      const later = new Date(NOW.getTime() + 60_000).toISOString();
      const [record] = incrementRetrievalUsage({
        existing: [existing],
        workspaceId: "ws_demo",
        items: [{ sourceKind: "memories", sourceId: "memory_a" }],
        usedAt: later
      });
      expect(record?.useCount).toBe(4);
      expect(record?.lastUsedAt).toBe(later);
      expect(existing.useCount).toBe(3);
    });

    it("counts a duplicated pair once per call — duplication is not double evidence", () => {
      const [record, ...rest] = incrementRetrievalUsage({
        existing: [],
        workspaceId: "ws_demo",
        items: [
          { sourceKind: "docs", sourceId: "doc_a" },
          { sourceKind: "docs", sourceId: "doc_a" }
        ],
        usedAt: NOW.toISOString()
      });
      expect(rest).toHaveLength(0);
      expect(record?.useCount).toBe(1);
    });

    it("caps a single feedback call at the per-feedback item bound and rejects empty sourceIds", () => {
      const items = Array.from({ length: MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK + 10 }, (_, index) => ({
        sourceKind: "docs" as const,
        sourceId: `doc_${index}`
      }));
      const records = incrementRetrievalUsage({ existing: [], workspaceId: "ws_demo", items, usedAt: NOW.toISOString() });
      expect(records).toHaveLength(MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK);
      expect(() => incrementRetrievalUsage({
        existing: [],
        workspaceId: "ws_demo",
        items: [{ sourceKind: "docs", sourceId: "" }],
        usedAt: NOW.toISOString()
      })).toThrow(/sourceId/);
    });

    it("ignores aggregates from other workspaces when matching", () => {
      const foreign = usageRecord({ workspaceId: "ws_other" });
      const [record] = incrementRetrievalUsage({
        existing: [foreign],
        workspaceId: "ws_demo",
        items: [{ sourceKind: "memories", sourceId: "memory_a" }],
        usedAt: NOW.toISOString()
      });
      expect(record?.useCount).toBe(1);
      expect(record?.workspaceId).toBe("ws_demo");
    });
  });

  describe("incrementDocumentInjectionFeedback", () => {
    it("records document injection feedback counters on the docs aggregate", () => {
      const records = incrementDocumentInjectionFeedback({
        existing: [],
        workspaceId: "ws_demo",
        updatedAt: NOW.toISOString(),
        signals: [
          { documentId: "doc_feedback", outcome: "injected_but_unused", observedAt: "2026-06-10T10:00:00.000Z" },
          { documentId: "doc_feedback", outcome: "used_after_injection", observedAt: "2026-06-10T10:05:00.000Z" },
          { documentId: "doc_feedback", outcome: "used_without_injection", observedAt: "2026-06-10T10:10:00.000Z" }
        ]
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        workspaceId: "ws_demo",
        scope: "global",
        sourceKind: "docs",
        sourceId: "doc_feedback",
        useCount: 0,
        injectionCount: 2,
        unusedInjectionCount: 1,
        usedAfterInjectionCount: 1,
        usedWithoutInjectionCount: 1,
        lastInjectedAt: "2026-06-10T10:05:00.000Z"
      });
    });

    it("is idempotent for overlapping windows by outcome timestamp", () => {
      const first = incrementDocumentInjectionFeedback({
        existing: [],
        workspaceId: "ws_demo",
        updatedAt: NOW.toISOString(),
        signals: [
          { documentId: "doc_feedback", outcome: "injected_but_unused", observedAt: "2026-06-10T10:00:00.000Z" }
        ]
      });
      const second = incrementDocumentInjectionFeedback({
        existing: first,
        workspaceId: "ws_demo",
        updatedAt: new Date(NOW.getTime() + 60_000).toISOString(),
        signals: [
          { documentId: "doc_feedback", outcome: "injected_but_unused", observedAt: "2026-06-10T10:00:00.000Z" },
          { documentId: "doc_feedback", outcome: "injected_but_unused", observedAt: "2026-06-10T10:30:00.000Z" }
        ]
      });
      expect(second).toHaveLength(1);
      expect(second[0]?.unusedInjectionCount).toBe(2);
      expect(second[0]?.injectionCount).toBe(2);
      expect(second[0]?.lastUnusedInjectionAt).toBe("2026-06-10T10:30:00.000Z");
    });
  });

  describe("ranking integration", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      clearRetrievalCache();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function twinMemory(id: string): MemoryRecord {
      return {
        id,
        workspaceId: "ws_demo",
        scope: "global",
        namespace: "usage-twin",
        subject: "deploy tunnel checklist",
        content: "Deploy tunnel checklist: verify the cloudflare tunnel health endpoint before rollout.",
        source: "agent",
        confidence: 0.9,
        createdAt: "2026-06-09T12:00:00.000Z"
      };
    }

    it("ranks a proven-useful source ahead of its identical twin, within the bounded cap", () => {
      const dataset = createDemoDataset();
      // Two byte-identical memories: only usage can split them.
      dataset.memories.push(twinMemory("memory_twin_a"), twinMemory("memory_twin_b"));
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        taskHint: "deploy tunnel checklist"
      };
      const baseline = retrieveForContext(dataset, input, NOW);
      const baselineTwins = baseline.items.filter((item) => item.sourceId.startsWith("memory_twin_"));
      expect(baselineTwins.length).toBe(2);

      dataset.retrievalUsage.push(usageRecord({
        id: retrievalUsageRecordId("ws_demo", "memories", "memory_twin_b"),
        sourceId: "memory_twin_b",
        useCount: 5
      }));
      const boosted = retrieveForContext(dataset, input, NOW);
      const twins = boosted.items.filter((item) => item.sourceId.startsWith("memory_twin_"));
      expect(twins[0]?.sourceId).toBe("memory_twin_b");
      // Bounded: the boosted twin scores at most (1 + cap) × its identical sibling.
      const [first, second] = twins;
      expect(first!.score).toBeGreaterThan(second!.score);
      expect(first!.score).toBeLessThanOrEqual(second!.score * (1 + RETRIEVAL_USAGE_MAX_BOOST) + 1e-9);
    });

    it("invalidates the retrieval cache when usage changes (signature includes usage)", () => {
      const dataset = createDemoDataset();
      dataset.memories.push(twinMemory("memory_twin_a"), twinMemory("memory_twin_b"));
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        taskHint: "deploy tunnel checklist"
      };
      const first = retrieveForContext(dataset, input, NOW);
      expect(first.receipt.cacheStatus).toBe("miss");
      dataset.retrievalUsage.push(usageRecord({
        id: retrievalUsageRecordId("ws_demo", "memories", "memory_twin_b"),
        sourceId: "memory_twin_b",
        useCount: 5
      }));
      const second = retrieveForContext(dataset, input, NOW);
      expect(second.receipt.cacheStatus).toBe("miss");
      const twins = second.items.filter((item) => item.sourceId.startsWith("memory_twin_"));
      expect(twins[0]?.sourceId).toBe("memory_twin_b");
    });

    it("records per-item source identity on the retrieval receipt (the audit seam)", () => {
      const dataset = createDemoDataset();
      const result = retrieveForContext(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        taskHint: "memory receipt skill context"
      }, NOW);
      const items = result.receipt.metadata?.items as Array<{ citationId: string; sourceKind: string; sourceId: string }>;
      expect(Array.isArray(items)).toBe(true);
      expect(items.length).toBe(result.items.length);
      for (const [index, entry] of items.entries()) {
        expect(entry.citationId).toBe(result.items[index]!.citationId);
        expect(entry.sourceKind).toBe(result.items[index]!.sourceKind);
        expect(entry.sourceId).toBe(result.items[index]!.sourceId);
      }
    });
  });

  describe("store round-trips", () => {
    it("in-memory append upserts by natural key, not just id", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const first = store.appendRetrievalUsage(usageRecord({ useCount: 1 }));
      expect(first.useCount).toBe(1);
      // Same (workspace, sourceKind, sourceId) under a different id still replaces the row.
      store.appendRetrievalUsage(usageRecord({ id: "different_id", useCount: 2 }));
      const rows = store.snapshot().retrievalUsage.filter((item) => item.sourceId === "memory_a");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.useCount).toBe(2);
    });

    it("jsonl persists retrieval usage and replays it on reopen", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-usage-"));
      try {
        const path = join(dir, "store.jsonl");
        const store = new JsonlHubStore(createDemoDataset(), path);
        store.appendRetrievalUsage(usageRecord({ useCount: 7 }));
        const reopened = new JsonlHubStore(createDemoDataset(), path);
        const replayed = reopened.snapshot().retrievalUsage.find((item) => item.sourceId === "memory_a");
        expect(replayed?.useCount).toBe(7);
        expect(replayed?.sourceKind).toBe("memories");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("next-wave durable retrieval feedback chronology", () => {
  it("persists both nanosecond-distinct observations in either order and rejects their replay", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-feedback-nanos-"));
    try {
      const documentId = "document_exact_feedback";
      const older = "2026-06-10T15:00:00.000000100+03:00";
      const newer = "2026-06-10T11:00:00.000000200-01:00";
      const signals: DocumentInjectionFeedbackSignal[] = [older, newer].map((observedAt) => ({
        documentId, outcome: "used_after_injection", observedAt
      }));
      for (const [index, ordered] of [signals, [...signals].reverse()].entries()) {
        const path = join(dir, `order-${index}.jsonl`);
        const store = new JsonlHubStore(createDemoDataset(), path);
        const updates = incrementDocumentInjectionFeedback({
          existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo",
          signals: ordered, updatedAt: NOW.toISOString()
        });
        updates.forEach((record) => store.appendRetrievalUsage(record));
        const reopened = new JsonlHubStore(createDemoDataset(), path);
        const persisted = reopened.snapshot().retrievalUsage.filter((record) => record.sourceId === documentId);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toMatchObject({
          id: retrievalUsageRecordId("ws_demo", "docs", documentId),
          injectionCount: 2, usedAfterInjectionCount: 2,
          lastInjectedAt: newer, lastUsedAfterInjectionAt: newer
        });
        const beforeReplay = structuredClone(reopened.snapshot());
        expect(incrementDocumentInjectionFeedback({
          existing: reopened.snapshot().retrievalUsage, workspaceId: "ws_demo",
          signals: [...signals, { documentId, outcome: "used_after_injection", observedAt: "2026-06-10T12:00:00.000000200Z" }],
          updatedAt: "2026-06-10T12:01:00Z"
        })).toEqual([]);
        expect(reopened.snapshot()).toEqual(beforeReplay);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses binary document IDs at equal actual instants in durable output regardless of input order", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-feedback-ties-"));
    try {
      const signals: DocumentInjectionFeedbackSignal[] = [
        { documentId: "document_a", outcome: "injected_but_unused", observedAt: "2026-06-10T12:00:00.000000100Z" },
        { documentId: "document_A", outcome: "injected_but_unused", observedAt: "2026-06-10T15:00:00.000000100+03:00" }
      ];
      for (const [index, ordered] of [signals, [...signals].reverse()].entries()) {
        const path = join(dir, `order-${index}.jsonl`);
        const store = new JsonlHubStore(createDemoDataset(), path);
        const updates = incrementDocumentInjectionFeedback({
          existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo",
          signals: ordered, updatedAt: NOW.toISOString()
        });
        updates.forEach((record) => store.appendRetrievalUsage(record));
        const reopened = new JsonlHubStore(createDemoDataset(), path);
        const persisted = reopened.snapshot().retrievalUsage.filter((record) => signals.some((signal) => signal.documentId === record.sourceId));
        expect(persisted.map((record) => record.sourceId)).toEqual(["document_A", "document_a"]);
        expect(persisted.map((record) => record.id)).toEqual([
          retrievalUsageRecordId("ws_demo", "docs", "document_A"),
          retrievalUsageRecordId("ws_demo", "docs", "document_a")
        ]);
        expect(persisted.every((record) => record.injectionCount === 1 && record.unusedInjectionCount === 1)).toBe(true);
        expect(incrementDocumentInjectionFeedback({
          existing: reopened.snapshot().retrievalUsage, workspaceId: "ws_demo", signals,
          updatedAt: "2026-06-10T12:01:00Z"
        })).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
