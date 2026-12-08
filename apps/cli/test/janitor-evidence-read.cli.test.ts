import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  InMemoryColdTierObjectStore,
  InMemoryHubStore,
  SqliteHubStore,
  sealColdEvidencePartitionOnStore,
  type LifecycleExecutionReadout,
  type HubStore
} from "@serai/core";
import { handleJanitorCommand } from "../src/handlers/janitor.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const NOW = "2026-10-09T12:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

function command(store: HubStore, verb: string, flags: Record<string, unknown> = {}, objects?: InMemoryColdTierObjectStore) {
  return handleJanitorCommand({
    command: "janitor", argv: ["janitor", verb], flags,
    runtimeStore: store, coldTierObjectStore: objects, ...SCOPE
  });
}

async function archiveFixture(store: HubStore = new InMemoryHubStore(createDemoDataset())) {
  const objects = new InMemoryColdTierObjectStore();
  const rows = [0, 1, 2].map((index) => ({
    id: `cold_receipt_${index}`, occurredAt: `2026-08-0${index + 1}T00:00:00.000Z`,
    receiptHash: `fixture_hash_${index}`
  }));
  const { manifest } = await sealColdEvidencePartitionOnStore(store, objects, {
    ...SCOPE, surface: "cli", registryId: "table:tool_call_receipts", partitionKey: "2026-08",
    schemaVersion: "tool_call_receipts.safe.v1",
    rows, sourceReceiptIds: rows.map((row) => row.id), now: NOW
  });
  return { store, objects, manifest, rows };
}

describe("janitor lifecycle and retained-evidence reads", () => {
  it("reports unavailable hosted execution and retained local rows without creating a plan or receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    const result = await command(store, "status");
    const readout = result.readout as LifecycleExecutionReadout;
    expect(readout.runtime).toMatchObject({ backendKind: "in-memory", hostedSql: "unavailable" });
    expect(readout.evidenceCoverage.completeHistory).toBe(false);
    expect(readout.relations.find((row) => row.registryId === "table:bench_latency_spans")?.paths)
      .toEqual(expect.arrayContaining([expect.objectContaining({ operation: "compact-raw-bench", availability: "unavailable" })]));
    expect(readout.relations.find((row) => row.registryId === "table:tool_call_receipts")?.localRuntime?.logicalBytes).toBeNull();
    expect(store.snapshot()).toEqual(before);
  });

  it("makes missing hot observations and unchecked object existence visible in a metadata-only read", async () => {
    const { store, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const result = await command(store, "evidence", { manifestId: manifest.id });
    expect(result).toMatchObject({
      command: "janitor:evidence", readOnly: true,
      manifests: [{
        manifestId: manifest.id,
        hot: { coverage: "not-observed", currentPresenceVerified: false, unobservedSourceRows: 3 },
        cold: { currentObjectState: "unchecked" }, receiptChainIntegrity: "not-verified"
      }]
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("reads all retained rows across repeated continuations and binds the cursor to its filter", async () => {
    const { store, objects, manifest, rows } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const first = await command(store, "read", { manifestId: manifest.id, limit: 2 }, objects);
    expect(first).toMatchObject({ command: "janitor:read", status: "verified", rows: rows.slice(0, 2) });
    const cursor = (first.page as { nextCursor: string }).nextCursor;
    const second = await command(store, "read", { manifestId: manifest.id, limit: 2, coldCursor: cursor }, objects);
    expect(second).toMatchObject({ status: "verified", rows: rows.slice(2), page: { complete: true } });
    expect(await command(store, "read", { manifestId: manifest.id, limit: 2, coldCursor: cursor }, objects)).toEqual(second);
    await expect(command(store, "read", { manifestId: manifest.id, receiptId: rows[0]!.id, coldCursor: cursor }, objects))
      .rejects.toThrow(/cursor.*filter/);
    expect(store.snapshot()).toEqual(before);
  });

  it("discovers retained source provenance by receipt id before reading its verified object", async () => {
    const { store, objects, manifest, rows } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const coverage = await command(store, "evidence", { receiptId: rows[1]!.id, limit: 1 });
    expect(coverage).toMatchObject({
      manifests: [{ manifestId: manifest.id, cold: { currentObjectState: "unchecked" } }],
      receiptLookup: { receiptId: rows[1]!.id, match: "source-provenance-only" }
    });
    const read = await command(store, "read", { manifestId: manifest.id, receiptId: rows[1]!.id }, objects);
    expect(read).toMatchObject({ status: "verified", rows: [rows[1]], page: { complete: true } });
    expect(store.snapshot()).toEqual(before);
  });

  it("honors the explicit object byte budget without returning a partial page", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const result = await command(store, "read", { manifestId: manifest.id, coldMaxBytes: 1 }, objects);
    expect(result).toMatchObject({ status: "over-budget", rows: [] });
    expect(result.page).toBeUndefined();
    expect(store.snapshot()).toEqual(before);
  });

  it("reports an absent object instead of a successful empty page", async () => {
    const { store, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const result = await command(store, "read", { manifestId: manifest.id }, new InMemoryColdTierObjectStore());
    expect(result).toMatchObject({ status: "missing-or-inaccessible", rows: [] });
    expect(result.page).toBeUndefined();
    expect(store.snapshot()).toEqual(before);
  });

  it("keeps reads unavailable under SQLite authority without creating a hosted client", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-cold-read-"));
    const sqlite = new SqliteHubStore(createDemoDataset(), join(directory, "hub.sqlite"));
    try {
      const { manifest } = await archiveFixture(sqlite);
      const before = structuredClone(sqlite.snapshot());
      const result = await command(sqlite, "read", { manifestId: manifest.id });
      expect(result).toMatchObject({ status: "unavailable", reason: "cold-object-store-unavailable", rows: [] });
      expect(sqlite.snapshot()).toEqual(before);
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(["read", "evidence"])("refuses a destructive planning flag on %s", async (verb) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    await expect(command(store, verb, { benchPurge: "coverage-gated" })).rejects.toThrow(/not accepted/);
    expect(store.snapshot()).toEqual(before);
  });
});
