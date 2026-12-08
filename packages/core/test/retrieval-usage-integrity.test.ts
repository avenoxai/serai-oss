import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyDataset, JsonlHubStore } from "../src/store.js";
import { incrementDocumentInjectionFeedback, incrementRetrievalUsage, retrievalUsageRecordId } from "../src/retrieval/usage.js";
import { persistContextArtifacts, persistRenderedContextArtifacts } from "../src/context/bundle.js";
import { recordContextCitationUse } from "../src/context/exposure.js";
import type { RetrievalUsageRecord, RetrievalItem, RetrievalReceipt } from "../src/types.js";

const NOW = "2026-10-17T10:00:00.000000100Z";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function row(sourceId: string, overrides: Partial<RetrievalUsageRecord> = {}): RetrievalUsageRecord {
  return { id: retrievalUsageRecordId("ws_demo", "docs", sourceId), workspaceId: "ws_demo", scope: "global", sourceKind: "docs", sourceId,
    useCount: 2, lastUsedAt: NOW, createdAt: NOW, updatedAt: NOW, ...overrides };
}
function replay(rows: RetrievalUsageRecord[]) {
  const dir = mkdtempSync(join(tmpdir(), "serai-usage-integrity-")); dirs.push(dir);
  const path = join(dir, "journal.jsonl");
  const writer = new JsonlHubStore(createEmptyDataset(), path);
  rows.forEach((record) => writer.appendRetrievalUsage(record));
  return { path, store: new JsonlHubStore(createEmptyDataset(), path) };
}
function increment(store: JsonlHubStore, ids = ["good", "bad"]) {
  return incrementRetrievalUsage({ existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo",
    items: ids.map((sourceId) => ({ sourceKind: "docs", sourceId })), usedAt: NOW })
    .map((record) => store.appendRetrievalUsage(record));
}

describe("usage preflight integrity with real journal replay", () => {
  it.each([-2, 0.5, 2147483647])("refuses late touched useCount %s without partial append and allows explicit repair/retry", (useCount) => {
    const { store, path } = replay([row("good"), row("bad", { useCount })]);
    expect(store.snapshot().retrievalUsage.find((r) => r.sourceId === "bad")?.useCount).toBe(useCount);
    const before = structuredClone(store.snapshot()); const bytes = readFileSync(path, "utf8");
    expect(() => increment(store)).toThrow(/Retrieval usage useCount/);
    expect(store.snapshot()).toEqual(before); expect(readFileSync(path, "utf8")).toBe(bytes);
    store.appendRetrievalUsage(row("bad", { useCount: 3 }));
    expect(increment(store).map((r) => r.useCount)).toEqual([3, 4]);
    expect(new JsonlHubStore(createEmptyDataset(), path).snapshot().retrievalUsage.map((r) => r.useCount)).toEqual([3, 4]);
  });

  it("rejects nonfinite, missing and nonnumeric touched required counts without repairing them", () => {
    for (const useCount of [NaN, Infinity, -Infinity, undefined, null, "2"]) {
      const existing = [row("bad", { useCount } as unknown as Partial<RetrievalUsageRecord>)];
      expect(() => incrementRetrievalUsage({ existing, workspaceId: "ws_demo", items: [{ sourceKind: "docs", sourceId: "bad" }], usedAt: NOW })).toThrow(/useCount/);
      expect(existing[0]?.useCount).toBe(useCount);
    }
  });

  it("refuses shared injectionCount overflow even when the outcome counter still fits", () => {
    const { store, path } = replay([row("good"), row("bad", { injectionCount: 2147483647, usedAfterInjectionCount: 0 })]);
    const before = readFileSync(path, "utf8");
    expect(() => incrementDocumentInjectionFeedback({ existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo", updatedAt: NOW,
      signals: ["good", "bad"].map((documentId) => ({ documentId, outcome: "used_after_injection", observedAt: NOW }))
    }).map((record) => store.appendRetrievalUsage(record))).toThrow(/injectionCount/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it.each(["injectionCount", "usedAfterInjectionCount", "unusedInjectionCount", "usedWithoutInjectionCount"] as const)("validates present optional %s without changing legacy absent fields", (field) => {
    for (const value of [-2, 0.5, null, 2147483648]) {
      const { store, path } = replay([row("good"), row("bad", { [field]: value } as Partial<RetrievalUsageRecord>)]);
      const bytes = readFileSync(path, "utf8");
      expect(() => increment(store)).toThrow(new RegExp(field));
      expect(readFileSync(path, "utf8")).toBe(bytes);
    }
    const { store } = replay([row("good")]);
    const updates = incrementDocumentInjectionFeedback({ existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo", updatedAt: NOW,
      signals: [{ documentId: "good", outcome: "used_after_injection", observedAt: NOW }] });
    expect(updates[0]).toMatchObject({ useCount: 2, injectionCount: 1, usedAfterInjectionCount: 1 });
    expect(updates[0]?.unusedInjectionCount).toBeUndefined();
  });

  it.each(["used_after_injection", "injected_but_unused", "used_without_injection"] as const)("preflights injection overflow for %s and retains exact-time idempotency", (outcome) => {
    const field = outcome === "used_after_injection" ? "usedAfterInjectionCount" : outcome === "injected_but_unused" ? "unusedInjectionCount" : "usedWithoutInjectionCount";
    const { store, path } = replay([row("good"), row("bad", { [field]: 2147483647 })]);
    const signals = ["good", "bad"].map((documentId) => ({ documentId, outcome, observedAt: NOW }));
    const apply = () => incrementDocumentInjectionFeedback({ existing: store.snapshot().retrievalUsage, workspaceId: "ws_demo", signals, updatedAt: NOW }).map((r) => store.appendRetrievalUsage(r));
    const bytes = readFileSync(path, "utf8"); expect(apply).toThrow(new RegExp(field)); expect(readFileSync(path, "utf8")).toBe(bytes);
    store.appendRetrievalUsage(row("bad")); expect(apply()).toHaveLength(2); expect(apply()).toEqual([]);
  });

  it("does not inspect counters of unrelated sources/workspaces and preserves valid identities/dedup", () => {
    const { store } = replay([row("bad", { useCount: -2 }), row("good", { workspaceId: "elsewhere", useCount: -2, id: "foreign" })]);
    const result = increment(store, ["good", "good"]);
    expect(result).toHaveLength(1); expect(result[0]).toMatchObject({ id: retrievalUsageRecordId("ws_demo", "docs", "good"), useCount: 1 });
  });

  it("rejects malformed required arrays, identities and enums without coercion", () => {
    const base = { existing: [], workspaceId: "ws_demo", usedAt: NOW };
    for (const items of [undefined, null, {}, [null], [{ sourceId: "doc" }], [{ sourceKind: "docs", sourceId: "" }], [{ sourceKind: "docs", sourceId: 3 }]]) {
      expect(() => incrementRetrievalUsage({ ...base, items } as never)).toThrow();
    }
    for (const signals of [undefined, null, {}, [null], [{ documentId: "doc", outcome: "unknown", observedAt: NOW }], [{ documentId: " ", outcome: "used_after_injection", observedAt: NOW }]]) {
      expect(() => incrementDocumentInjectionFeedback({ ...base, signals, updatedAt: NOW } as never)).toThrow();
    }
    for (const workspaceId of [undefined, null, "", " ", 3]) expect(() => incrementRetrievalUsage({ ...base, workspaceId, items: [] } as never)).toThrow();
  });

  it("does not consume rendered citation evidence when a late aggregate fails, then retries after repair", () => {
    const { store, path } = replay([row("good"), row("bad", { useCount: 2147483647 })]);
    const items: RetrievalItem[] = ["good", "bad"].map((sourceId) => ({ id: `item_${sourceId}`, workspaceId: "ws_demo", scope: "global", sourceKind: "docs", sourceId,
      title: sourceId, content: sourceId, score: 1, tokenCount: 1, citationId: `cite_${sourceId}`, scopePath: sourceId, semanticPath: sourceId, redactedForEmbedding: false }));
    const receipt: RetrievalReceipt = { id: "retrieval_test", workspaceId: "ws_demo", scope: "global", actorId: "actor_test", surface: "codex", query: "test",
      budget: { tier: "custom", maxTokens: 100, maxItems: 2, perSourceSoftCap: 1, budgetMode: "content" }, itemIds: items.map((i) => i.id), citationIds: items.map((i) => i.citationId),
      truncated: false, cacheStatus: "miss", sourceCounts: { docs: 2 }, createdAt: NOW,
      metadata: { items: items.map(({ citationId, sourceKind, sourceId }) => ({ citationId, sourceKind, sourceId })) } };
    const artifacts = { retrievalReceipt: receipt, skillUsage: [], items };
    persistContextArtifacts(store, artifacts); persistRenderedContextArtifacts(store, artifacts, { retrieval: { items, citations: [] } });
    const reopened = new JsonlHubStore(createEmptyDataset(), path);
    const input = { workspaceId: "ws_demo", retrievalReceiptId: receipt.id, citationIds: items.map((i) => i.citationId), usedAt: NOW };
    const before = structuredClone(reopened.snapshot()); const bytes = readFileSync(path, "utf8");
    expect(() => recordContextCitationUse(reopened, input)).toThrow(/useCount/);
    expect(reopened.snapshot()).toEqual(before); expect(readFileSync(path, "utf8")).toBe(bytes);
    expect(reopened.snapshot().contextExposures.every((r) => r.usedAt === undefined)).toBe(true);
    reopened.appendRetrievalUsage(row("bad"));
    expect(recordContextCitationUse(reopened, input)).toMatchObject({ status: "recorded", newlyRecordedCount: 2, usageIncrementCount: 2 });
    expect(recordContextCitationUse(reopened, input)).toMatchObject({ status: "already-recorded", usageIncrementCount: 0 });
  });
});
