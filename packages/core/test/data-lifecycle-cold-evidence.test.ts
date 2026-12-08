import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectColdEvidenceCoverageOnStore,
  readColdEvidenceOnStore,
  type ColdEvidenceReadStore,
  type ColdTierManifestLedgerPage
} from "../src/data-lifecycle/cold-evidence.js";
import {
  ColdTierObjectReadBudgetExceededError,
  InMemoryColdTierObjectStore,
  InMemoryColdTierRestoreTarget,
  listColdTierManifests,
  readBoundedColdEvidenceStream,
  restoreColdEvidencePartitionOnStore,
  sealColdEvidencePartitionFromStore,
  sealColdEvidencePartitionOnStore,
  type ColdEvidenceRow,
  type ColdTierLifecycleStore,
  type ColdTierManifest,
  type ColdTierRestoreTarget
} from "../src/data-lifecycle/cold-tier.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const NOW = "2026-10-09T12:00:00.000Z";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => vi.useRealTimers());

class ObservedObjects extends InMemoryColdTierObjectStore {
  reads = 0;
  override async getBounded(path: string, maxBytes: number): Promise<Uint8Array> {
    this.reads += 1;
    return super.getBounded(path, maxBytes);
  }
}

function archiveRows(): ColdEvidenceRow[] {
  return [
    { id: "audit-a", occurredAt: "2025-01-01T00:00:00.000Z", toolName: "hub_context", status: "executed", receiptHash: "hash-a" },
    { id: "audit-b", occurredAt: "2025-01-01T00:00:00.000Z", toolName: "hub_invoke_tool", status: "failed", receiptHash: "hash-b" },
    { id: "audit-c", occurredAt: "2025-01-31T23:59:59.000Z", toolName: "hub_workflow", status: "executed", receiptHash: "hash-c" }
  ];
}

async function archiveFixture() {
  const store = new InMemoryHubStore(createDemoDataset());
  const objects = new ObservedObjects();
  const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
    ...SCOPE, registryId: "table:tool_call_receipts", partitionKey: "2025-01",
    schemaVersion: "tool_call_receipts.safe.v1", rows: archiveRows(),
    sourceReceiptIds: archiveRows().map((row) => row.id), now: "2026-07-24T00:00:00.000Z"
  });
  return { store, objects, manifest: sealed.manifest, sealReceipt: sealed.receipt };
}

describe("retained cold evidence read and coverage", () => {
  it("reads and restores retained audit material after its real hot receipt projection is absent", async () => {
    const hot = new InMemoryHubStore(createDemoDataset());
    const objects = new ObservedObjects();
    vi.setSystemTime(new Date("2025-01-10T09:00:00.000Z"));
    const audit = hot.appendReceipt(createReceipt({
      ...SCOPE, id: "audit-historic-failure", toolName: "hub_invoke_tool", riskLevel: "write", status: "failed",
      completedAt: "2025-01-10T09:00:01.000Z", input: { operation: "fixture-audit" }
    }));
    vi.setSystemTime(new Date(NOW));
    const sealed = await sealColdEvidencePartitionFromStore(hot, objects, {
      ...SCOPE, registryId: "table:tool_call_receipts", partitionKey: "2025-01", now: NOW
    });
    expect(sealed.manifest.sourceReceiptIds).toContain(audit.id);
    const seed = structuredClone(hot.snapshot());
    seed.receipts = seed.receipts.filter((receipt) => !sealed.manifest.sourceReceiptIds.includes(receipt.id));
    // Fixture for a later hot-empty installation. This never calls or bypasses the drop executor.
    const later = new InMemoryHubStore(seed);
    const read = await readColdEvidenceOnStore(later, objects, { ...SCOPE, actorId: "agent_readonly", manifestId: sealed.manifest.id, receiptId: audit.id, now: NOW });
    expect(read).toMatchObject({ status: "verified", rows: [{ id: audit.id, status: "failed", receiptHash: audit.receiptHash }], receiptChainIntegrity: "not-verified" });
    const target = new InMemoryColdTierRestoreTarget("isolated:later-installation");
    const restored = await restoreColdEvidencePartitionOnStore(later, objects, target, { ...SCOPE, manifestId: sealed.manifest.id, now: NOW });
    expect(restored.manifest.lastRestore).toMatchObject({ status: "verified", targetCoverage: "complete", rowCount: sealed.manifest.rowCount });
    expect((await target.read()).find((row) => row.id === audit.id)?.receiptHash).toBe(audit.receiptHash);
    expect(later.snapshot().receipts.some((receipt) => receipt.id === audit.id)).toBe(false);
  });

  it("reads safe archived failure evidence with no hot source rows, target writes or new receipts", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const read = await readColdEvidenceOnStore(store, objects, { ...SCOPE, manifestId: manifest.id, receiptId: "audit-b", now: NOW });
    expect(read).toMatchObject({
      readOnly: true, status: "verified", receiptChainIntegrity: "not-verified",
      object: { state: "verified", verifiedBytes: manifest.bytes },
      manifest: {
        artifactUse: "safe-receipt-projection", hot: { coverage: "not-observed", currentPresenceVerified: false },
        hotDropAuthorization: { status: "denied", reason: "safe_v1_cannot_authorize_hot_drop" }
      },
      page: { totalMatchingRows: 1, returnedRows: 1, complete: true }
    });
    expect(read.rows).toEqual([archiveRows()[1]]);
    expect(store.snapshot()).toEqual(before);
    expect(objects.reads).toBe(1);
    expect(JSON.stringify(read)).not.toContain(manifest.objectPath);
    expect(JSON.stringify(read)).not.toContain(manifest.bucket);
  });

  it("separates historical restore proof from current object existence", async () => {
    const { store, objects, manifest } = await archiveFixture();
    await restoreColdEvidencePartitionOnStore(store, objects, new InMemoryColdTierRestoreTarget("private-target-identity"), {
      ...SCOPE, manifestId: manifest.id, now: "2026-07-24T00:01:00.000Z"
    });
    objects.objects.delete(manifest.objectPath);
    const before = structuredClone(store.snapshot());
    const coverage = await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, now: NOW });
    expect(coverage).toMatchObject({
      readOnly: true, ledger: { source: "runtime-snapshot", coverage: "unknown" },
      totals: { uniqueSourceReceiptIds: 3, archiveRowsAcrossManifests: 3, archiveBytesAcrossObjects: manifest.bytes }
    });
    expect(coverage.manifests[0]?.cold).toMatchObject({
      currentObjectState: "unchecked", restore: { status: "verified", verifiedRows: 3, freshness: "stale" }
    });
    expect(objects.reads).toBe(0);
    expect(store.snapshot()).toEqual(before);
    expect(JSON.stringify(coverage)).not.toContain("private-target-identity");
    const fresh = await readColdEvidenceOnStore(store, objects, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(fresh).toMatchObject({ status: "missing-or-inaccessible", object: { state: "missing-or-inaccessible" }, rows: [] });
  });

  it("paginates tied timestamps deterministically and binds continuation to the same manifest and filter", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const input = { ...SCOPE, manifestId: manifest.id, now: NOW, limit: 1 };
    const first = await readColdEvidenceOnStore(store, objects, input);
    const second = await readColdEvidenceOnStore(store, objects, { ...input, cursor: first.page?.nextCursor });
    const repeated = await readColdEvidenceOnStore(store, objects, { ...input, cursor: first.page?.nextCursor });
    const third = await readColdEvidenceOnStore(store, objects, { ...input, cursor: second.page?.nextCursor });
    expect([...first.rows, ...second.rows, ...third.rows]).toEqual(archiveRows());
    expect(repeated).toEqual(second);
    expect(third.page).toMatchObject({ complete: true, nextCursor: undefined });
    await expect(readColdEvidenceOnStore(store, objects, {
      ...input, receiptId: "audit-a", cursor: first.page?.nextCursor
    })).rejects.toThrow(/cursor does not match/);
    const changed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE, registryId: manifest.registryId, partitionKey: manifest.partitionKey, schemaVersion: manifest.schemaVersion,
      rows: [...archiveRows(), { id: "audit-d", occurredAt: "2025-01-31T23:59:59.000Z" }],
      sourceReceiptIds: [...manifest.sourceReceiptIds, "audit-d"], now: NOW
    });
    await expect(readColdEvidenceOnStore(store, objects, {
      ...input, manifestId: changed.manifest.id, cursor: first.page?.nextCursor
    })).rejects.toThrow(/cursor does not match/);
  });

  it("reports an absent receipt as a complete empty selection of a verified object", async () => {
    const { store, objects, manifest } = await archiveFixture();
    expect(await readColdEvidenceOnStore(store, objects, { ...SCOPE, manifestId: manifest.id, receiptId: "not-there" }))
      .toMatchObject({ status: "verified", rows: [], page: { totalMatchingRows: 0, complete: true } });
  });

  it("does not claim an absent manifest from a partial runtime snapshot", async () => {
    const { store, objects } = await archiveFixture();
    expect(await readColdEvidenceOnStore(store, objects, { ...SCOPE, manifestId: "not-in-window" }))
      .toMatchObject({ status: "unavailable", reason: "manifest-not-observed-in-ledger", ledger: { coverage: "unknown" } });
    expect(objects.reads).toBe(0);
  });

  it("fails explicitly for a missing adapter, a mismatched bucket and an unbounded custom reader", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const input = { ...SCOPE, manifestId: manifest.id };
    expect(await readColdEvidenceOnStore(store, undefined, input)).toMatchObject({ status: "unavailable", reason: "cold-object-store-unavailable" });
    expect(await readColdEvidenceOnStore(store, new InMemoryColdTierObjectStore("wrong-bucket"), input))
      .toMatchObject({ status: "unavailable", reason: "cold-object-store-identity-mismatch" });
    const unbounded = { provider: objects.provider, bucket: objects.bucket, objectUri: objects.objectUri.bind(objects), put: objects.put.bind(objects), get: objects.get.bind(objects) };
    expect(await readColdEvidenceOnStore(store, unbounded, input))
      .toMatchObject({ status: "unavailable", reason: "bounded-cold-object-reader-unavailable" });
    expect(objects.reads).toBe(0);
  });

  it("distinguishes object corruption and service failure without leaking provider error text", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const input = { ...SCOPE, manifestId: manifest.id };
    objects.objects.set(manifest.objectPath, new TextEncoder().encode("corrupt"));
    expect(await readColdEvidenceOnStore(store, objects, input))
      .toMatchObject({ status: "corrupt", object: { state: "corrupt" }, rows: [] });
    objects.getBounded = async () => { throw new Error("private-provider-location"); };
    const unavailable = await readColdEvidenceOnStore(store, objects, input);
    expect(unavailable).toMatchObject({ status: "unavailable", reason: "cold-object-read-failed", rows: [] });
    expect(JSON.stringify(unavailable)).not.toContain("private-provider-location");
  });

  it("reports a null-prototype bounded-reader rejection as unavailable without new evidence", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    let reads = 0;
    objects.getBounded = async () => { reads += 1; throw Object.create(null); };
    const read = await readColdEvidenceOnStore(store, objects, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(read).toMatchObject({ status: "unavailable", reason: "cold-object-read-failed", rows: [] });
    expect(read.object?.state).not.toBe("verified");
    expect(read.manifest?.hotDropAuthorization.status).toBe("denied");
    expect(reads).toBe(1);
    expect(store.snapshot()).toEqual(before);
  });

  it("rejects missing provenance on an actual sealed receipt before selecting or reading it", async () => {
    const { store, objects, manifest, sealReceipt } = await archiveFixture();
    const valid = await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, now: NOW });
    expect(valid.totals.invalidManifests).toBe(0);
    expect(valid.manifests.map((row) => row.manifestId)).toEqual([manifest.id]);
    const seed = structuredClone(store.snapshot());
    const receipt = seed.receipts.find((row) => row.id === sealReceipt.id)!;
    expect(receipt).toBeDefined();
    const malformed = receipt.metadata!.coldTierManifest as Partial<ColdTierManifest>;
    expect(malformed.sourceReceiptIds).toEqual(manifest.sourceReceiptIds);
    delete malformed.sourceReceiptIds;
    const badStore = new InMemoryHubStore(seed);
    const before = structuredClone(badStore.snapshot());
    const coverage = await inspectColdEvidenceCoverageOnStore(badStore, { ...SCOPE, now: NOW });
    expect(coverage).toMatchObject({ ledger: { coverage: "unknown" }, manifests: [], totals: {
      invalidManifests: 1, uniqueSourceReceiptIds: 0, archiveRowsAcrossManifests: 0, archiveBytesAcrossObjects: 0, droppedManifests: 0
    } });
    const read = await readColdEvidenceOnStore(badStore, objects, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(read).toMatchObject({ status: "corrupt", reason: "sealed-manifest-invalid", rows: [] });
    expect(read.manifest).toBeUndefined();
    expect(objects.reads).toBe(0);
    expect(badStore.snapshot()).toEqual(before);
    expect(store.snapshot().receipts.find((row) => row.id === sealReceipt.id)?.metadata?.coldTierManifest).toEqual(manifest);
  });

  it.each(["not-an-instant", "2027-01-01T00:00:00.000Z"])("reports unknown restore freshness for %s on the actual restore receipt", async (verifiedAt) => {
    const { store, objects, manifest } = await archiveFixture();
    const restored = await restoreColdEvidencePartitionOnStore(store, objects, new InMemoryColdTierRestoreTarget("isolated:invalid-clock"), {
      ...SCOPE, manifestId: manifest.id, now: NOW
    });
    expect(restored.receipt.status).toBe("executed");
    const initial = await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, now: NOW });
    expect(initial.manifests[0]?.cold.restore).toMatchObject({ status: "verified", freshness: "recent" });
    const seed = structuredClone(store.snapshot());
    const receipt = seed.receipts.find((row) => row.id === restored.receipt.id)!;
    expect(receipt).toBeDefined();
    const recoveredManifest = receipt.metadata!.coldTierManifest as ColdTierManifest;
    expect(recoveredManifest.lastRestore?.verifiedAt).toBe(NOW);
    recoveredManifest.lastRestore!.verifiedAt = verifiedAt;
    const recovered = new InMemoryHubStore(seed);
    const before = structuredClone(recovered.snapshot());
    const readsBefore = objects.reads;
    const coverage = await inspectColdEvidenceCoverageOnStore(recovered, { ...SCOPE, now: NOW });
    expect(coverage.manifests).toHaveLength(1);
    expect(coverage.manifests[0]).toMatchObject({ manifestId: manifest.id,
      cold: { currentObjectState: "unchecked", restore: { at: verifiedAt, freshness: "unknown" } },
      hotDropAuthorization: { status: "denied", reason: "safe_v1_cannot_authorize_hot_drop" }
    });
    expect(objects.reads).toBe(readsBefore);
    expect(recovered.snapshot()).toEqual(before);
  });

  it("refuses both declared and actual object bytes beyond the budget", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const input = { ...SCOPE, manifestId: manifest.id, maxObjectBytes: manifest.bytes - 1 };
    expect(await readColdEvidenceOnStore(store, objects, input))
      .toMatchObject({ status: "over-budget", reason: "archive-exceeds-object-byte-budget" });
    expect(objects.reads).toBe(0);
    objects.objects.set(manifest.objectPath, new Uint8Array(manifest.bytes + 1));
    expect(await readColdEvidenceOnStore(store, objects, { ...input, maxObjectBytes: manifest.bytes }))
      .toMatchObject({ status: "over-budget", reason: "download-exceeds-object-byte-budget", rows: [] });
  });

  it("rejects tampered sealed identity before reading an object and exposes invalid coverage", async () => {
    const { store, objects, manifest, sealReceipt } = await archiveFixture();
    const seed = structuredClone(store.snapshot());
    const receipt = seed.receipts.find((row) => row.id === sealReceipt.id)!;
    (receipt.metadata!.coldTierManifest as ColdTierManifest).objectPath = "another-workspace/private-object.json";
    const badStore = new InMemoryHubStore(seed);
    expect(await readColdEvidenceOnStore(badStore, objects, { ...SCOPE, manifestId: manifest.id }))
      .toMatchObject({ status: "corrupt", reason: "sealed-manifest-invalid", rows: [] });
    expect(await inspectColdEvidenceCoverageOnStore(badStore, SCOPE))
      .toMatchObject({ ledger: { coverage: "unknown" }, totals: { invalidManifests: 1 } });
    expect(objects.reads).toBe(0);
  });

  it.each(["actor-outside", "foreign-project"])("rejects %s before ledger/object reads", async (kind) => {
    const { store, objects, manifest } = await archiveFixture();
    let calls = 0;
    const facade: ColdEvidenceReadStore = {
      snapshot: () => store.snapshot(),
      readColdTierManifestReceipts: async () => { calls += 1; return { receipts: [], coverage: "complete" }; }
    };
    const input = { ...SCOPE, manifestId: manifest.id, ...(kind === "actor-outside" ? { actorId: "unknown-actor" } : { projectId: "another-project" }) };
    await expect(readColdEvidenceOnStore(facade, objects, input)).rejects.toThrow(/active reading seat/);
    await expect(inspectColdEvidenceCoverageOnStore(facade, input)).rejects.toThrow(/active reading seat/);
    expect(calls).toBe(0);
    expect(objects.reads).toBe(0);
  });

  it("ignores cold metadata disguised as an unrelated or foreign-scoped receipt", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const seed = createDemoDataset();
    seed.receipts.push(createReceipt({
      ...SCOPE, toolName: "hub_context", riskLevel: "read", status: "executed", input: {},
      outputHash: manifest.manifestHash, metadata: { coldTierManifest: manifest }
    }));
    seed.receipts.push(createReceipt({
      ...SCOPE, workspaceId: "another-workspace", toolName: "hub_lifecycle_restore", riskLevel: "write", status: "executed", input: {},
      outputHash: manifest.manifestHash, metadata: { coldTierManifest: manifest }
    }));
    expect(await readColdEvidenceOnStore(new InMemoryHubStore(seed), objects, { ...SCOPE, manifestId: manifest.id }))
      .toMatchObject({ status: "unavailable", rows: [] });
    expect(objects.reads).toBe(0);
    expect(store.snapshot().receipts.some((row) => row.metadata?.coldTierManifest)).toBe(true);
  });

  it("joins a durable cold ledger outside the hot receipt window without hydrating it", async () => {
    const { store, objects, manifest } = await archiveFixture();
    await restoreColdEvidencePartitionOnStore(store, objects, new InMemoryColdTierRestoreTarget("isolated:readable"), { ...SCOPE, manifestId: manifest.id, now: NOW });
    const coldReceipts = store.snapshot().receipts.filter((row) => row.metadata?.coldTierManifest);
    const emptyWindow = new InMemoryHubStore(createDemoDataset());
    let requested: unknown;
    const facade: ColdEvidenceReadStore = {
      snapshot: () => emptyWindow.snapshot(),
      readColdTierManifestReceipts: async (input) => {
        requested = input;
        return { receipts: coldReceipts, coverage: "complete", totalCount: coldReceipts.length };
      }
    };
    const before = structuredClone(emptyWindow.snapshot());
    const read = await readColdEvidenceOnStore(facade, objects, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(requested).toMatchObject({ workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, manifestId: manifest.id, limit: 500 });
    expect(read).toMatchObject({ status: "verified", ledger: { source: "durable-scoped-query", coverage: "complete" }, manifest: { status: "restore-verified" } });
    expect(read.rows).toEqual(archiveRows());
    expect(emptyWindow.snapshot()).toEqual(before);
  });

  it("keeps a truncated or unavailable durable ledger explicit without a cached-success fallback", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const receipts = store.snapshot().receipts.filter((row) => row.metadata?.coldTierManifest);
    const facade: ColdEvidenceReadStore = {
      snapshot: () => store.snapshot(),
      readColdTierManifestReceipts: async () => ({ receipts, coverage: "truncated", totalCount: 900 })
    };
    expect(await inspectColdEvidenceCoverageOnStore(facade, SCOPE)).toMatchObject({ ledger: { coverage: "truncated", totalCount: 900 } });
    facade.readColdTierManifestReceipts = async () => { throw new Error("unavailable"); };
    expect(await readColdEvidenceOnStore(facade, objects, { ...SCOPE, manifestId: manifest.id }))
      .toMatchObject({ status: "unavailable", ledger: { coverage: "unavailable" }, rows: [] });
    expect(objects.reads).toBe(0);
  });

  it("distinguishes an exact empty durable query from incomplete absence", async () => {
    const { store, objects } = await archiveFixture();
    const facade: ColdEvidenceReadStore = { snapshot: () => store.snapshot(), readColdTierManifestReceipts: async () => ({ receipts: [], coverage: "complete", totalCount: 0 }) };
    expect(await readColdEvidenceOnStore(facade, objects, { ...SCOPE, manifestId: "not-there" }))
      .toMatchObject({ status: "not-found", ledger: { coverage: "complete" } });
  });

  it("discovers receipt provenance before the output limit without claiming to have read the object", async () => {
    const { store, objects, manifest } = await archiveFixture();
    await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE, registryId: manifest.registryId, partitionKey: "2025-02", schemaVersion: manifest.schemaVersion,
      rows: [{ id: "other-receipt", occurredAt: "2025-02-01T00:00:00.000Z" }], sourceReceiptIds: ["other-receipt"], now: NOW
    });
    const found = await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, receiptId: "audit-b", limit: 1 });
    expect(found).toMatchObject({ receiptLookup: { receiptId: "audit-b", match: "source-provenance-only", status: "candidate-manifests", objectContentsVerified: false } });
    expect(found.manifests.map((entry) => entry.manifestId)).toEqual([manifest.id]);
    expect(found.manifestOutputTruncated).toBe(false);
    expect(objects.reads).toBe(0);
    expect(await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, receiptId: "unobserved" }))
      .toMatchObject({ ledger: { coverage: "unknown" }, receiptLookup: { status: "not-observed" } });
  });

  it("pushes candidate receipt discovery into the scoped ledger read but never filters exact object reads by provenance", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const requests: Array<{ receiptId?: string; manifestId?: string; limit: number }> = [];
    const facade: ColdEvidenceReadStore = {
      snapshot: () => store.snapshot(),
      readColdTierManifestReceipts: async (input) => {
        requests.push(input);
        return { receipts: store.snapshot().receipts.filter((receipt) => receipt.metadata?.coldTierManifest), coverage: "complete", totalCount: 1 };
      }
    };
    await inspectColdEvidenceCoverageOnStore(facade, { ...SCOPE, receiptId: "audit-b" });
    await readColdEvidenceOnStore(facade, objects, { ...SCOPE, receiptId: "audit-b", manifestId: manifest.id });
    expect(requests[0]).toMatchObject({ receiptId: "audit-b", limit: 200 });
    expect(requests[1]).toMatchObject({ manifestId: manifest.id, limit: 500 });
    expect(requests[1]?.receiptId).toBeUndefined();
  });

  it("orders the latest cold outcome by instant, then sequence and receipt id regardless of response order", async () => {
    const { store, manifest, sealReceipt } = await archiveFixture();
    const earlier = { ...sealReceipt, id: "control-a", completedAt: "2026-07-24T12:00:00+03:00", sequence: 7 };
    const later = {
      ...sealReceipt, id: "control-z", completedAt: "2026-07-24T09:01:00Z", sequence: 7,
      metadata: { ...sealReceipt.metadata, coldTierManifest: { ...manifest, status: "restore-failed" as const } }
    };
    for (const receipts of [[later, earlier], [earlier, later]]) {
      expect(listColdTierManifests({ ...store.snapshot(), receipts }, SCOPE)[0]?.status).toBe("restore-failed");
    }
    later.completedAt = "2026-07-24T09:00:00Z";
    for (const receipts of [[later, earlier], [earlier, later]]) {
      expect(listColdTierManifests({ ...store.snapshot(), receipts }, SCOPE)[0]?.status).toBe("restore-failed");
    }
    earlier.sequence = 8;
    expect(listColdTierManifests({ ...store.snapshot(), receipts: [later, earlier] }, SCOPE)[0]?.status).toBe("upload-verified");
    earlier.completedAt = "2026-07-24T09:00:00.000100Z";
    later.completedAt = "2026-07-24T09:00:00.000200Z";
    expect(listColdTierManifests({ ...store.snapshot(), receipts: [later, earlier] }, SCOPE)[0]?.status).toBe("restore-failed");
  });
});

describe("cold restore partial extent and bounded streaming", () => {
  it.each(["bigint", "cycle"])("records the original partial-write failure even if readback contains %s", async (kind) => {
    const { store, objects, manifest } = await archiveFixture();
    const target = new InMemoryColdTierRestoreTarget(`isolated:malformed-${kind}`);
    const originalWrite = target.write.bind(target);
    const originalRead = target.read.bind(target);
    target.write = async (rows) => { await originalWrite(rows.slice(0, 1)); throw new Error("original-partial-write-failure"); };
    target.read = async () => {
      const rows = await originalRead();
      if (kind === "bigint") rows[0]!.malformed = 1n;
      else rows[0]!.malformed = rows[0];
      return rows;
    };
    const count = store.snapshot().receipts.length;
    const result = await restoreColdEvidencePartitionOnStore(store, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(result.manifest.lastRestore).toMatchObject({ status: "failed", rowCount: 0, observedRowCount: 1, targetCoverage: "mismatch", failureStage: "target-write", error: "original-partial-write-failure" });
    expect(result.receipt.status).toBe("failed");
    expect(store.snapshot().receipts).toHaveLength(count + 1);
  });

  it.each(["partial-return", "partial-throw"])("records actual partial extent after %s", async (mode) => {
    const { store, objects, manifest } = await archiveFixture();
    const target = new InMemoryColdTierRestoreTarget(`isolated:${mode}`);
    const write = target.write.bind(target);
    target.write = async (rows) => {
      await write(rows.slice(0, 1));
      if (mode === "partial-throw") throw new Error("interrupted target write");
    };
    const result = await restoreColdEvidencePartitionOnStore(store, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(result.manifest).toMatchObject({ status: "restore-failed", lastRestore: {
      status: "failed", rowCount: 0, expectedRowCount: 3, observedRowCount: 1, targetCoverage: "partial",
      failureStage: mode === "partial-throw" ? "target-write" : "target-verification"
    } });
    expect(result.receipt.status).toBe("failed");
    expect(await inspectColdEvidenceCoverageOnStore(store, { ...SCOPE, now: NOW }))
      .toMatchObject({ manifests: [{ cold: { restore: { status: "failed", verifiedRows: 0, observedRows: 1, expectedRows: 3, targetCoverage: "partial" } } }] });
  });

  it("reports unobservable write extent as unknown and keeps the hot-drop lock", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const target: ColdTierRestoreTarget = {
      id: "isolated:unavailable", isolated: true,
      write: async () => { throw new Error("write interrupted"); },
      read: async () => { throw new Error("read unavailable"); }
    };
    const result = await restoreColdEvidencePartitionOnStore(store, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(result.manifest).toMatchObject({ status: "restore-failed", lastRestore: { rowCount: 0, targetCoverage: "unknown", observedRowCount: undefined, expectedRowCount: 3, failureStage: "target-write" } });
  });

  it("labels missing-object failures as not-written instead of an empty restore", async () => {
    const { store, objects, manifest } = await archiveFixture();
    objects.objects.delete(manifest.objectPath);
    const target = new InMemoryColdTierRestoreTarget("isolated:never-written");
    const result = await restoreColdEvidencePartitionOnStore(store, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(result.manifest.lastRestore).toMatchObject({ status: "failed", rowCount: 0, targetCoverage: "not-written", failureStage: "object-read" });
    expect(await target.read()).toEqual([]);
  });

  it("requires a complete durable manifest ledger before restore writes", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const before = structuredClone(store.snapshot());
    const facade: ColdTierLifecycleStore = {
      snapshot: () => store.snapshot(), appendReceipt: (receipt) => store.appendReceipt(receipt),
      readColdTierManifestReceipts: async (): Promise<ColdTierManifestLedgerPage> => ({ receipts: [], coverage: "truncated", totalCount: 501 })
    };
    const target = new InMemoryColdTierRestoreTarget("isolated:blocked");
    await expect(restoreColdEvidencePartitionOnStore(facade, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW }))
      .rejects.toThrow(/complete scoped manifest ledger/);
    expect(await target.read()).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });

  it("restores an out-of-window archive using the latest durable outcome, keeping the hot dataset untouched", async () => {
    const { store, objects, manifest } = await archiveFixture();
    const ledger = store.snapshot().receipts.filter((row) => row.metadata?.coldTierManifest);
    const emptyWindow = new InMemoryHubStore(createDemoDataset());
    const facade: ColdTierLifecycleStore = {
      snapshot: () => emptyWindow.snapshot(), appendReceipt: (receipt) => emptyWindow.appendReceipt(receipt),
      readColdTierManifestReceipts: async () => ({ receipts: ledger, coverage: "complete", totalCount: ledger.length })
    };
    const target = new InMemoryColdTierRestoreTarget("isolated:durable-restore");
    const before = structuredClone(emptyWindow.snapshot().receipts);
    const result = await restoreColdEvidencePartitionOnStore(facade, objects, target, { ...SCOPE, manifestId: manifest.id, now: NOW });
    expect(result.manifest).toMatchObject({ status: "restore-verified", lastRestore: { rowCount: 3, targetCoverage: "complete" } });
    expect(await target.read()).toEqual(archiveRows());
    expect(emptyWindow.snapshot().receipts.slice(0, before.length)).toEqual(before);
    expect(emptyWindow.snapshot().receipts).toHaveLength(before.length + 1);
  });

  it("cancels a real byte stream at the budget and accepts an exact-size stream", async () => {
    let cancelled = false;
    let pulls = 0;
    const tooLarge = new ReadableStream<Uint8Array>({
      pull(controller) { pulls += 1; controller.enqueue(new Uint8Array([1, 2, 3])); },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    await expect(readBoundedColdEvidenceStream(tooLarge, 5)).rejects.toBeInstanceOf(ColdTierObjectReadBudgetExceededError);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
    const exact = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array([1, 2])); controller.enqueue(new Uint8Array([3])); controller.close();
    } });
    expect(await readBoundedColdEvidenceStream(exact, 3)).toEqual(new Uint8Array([1, 2, 3]));
  });
});
