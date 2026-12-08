import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, JsonlHubStore, retrievalUsageRecordId, type RetrievalUsageRecord } from "@serai/core";
import { createHubToken } from "@serai/core";

const NOW = "2026-10-17T10:00:00.000Z";
const items = [
  { sourceKind: "docs" as const, sourceId: "doc_valid_first" },
  { sourceKind: "docs" as const, sourceId: "doc_invalid_last" }
];
const directories: string[] = [];

function usage(sourceId: string, useCount: number): RetrievalUsageRecord {
  return {
    id: retrievalUsageRecordId("ws_demo", "docs", sourceId),
    workspaceId: "ws_demo", scope: "global", sourceKind: "docs", sourceId,
    useCount, lastUsedAt: NOW, createdAt: NOW, updatedAt: NOW
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("MCP hub_record_enrichment_feedback JSONL integrity", () => {

  it.each([-2, 0.5, 2_147_483_647])("refuses late useCount %s without durable writes and permits a repaired retry", async (invalidCount) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-feedback-integrity-"));
    directories.push(directory);
    const journal = join(directory, "hub.jsonl");
    // Historical malformed aggregates must be loaded from the actual journal, not a mocked store.
    const records = [usage(items[0]!.sourceId, 3), usage(items[1]!.sourceId, invalidCount)];
    const journalFor = (rows: RetrievalUsageRecord[]) => rows.map((record) => JSON.stringify({ type: "retrieval_usage", record })).join("\n") + "\n";
    writeFileSync(journal, journalFor(records));
    const seed = createDemoDataset();
    const store = new JsonlHubStore(seed, journal);
    const before = structuredClone(store.snapshot());
    const bytesBefore = readFileSync(journal, "utf8");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "test-feedback-integrity-secret");
    const token = createHubToken({
      secret: "test-feedback-integrity-secret", userId: "user_avenox",
      workspaceId: "ws_demo", actorId: "agent_codex", expiresInSeconds: 900
    }).token;
    const { registerInvocationsTools } = await import("../src/tools/invocations.js");
    const { toolLoader } = await import("../src/server-context.js");
    if (!toolLoader.getEntry("hub_record_enrichment_feedback")) registerInvocationsTools();
    const handler = toolLoader.getEntry("hub_record_enrichment_feedback")!.handler;
    const input = {
      hubToken: token, projectId: "proj_serai", traceId: "trace_integrity_retry",
      verdict: "useful", usedItems: items
    };
    const invoke = (runtimeStore: JsonlHubStore) => handler(input, {
      dataset: runtimeStore.snapshot(), store: runtimeStore, scopedInput: input
    });

    await expect(invoke(store)).rejects.toThrow(/Retrieval usage useCount/);
    expect(store.snapshot()).toEqual(before);
    expect(readFileSync(journal, "utf8")).toBe(bytesBefore);
    expect(new JsonlHubStore(createDemoDataset(), journal).snapshot()).toEqual(before);

    // Repair only the fixture's bad historical row, then retry the same feedback request.
    writeFileSync(journal, journalFor([records[0]!, { ...records[1]!, useCount: 4 }]));
    const repaired = new JsonlHubStore(createDemoDataset(), journal);
    const repairBefore = structuredClone(repaired.snapshot());
    await invoke(repaired);
    const after = new JsonlHubStore(createDemoDataset(), journal).snapshot();
    expect(after.toolEnrichmentFeedback).toHaveLength(repairBefore.toolEnrichmentFeedback.length + 1);
    expect(after.receipts).toHaveLength(repairBefore.receipts.length + 1);
    expect(after.retrievalUsage).toEqual([
      { ...records[0]!, useCount: 4 },
      { ...records[1]!, useCount: 5 }
    ]);
    expect(after.toolEnrichmentFeedback.at(-1)).toMatchObject({ traceId: "trace_integrity_retry", verdict: "useful", usedItems: items });
  });
});
