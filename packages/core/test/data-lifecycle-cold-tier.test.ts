import { describe, expect, it, vi } from "vitest";
import {
  COLD_TIER_DROP_TOOL,
  ColdTierHotDropAuthorizationError,
  ColdTierObjectStoreRestoreTarget,
  InMemoryColdTierObjectStore,
  InMemoryColdTierRestoreTarget,
  assessColdTierHotDropAuthorization,
  coldTierDropInputHash,
  createSupabaseColdTierHotPartitionDropExecutor,
  dropColdTierHotPartitionOnStore,
  listColdTierManifests,
  restoreColdEvidencePartitionOnStore,
  sealColdEvidencePartitionFromStore,
  sealColdEvidencePartitionOnStore,
  type ColdEvidenceRow,
  type ColdTierHotColdCoverage,
  type ColdTierManifest
} from "../src/data-lifecycle/cold-tier.js";
import { createLifecycleHold } from "../src/data-lifecycle/plan.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const SYSTEM_AUTHORITY_ID = `system-maintenance:${SCOPE.actorId}`;

function rows(): ColdEvidenceRow[] {
  return [
    {
      id: "receipt_a",
      occurredAt: "2025-01-01T00:00:00.000Z",
      toolName: "hub_context",
      receiptHash: "hash_a"
    },
    {
      id: "receipt_b",
      occurredAt: "2025-01-31T23:59:59.000Z",
      toolName: "hub_workflow",
      receiptHash: "hash_b"
    }
  ];
}

function deferredSignal() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

class GatedRestoreObjectStore extends InMemoryColdTierObjectStore {
  readonly putPaths: string[] = [];
  readonly getPaths: string[] = [];
  private nextGate?: { entered: ReturnType<typeof deferredSignal>; settled: ReturnType<typeof deferredSignal> };

  gateNextPut() {
    const entered = deferredSignal();
    const settled = deferredSignal();
    this.nextGate = { entered, settled };
    return { entered: entered.promise, release: settled.resolve, fail: settled.reject };
  }

  override async put(path: string, bytes: Uint8Array): Promise<void> {
    this.putPaths.push(path);
    const gate = this.nextGate;
    this.nextGate = undefined;
    if (gate) {
      gate.entered.resolve();
      await gate.settled.promise;
    }
    await super.put(path, bytes);
  }

  override async get(path: string): Promise<Uint8Array> {
    this.getPaths.push(path);
    return super.get(path);
  }
}

describe("batch6 restore target awaited-put boundaries", () => {
  function replacementRows(): ColdEvidenceRow[] {
    return rows().map((row) => ({ ...row, id: `${row.id}_replacement`, receiptHash: "replacement_hash" }));
  }

  it("rejects a competing write while the actual object put is pending", async () => {
    const objects = new GatedRestoreObjectStore();
    const target = new ColdTierObjectStoreRestoreTarget("isolated:batch6-write", objects);
    const gate = objects.gateNextPut();
    const pending = target.write(rows());
    await gate.entered;
    try {
      await expect(target.write(replacementRows())).rejects.toThrow(/write.*in progress/i);
      expect(objects.putPaths).toHaveLength(1);
    } finally {
      gate.release();
      await pending;
    }
    expect(await target.read()).toEqual(rows());
    await target.write(replacementRows());
    expect(await target.read()).toEqual(replacementRows());
  });

  it("refuses a read during the actual object put before attempting object lookup", async () => {
    const objects = new GatedRestoreObjectStore();
    const target = new ColdTierObjectStoreRestoreTarget("isolated:batch6-read", objects);
    const gate = objects.gateNextPut();
    const pending = target.write(rows());
    await gate.entered;
    try {
      await expect(target.read()).rejects.toThrow(/write.*in progress/i);
      expect(objects.getPaths).toEqual([]);
    } finally {
      gate.release();
      await pending;
    }
    expect(await target.read()).toEqual(rows());
  });

  it("does not publish a rejected first put and releases the target for a retry", async () => {
    const objects = new GatedRestoreObjectStore();
    const target = new ColdTierObjectStoreRestoreTarget("isolated:batch6-rejected", objects);
    const gate = objects.gateNextPut();
    const failure = new Error("controlled restore upload failure");
    const settled = target.write(rows()).then(() => undefined, (error: unknown) => error);
    await gate.entered;
    gate.fail(failure);
    expect(await settled).toBe(failure);
    await expect(target.read()).rejects.toThrow(/has not been written/i);
    expect(objects.getPaths).toEqual([]);
    expect(objects.objects.size).toBe(0);
    await target.write(replacementRows());
    expect(await target.read()).toEqual(replacementRows());
  });

  it("preserves the committed restore snapshot when a replacement put rejects", async () => {
    const objects = new GatedRestoreObjectStore();
    const target = new ColdTierObjectStoreRestoreTarget("isolated:batch6-replacement", objects);
    await target.write(rows());
    const committedPaths = [...objects.objects.keys()];
    const gate = objects.gateNextPut();
    const failure = new Error("controlled replacement upload failure");
    const settled = target.write(replacementRows()).then(() => undefined, (error: unknown) => error);
    await gate.entered;
    gate.fail(failure);
    expect(await settled).toBe(failure);
    expect(await target.read()).toEqual(rows());
    expect([...objects.objects.keys()]).toEqual(committedPaths);
    await target.write(replacementRows());
    expect(await target.read()).toEqual(replacementRows());
  });

  it("retains immutable same-content retries and caller row ownership", async () => {
    const objects = new GatedRestoreObjectStore();
    const target = new ColdTierObjectStoreRestoreTarget("isolated:batch6-idempotent", objects);
    const input = rows().reverse();
    const before = structuredClone(input);
    await target.write(input);
    await target.write(rows());
    expect(await target.read()).toEqual(rows());
    expect(input).toEqual(before);
    expect(objects.objects.size).toBe(1);
  });
});

class PersistThenFailReadObjectStore extends InMemoryColdTierObjectStore {
  readonly successfulPuts = new Map<string, number>();
  private failRead?: (path: string) => boolean;

  failNextMatchingRead(predicate: (path: string) => boolean): void {
    this.failRead = predicate;
  }

  override async put(path: string, bytes: Uint8Array): Promise<void> {
    await super.put(path, bytes);
    this.successfulPuts.set(path, (this.successfulPuts.get(path) ?? 0) + 1);
  }

  override async get(path: string): Promise<Uint8Array> {
    if (this.failRead?.(path)) {
      this.failRead = undefined;
      throw new Error(`Transient cold-tier read failure for ${path}.`);
    }
    return super.get(path);
  }
}

async function sealedAndRestored(schemaVersion = "tool_call_receipts.safe.v1") {
  const store = new InMemoryHubStore(createDemoDataset());
  const objects = new InMemoryColdTierObjectStore();
  const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
    ...SCOPE,
    registryId: "table:tool_call_receipts",
    partitionKey: "2025-01",
    schemaVersion,
    rows: rows(),
    sourceReceiptIds: rows().map((row) => row.id),
    now: "2026-07-24T00:00:00.000Z"
  });
  const restored = await restoreColdEvidencePartitionOnStore(
    store,
    objects,
    new InMemoryColdTierRestoreTarget("isolated:drill-a"),
    {
      ...SCOPE,
      manifestId: sealed.manifest.id,
      now: "2026-07-24T00:05:00.000Z"
    }
  );
  return { store, objects, sealed, restored };
}

function completeHotColdCoverage(manifest: ColdTierManifest): ColdTierHotColdCoverage {
  const integrity = {
    rowCount: manifest.rowCount,
    contentHash: manifest.contentHash,
    merkleRoot: manifest.merkleRoot,
    rowIdsHash: manifest.rowIdsHash
  };
  return {
    version: "cold-tier-hot-cold-coverage.v1",
    status: "verified",
    verifiedAt: "2026-07-24T00:06:00.000Z",
    hot: { ...integrity },
    cold: { ...integrity }
  };
}

function appendHypotheticalSafeV2Coverage(
  store: InMemoryHubStore,
  manifest: ColdTierManifest
): ColdTierManifest {
  const complete = {
    ...manifest,
    schemaVersion: "tool_call_receipts.safe.v2",
    hotColdCoverage: completeHotColdCoverage(manifest)
  } satisfies ColdTierManifest;
  store.appendReceipt(createReceipt({
    workspaceId: complete.workspaceId,
    projectId: complete.projectId,
    actorId: SCOPE.actorId,
    toolName: "hub_lifecycle_verify_hot_cold_coverage",
    riskLevel: "read",
    status: "executed",
    completedAt: complete.hotColdCoverage.verifiedAt,
    input: { manifestId: complete.id, manifestHash: complete.manifestHash },
    outputHash: complete.manifestHash,
    metadata: {
      coldTierManifest: complete,
      coldTierOperationKey: `cold-tier-coverage:${complete.id}:${complete.manifestHash}`
    }
  }));
  return complete;
}

function approveHotDrop(store: InMemoryHubStore, manifest: ColdTierManifest) {
  // Request and decide on the fixture's own timeline. A decision clock may not precede its
  // request, so the request is stamped at the same fixture instant instead of the wall clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-24T00:07:00.000Z"));
  try {
    const { approval } = store.requestApproval({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      toolName: COLD_TIER_DROP_TOOL,
      riskLevel: "destructive",
      reason: "approved cold-tier pilot drop",
      inputHash: coldTierDropInputHash(manifest)
    });
    store.decideApproval({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "restore evidence verified",
      ownerOverride: true,
      now: "2026-07-24T00:07:00.000Z"
    });
    return approval;
  } finally {
    vi.useRealTimers();
  }
}

describe("immutable evidence cold tier", () => {
  it("seals a closed receipt partition through the durable store reader", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      readColdEvidencePartition: () => Promise<{
        rows: ColdEvidenceRow[];
        sourceReceiptIds: string[];
      }>;
    };
    let reads = 0;
    store.readColdEvidencePartition = async () => {
      reads += 1;
      return {
        rows: rows(),
        sourceReceiptIds: ["receipt_project_context"]
      };
    };
    const result = await sealColdEvidencePartitionFromStore(
      store,
      new InMemoryColdTierObjectStore(),
      {
        ...SCOPE,
        registryId: "table:tool_call_receipts",
        partitionKey: "2025-01",
        now: "2026-07-24T00:00:00.000Z"
      }
    );
    expect(reads).toBe(1);
    expect(result.manifest).toMatchObject({
      status: "upload-verified",
      schemaVersion: "tool_call_receipts.safe.v1",
      rowCount: 2
    });
    expect(assessColdTierHotDropAuthorization(result.manifest)).toMatchObject({
      status: "denied",
      reason: "safe_v1_cannot_authorize_hot_drop"
    });
  });

  it("seals, uploads, reads back, and records a count/hash/schema manifest", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const result = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });

    expect(result.manifest).toMatchObject({
      status: "upload-verified",
      rowCount: 2,
      schemaVersion: "tool_call_receipts.v1",
      storageProvider: "supabase-storage",
      encryption: "provider-managed-at-rest"
    });
    expect(result.manifest.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.merkleRoot).toMatch(/^[a-f0-9]{64}$/);
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toHaveLength(1);

    const repeated = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:01:00.000Z"
    });
    expect(repeated.existing).toBe(true);
    expect(repeated.manifest.id).toBe(result.manifest.id);
  });

  it("fails closed on upload/readback failure and never reports a verified manifest", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    objects.get = async () => new TextEncoder().encode("corrupted");
    const result = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(result.manifest.status).toBe("upload-failed");
    expect(result.receipt.status).toBe("failed");
  });

  it("converges an archive retry when the immutable upload persisted before a transient readback failure", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new PersistThenFailReadObjectStore();
    objects.failNextMatchingRead(() => true);
    const input = {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"]
    };

    const failed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...input,
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(failed.manifest.status).toBe("upload-failed");
    expect(failed.error).toMatch(/Transient cold-tier read failure/);
    const persisted = Uint8Array.from(objects.objects.get(failed.manifest.objectPath)!);

    const retried = await sealColdEvidencePartitionOnStore(store, objects, {
      ...input,
      now: "2026-07-24T00:01:00.000Z"
    });
    expect(retried).toMatchObject({
      existing: false,
      manifest: {
        id: failed.manifest.id,
        status: "upload-verified"
      },
      receipt: { status: "executed" }
    });
    expect(objects.successfulPuts.get(failed.manifest.objectPath)).toBe(1);
    expect(objects.objects.get(failed.manifest.objectPath)).toEqual(persisted);
  });

  it("fails an archive seal when a deterministic object path contains divergent bytes", async () => {
    const objects = new InMemoryColdTierObjectStore();
    const input = {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    };
    const seeded = await sealColdEvidencePartitionOnStore(
      new InMemoryHubStore(createDemoDataset()),
      objects,
      input
    );
    const divergent = new TextEncoder().encode("divergent immutable archive");
    objects.objects.set(seeded.manifest.objectPath, divergent);

    const conflicted = await sealColdEvidencePartitionOnStore(
      new InMemoryHubStore(createDemoDataset()),
      objects,
      input
    );
    expect(conflicted.manifest.status).toBe("upload-failed");
    expect(conflicted.receipt.status).toBe("failed");
    expect(conflicted.error).toMatch(/existing bytes do not match the intended content hash and byte count/);
    expect(objects.objects.get(seeded.manifest.objectPath)).toEqual(divergent);
  });

  it("restores into an isolated target, verifies it, and deduplicates a repeated drill", async () => {
    const { store, objects, sealed, restored } = await sealedAndRestored();
    expect(restored.manifest.lastRestore).toMatchObject({
      targetId: "isolated:drill-a",
      status: "verified",
      rowCount: 2
    });
    const repeated = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new InMemoryColdTierRestoreTarget("isolated:drill-a"),
      {
        ...SCOPE,
        manifestId: sealed.manifest.id,
        now: "2026-07-24T00:10:00.000Z"
      }
    );
    expect(repeated.existing).toBe(true);
  });

  it("converges a restore retry when the immutable drill write persisted before a transient readback failure", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new PersistThenFailReadObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });
    objects.failNextMatchingRead((path) => path.startsWith("restore-drills/"));

    const failed = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new ColdTierObjectStoreRestoreTarget("isolated:retry-drill", objects),
      { ...SCOPE, manifestId: sealed.manifest.id, now: "2026-07-24T00:05:00.000Z" }
    );
    expect(failed.manifest.status).toBe("restore-failed");
    expect(failed.error).toMatch(/Transient cold-tier read failure/);
    const restorePath = [...objects.objects.keys()]
      .find((path) => path.startsWith("restore-drills/isolated-retry-drill/"))!;
    const persisted = Uint8Array.from(objects.objects.get(restorePath)!);

    const retried = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new ColdTierObjectStoreRestoreTarget("isolated:retry-drill", objects),
      { ...SCOPE, manifestId: sealed.manifest.id, now: "2026-07-24T00:10:00.000Z" }
    );
    expect(retried).toMatchObject({
      existing: false,
      manifest: {
        status: "restore-verified",
        lastRestore: {
          targetId: "isolated:retry-drill",
          status: "verified",
          rowCount: 2
        }
      },
      receipt: { status: "executed" }
    });
    expect(objects.successfulPuts.get(restorePath)).toBe(1);
    expect(objects.objects.get(restorePath)).toEqual(persisted);
  });

  it("fails a restore when its deterministic drill path contains divergent bytes", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });
    const targetId = "isolated:divergent-drill";
    await new ColdTierObjectStoreRestoreTarget(targetId, objects).write(rows());
    const restorePath = [...objects.objects.keys()]
      .find((path) => path.startsWith("restore-drills/isolated-divergent-drill/"))!;
    const divergent = new TextEncoder().encode("divergent immutable restore");
    objects.objects.set(restorePath, divergent);

    const restored = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new ColdTierObjectStoreRestoreTarget(targetId, objects),
      { ...SCOPE, manifestId: sealed.manifest.id, now: "2026-07-24T00:05:00.000Z" }
    );
    expect(restored.manifest.status).toBe("restore-failed");
    expect(restored.receipt.status).toBe("failed");
    expect(restored.error).toMatch(/existing bytes do not match the intended content hash and byte count/);
    expect(objects.objects.get(restorePath)).toEqual(divergent);
  });

  it("persists restore-drill rows into an isolated immutable object-store target", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });
    const restored = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new ColdTierObjectStoreRestoreTarget("isolated:object-drill", objects),
      { ...SCOPE, manifestId: sealed.manifest.id, now: "2026-07-24T00:05:00.000Z" }
    );
    expect(restored.manifest.status).toBe("restore-verified");
    expect([...objects.objects.keys()]).toEqual(expect.arrayContaining([
      expect.stringMatching(/^restore-drills\/isolated-object-drill\//)
    ]));
  });

  it("rejects object corruption during restore and preserves the hot-drop lock", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: ["receipt_project_context"],
      now: "2026-07-24T00:00:00.000Z"
    });
    objects.objects.set(sealed.manifest.objectPath, new TextEncoder().encode("corrupted"));
    const restored = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new InMemoryColdTierRestoreTarget("isolated:corrupt"),
      { ...SCOPE, manifestId: sealed.manifest.id, now: "2026-07-24T00:05:00.000Z" }
    );
    expect(restored.manifest.status).toBe("restore-failed");
    await expect(dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async () => ({ droppedRows: 2 })
    }, {
      ...SCOPE,
      manifestId: sealed.manifest.id,
      approvalId: "approval_missing",
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    })).rejects.toThrow(/successful isolated restore/);
  });

  it("blocks held partitions before invoking the destructive executor", async () => {
    const { store, restored } = await sealedAndRestored();
    createLifecycleHold(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      registryId: restored.manifest.registryId,
      reason: "litigation",
      createdBy: SCOPE.actorId,
      createdAt: "2026-07-24T00:06:00.000Z"
    });
    let invoked = false;
    await expect(dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async () => {
        invoked = true;
        return { droppedRows: 2 };
      }
    }, {
      ...SCOPE,
      manifestId: restored.manifest.id,
      approvalId: "approval_missing",
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    })).rejects.toThrow(/lifecycle hold/);
    expect(invoked).toBe(false);
  });

  it.each([
    {
      label: "caller-supplied authority without trusted runtime binding",
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: undefined,
      error: /trusted system maintenance actor configuration/
    },
    {
      label: "fabricated authority id despite a trusted actor binding",
      systemAuthorityId: "system:lifecycle",
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      error: /must be derived from trusted runtime configuration/
    }
  ])("rejects $label before invoking the destructive executor", async ({
    systemAuthorityId,
    trustedSystemMaintenanceActorId,
    error
  }) => {
    const { store, restored } = await sealedAndRestored();
    let invoked = false;
    await expect(dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async () => {
        invoked = true;
        return { droppedRows: 2 };
      }
    }, {
      ...SCOPE,
      manifestId: restored.manifest.id,
      approvalId: "approval_missing",
      systemAuthorityId,
      trustedSystemMaintenanceActorId,
      now: "2026-07-24T00:10:00.000Z"
    })).rejects.toThrow(error);
    expect(invoked).toBe(false);
  });

  it("denies safe-v1 before deletion despite trusted authority and an owner-override approval", async () => {
    const { store, restored } = await sealedAndRestored();
    const approval = approveHotDrop(store, restored.manifest);
    const receiptIdsBefore = store.snapshot().receipts.map((receipt) => receipt.id);
    let invoked = false;

    const error = await dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async () => {
        invoked = true;
        return { droppedRows: 2 };
      }
    }, {
      ...SCOPE,
      manifestId: restored.manifest.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    }).then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(ColdTierHotDropAuthorizationError);
    expect(error).toMatchObject({
      name: "ColdTierHotDropAuthorizationError",
      status: "denied",
      reason: "safe_v1_cannot_authorize_hot_drop"
    });
    expect((error as Error).message).toMatch(
      /^Cold-tier hot drop denied \[safe_v1_cannot_authorize_hot_drop\]: safe-v1 omits actor, session, and full-hash inputs required to reconstruct deleted receipts\.$/
    );
    expect(invoked).toBe(false);
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual(receiptIdsBefore);
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approval.id)?.consumedAt)
      .toBeUndefined();
  });

  it("does not let a caller-supplied safe-v2 label bypass missing hot+cold coverage", async () => {
    const { store, restored } = await sealedAndRestored("tool_call_receipts.safe.v2");
    const approval = approveHotDrop(store, restored.manifest);
    let invoked = false;

    const error = await dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async () => {
        invoked = true;
        return { droppedRows: 2 };
      }
    }, {
      ...SCOPE,
      manifestId: restored.manifest.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    }).then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(ColdTierHotDropAuthorizationError);
    expect(error).toMatchObject({
      status: "denied",
      reason: "hot_cold_coverage_unverified"
    });
    expect(invoked).toBe(false);
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approval.id)?.consumedAt)
      .toBeUndefined();
  });

  it.each([
    {
      label: "missing coverage attestation",
      coverage: undefined
    },
    {
      label: "mismatched cold content hash",
      coverage: (manifest: ColdTierManifest) => ({
        ...completeHotColdCoverage(manifest),
        cold: {
          ...completeHotColdCoverage(manifest).cold,
          contentHash: "f".repeat(64)
        }
      })
    }
  ])("denies a future artifact with $label", async ({ coverage }) => {
    const { restored } = await sealedAndRestored();
    const manifest = {
      ...restored.manifest,
      schemaVersion: "tool_call_receipts.safe.v2",
      hotColdCoverage: typeof coverage === "function" ? coverage(restored.manifest) : coverage
    } satisfies ColdTierManifest;
    expect(assessColdTierHotDropAuthorization(manifest)).toMatchObject({
      status: "denied",
      reason: "hot_cold_coverage_unverified"
    });
  });

  it.each(["pending", "rejected"] as const)("refuses a %s approval even with complete safe-v2 evidence", async (status) => {
    const { store, restored } = await sealedAndRestored();
    const complete = appendHypotheticalSafeV2Coverage(store, restored.manifest);
    const approval = approveHotDrop(store, complete);
    store.snapshot().approvals.find((candidate) => candidate.id === approval.id)!.status = status;
    const dropExactPartition = vi.fn(async () => ({ droppedRows: 2 }));
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(dropColdTierHotPartitionOnStore(store, { dropExactPartition }, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    })).rejects.toThrow(`drop approval is ${status}, not approved`);
    expect(dropExactPartition).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(approval.consumedAt).toBeUndefined();
  });

  it.each(["not-a-date", "", "2026-07-24T00:09:59.000Z"])("refuses invalid or expired approval expiry %j before deleting", async (expiresAt) => {
    const { store, restored } = await sealedAndRestored();
    const complete = appendHypotheticalSafeV2Coverage(store, restored.manifest);
    const approval = approveHotDrop(store, complete);
    store.snapshot().approvals.find((candidate) => candidate.id === approval.id)!.expiresAt = expiresAt;
    const dropExactPartition = vi.fn(async () => ({ droppedRows: 2 }));
    const receiptsBefore = store.snapshot().receipts.length;

    await expect(dropColdTierHotPartitionOnStore(store, { dropExactPartition }, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    })).rejects.toThrow(/drop approval.*(?:invalid|expired)/);
    expect(dropExactPartition).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    expect(approval.consumedAt).toBeUndefined();
  });

  it.each([
    ["null-prototype rejection", () => Object.create(null)],
    ["hostile coercion", () => ({ toString() { throw new Error("coercion must not escape"); } })],
    ["throwing message getter", () => Object.defineProperty(new Error(), "message", {
      get() { throw new Error("message getter must not escape"); }
    })],
    ["throwing conflict status getter", () => Object.defineProperty({}, "status", {
      get() { throw new Error("status getter must not escape"); }
    })]
  ])("records failed uploads honestly for %s", async (_label, makeError) => {
    const store = new InMemoryHubStore(createDemoDataset());
    class FailingObjectStore extends InMemoryColdTierObjectStore {
      override async put(): Promise<void> { throw makeError(); }
    }
    const result = await sealColdEvidencePartitionOnStore(store, new FailingObjectStore(), {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.safe.v1",
      rows: rows(),
      sourceReceiptIds: rows().map((row) => row.id),
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(result.manifest.status).toBe("upload-failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.error).toEqual(expect.any(String));
    expect(result.error!.length).toBeGreaterThan(0);
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([result.manifest]);
  });

  it("lets a hypothetical complete safe-v2 artifact reach the existing approved drop branch", async () => {
    const { store, restored } = await sealedAndRestored();
    const complete = appendHypotheticalSafeV2Coverage(store, restored.manifest);
    expect(assessColdTierHotDropAuthorization(complete)).toMatchObject({
      status: "allowed",
      artifactVersion: 2
    });
    const approval = approveHotDrop(store, complete);

    const result = await dropColdTierHotPartitionOnStore(store, {
      dropExactPartition: async (input) => {
        expect(input).toMatchObject({
          manifestId: complete.id,
          expectedRowCount: 2,
          expectedContentHash: complete.contentHash,
          expectedRowIdsHash: complete.rowIdsHash
        });
        return { droppedRows: 2 };
      }
    }, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    });
    expect(result.manifest.status).toBe("dropped");
    expect(result.receipt.riskLevel).toBe("destructive");
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approval.id)?.consumedAt)
      .toBe("2026-07-24T00:10:00.000Z");
  });

  it("keeps a dropped partition terminal across later successful and failed restore drills", async () => {
    const { store, objects, restored } = await sealedAndRestored("tool_call_receipts.safe.v2");
    const complete = appendHypotheticalSafeV2Coverage(store, restored.manifest);
    const approval = approveHotDrop(store, complete);
    let dropCalls = 0;
    const executor = {
      dropExactPartition: async () => {
        dropCalls += 1;
        return { droppedRows: complete.rowCount };
      }
    };

    const dropped = await dropColdTierHotPartitionOnStore(store, executor, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:10:00.000Z"
    });
    expect(dropped.manifest).toMatchObject({
      status: "dropped",
      droppedAt: "2026-07-24T00:10:00.000Z"
    });

    const hotReceipts = structuredClone(store.snapshot().receipts);
    const successTarget = new InMemoryColdTierRestoreTarget("isolated:post-drop-success");
    const verified = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      successTarget,
      { ...SCOPE, manifestId: complete.id, now: "2026-07-24T00:15:00.000Z" }
    );
    expect(verified.manifest).toMatchObject({
      status: "dropped",
      droppedAt: "2026-07-24T00:10:00.000Z",
      lastRestore: { targetId: "isolated:post-drop-success", status: "verified" }
    });
    expect(verified.receipt.status).toBe("executed");
    expect(dropped.receipt.completedAt).toBe("2026-07-24T00:10:00.000Z");
    expect(verified.receipt.completedAt).toBe("2026-07-24T00:15:00.000Z");
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([verified.manifest]);
    expect(await successTarget.read()).toEqual(rows());
    expect(store.snapshot().receipts.slice(0, hotReceipts.length)).toEqual(hotReceipts);

    const replayTarget = new InMemoryColdTierRestoreTarget(successTarget.id);
    const receiptCount = store.snapshot().receipts.length;
    const replayed = await restoreColdEvidencePartitionOnStore(store, objects, replayTarget, {
      ...SCOPE, manifestId: complete.id, now: "2026-07-24T00:16:00.000Z"
    });
    expect(replayed).toMatchObject({ existing: true, receipt: { id: verified.receipt.id } });
    expect(await replayTarget.read()).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);

    const repeatedDrop = await dropColdTierHotPartitionOnStore(store, executor, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:20:00.000Z"
    });
    expect(repeatedDrop.existing).toBe(true);
    expect(repeatedDrop.receipt.id).toBe(dropped.receipt.id);
    expect(dropCalls).toBe(1);

    objects.objects.set(complete.objectPath, new TextEncoder().encode("corrupted"));
    const failed = await restoreColdEvidencePartitionOnStore(
      store,
      objects,
      new InMemoryColdTierRestoreTarget("isolated:post-drop-failure"),
      { ...SCOPE, manifestId: complete.id, now: "2026-07-24T00:25:00.000Z" }
    );
    expect(failed.manifest).toMatchObject({
      status: "dropped",
      droppedAt: "2026-07-24T00:10:00.000Z",
      lastRestore: { targetId: "isolated:post-drop-failure", status: "failed" }
    });
    expect(failed.receipt.status).toBe("failed");
    expect(failed.receipt.completedAt).toBe("2026-07-24T00:25:00.000Z");
    expect(failed.error).toMatch(/content hash or byte count/);
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([failed.manifest]);

    const dropAfterFailure = await dropColdTierHotPartitionOnStore(store, executor, {
      ...SCOPE,
      manifestId: complete.id,
      approvalId: approval.id,
      systemAuthorityId: SYSTEM_AUTHORITY_ID,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-24T00:30:00.000Z"
    });
    expect(dropAfterFailure).toMatchObject({
      existing: true,
      manifest: failed.manifest,
      receipt: { id: dropped.receipt.id }
    });
    expect(dropCalls).toBe(1);
    expect(store.snapshot().approvals.find((candidate) => candidate.id === approval.id)?.consumedAt)
      .toBe("2026-07-24T00:10:00.000Z");
  });

  it.each(["corrupt archive", "incomplete target"] as const)(
    "keeps a dropped partition terminal when its first post-drop restore has a %s",
    async (failure) => {
      const { store, objects, restored } = await sealedAndRestored("tool_call_receipts.safe.v2");
      const complete = appendHypotheticalSafeV2Coverage(store, restored.manifest);
      const approval = approveHotDrop(store, complete);
      let dropCalls = 0;
      const executor = {
        dropExactPartition: async () => {
          dropCalls += 1;
          return { droppedRows: complete.rowCount };
        }
      };
      const dropInput = {
        ...SCOPE,
        manifestId: complete.id,
        approvalId: approval.id,
        systemAuthorityId: SYSTEM_AUTHORITY_ID,
        trustedSystemMaintenanceActorId: SCOPE.actorId,
        now: "2026-07-24T00:10:00.000Z"
      };
      const dropped = await dropColdTierHotPartitionOnStore(store, executor, dropInput);
      const target = new InMemoryColdTierRestoreTarget("isolated:post-drop-first-failure");
      if (failure === "corrupt archive") {
        objects.objects.set(complete.objectPath, new TextEncoder().encode("corrupted"));
      } else {
        const writeTarget = target.write.bind(target);
        target.write = async (restoredRows) => writeTarget(restoredRows.slice(0, 1));
      }

      const failed = await restoreColdEvidencePartitionOnStore(store, objects, target, {
        ...SCOPE, manifestId: complete.id, now: "2026-07-24T00:15:00.000Z"
      });
      expect(failed.manifest).toMatchObject({
        status: "dropped",
        droppedAt: "2026-07-24T00:10:00.000Z",
        dropApprovalId: approval.id,
        lastRestore: {
          targetId: target.id,
          status: "failed",
          rowCount: 0,
          verifiedAt: "2026-07-24T00:15:00.000Z"
        }
      });
      expect(failed.receipt).toMatchObject({
        status: "failed",
        completedAt: "2026-07-24T00:15:00.000Z",
        metadata: { coldTierManifest: failed.manifest }
      });
      expect(failed.error).toMatch(failure === "corrupt archive"
        ? /Cold-tier object content hash or byte count does not match its manifest\./
        : /Isolated restore row count, content hash, or Merkle root does not match the manifest\./);
      if (failure === "corrupt archive") expect(await target.read()).toEqual([]);
      expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([failed.manifest]);

      const repeated = await dropColdTierHotPartitionOnStore(store, executor, {
        ...dropInput, now: "2026-07-24T00:20:00.000Z"
      });
      expect(repeated).toMatchObject({
        existing: true, manifest: failed.manifest, receipt: { id: dropped.receipt.id }
      });
      expect(dropCalls).toBe(1);
    }
  );

  it("routes the verified manifest identity to the transactional Supabase drop RPC", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const executor = createSupabaseColdTierHotPartitionDropExecutor({
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return { data: 2, error: null };
      }
    } as never);
    await expect(executor.dropExactPartition({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      manifestId: "manifest_fixture",
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      objectPath: "workspaces/ws_demo/projects/proj_serai/table_tool_call_receipts/2025-01/manifest_fixture.json",
      expectedRowCount: 2,
      expectedContentHash: "a".repeat(64),
      expectedRowIdsHash: "b".repeat(64),
      manifestHash: "c".repeat(64)
    })).resolves.toEqual({ droppedRows: 2 });
    expect(calls).toEqual([{
      name: "drop_frozen_tool_receipt_partition",
      args: {
        p_workspace_id: SCOPE.workspaceId,
        p_project_id: SCOPE.projectId,
        p_manifest_id: "manifest_fixture",
        p_registry_id: "table:tool_call_receipts",
        p_partition_key: "2025-01",
        p_object_path: "workspaces/ws_demo/projects/proj_serai/table_tool_call_receipts/2025-01/manifest_fixture.json",
        p_expected_row_count: 2,
        p_expected_row_ids_hash: "b".repeat(64),
        p_manifest_hash: "c".repeat(64)
      }
    }]);
  });

  it("rejects raw encrypted payload fields and secret-looking values before upload", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    await expect(sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: [{
        id: "receipt_bad",
        occurredAt: "2025-01-01T00:00:00.000Z",
        ciphertext: "must never archive"
      }],
      sourceReceiptIds: ["receipt_project_context"]
    })).rejects.toThrow(/forbidden raw payload field/);
  });

  it("refuses to publish an empty partition and exposes only nonempty archive integrity", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const input = {
      ...SCOPE, registryId: "table:tool_call_receipts", partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.safe.v1", sourceReceiptIds: rows().map((row) => row.id)
    };
    const before = store.snapshot().receipts.length;
    await expect(sealColdEvidencePartitionOnStore(store, objects, { ...input, rows: [] }))
      .rejects.toThrow("Cold evidence partition requires at least one row.");
    expect(store.snapshot().receipts).toHaveLength(before);
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, { ...input, rows: rows() });
    expect(sealed.manifest.rowCount).toBe(2);
    expect(sealed.manifest.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    const publicSurface = await import("../src/index.js");
    expect(publicSurface).not.toHaveProperty("merkleRoot");
  });
});


describe("cold-tier manifest receipt ordering", () => {
  it.each([
    ["receipt_A", "receipt_a"],
    ["receipt_e\u0301", "receipt_é"],
    ["receipt_-", "receipt__"]
  ])("uses descending binary receipt IDs for equal instants and sequences: %s / %s", async (lowerId, higherId) => {
    const { store, restored } = await sealedAndRestored();
    const lower = { ...restored.receipt, id: lowerId, sequence: 7 };
    const higher = {
      ...restored.receipt, id: higherId, sequence: 7,
      completedAt: "2026-07-24T01:05:00.000+01:00",
      metadata: { ...restored.receipt.metadata, coldTierManifest: { ...restored.manifest, status: "sealed" as const } }
    };
    for (const receipts of [[lower, higher], [higher, lower]]) {
      const dataset = { ...store.snapshot(), receipts };
      const before = structuredClone(dataset.receipts);
      expect(listColdTierManifests(dataset, SCOPE)).toEqual([higher.metadata.coldTierManifest]);
      expect(dataset.receipts).toEqual(before);
    }
  });

  it("keeps the existing absent-sequence fallback to zero regardless of receipt order", async () => {
    const sequence = undefined;
    const { store, restored } = await sealedAndRestored();
    const fallback = {
      ...restored.receipt, id: "receipt_z", sequence,
      metadata: { ...restored.receipt.metadata, coldTierManifest: { ...restored.manifest, status: "sealed" as const } }
    };
    for (const finiteSequence of [0, 1]) {
      const finite = { ...restored.receipt, id: "receipt_A", sequence: finiteSequence };
      const expected = finiteSequence === 0 ? fallback.metadata.coldTierManifest : restored.manifest;
      for (const receipts of [[fallback, finite], [finite, fallback]]) {
        expect(listColdTierManifests({ ...store.snapshot(), receipts }, SCOPE)).toEqual([expected]);
      }
    }
  });

  it("keeps instant precedence above sequence and receipt ID across all permutations", async () => {
    const { store, restored } = await sealedAndRestored();
    const older = {
      ...restored.receipt, id: "receipt_z", sequence: 99,
      completedAt: "2026-07-24T00:04:59.999999999Z",
      metadata: { ...restored.receipt.metadata, coldTierManifest: { ...restored.manifest, status: "sealed" as const } }
    };
    const lowerSequence = { ...older, id: "receipt_y", sequence: 1, completedAt: restored.receipt.completedAt };
    const latest = { ...restored.receipt, id: "receipt_A", sequence: 2 };
    for (const receipts of [
      [older, lowerSequence, latest], [older, latest, lowerSequence],
      [lowerSequence, older, latest], [lowerSequence, latest, older],
      [latest, older, lowerSequence], [latest, lowerSequence, older]
    ]) {
      expect(listColdTierManifests({ ...store.snapshot(), receipts }, SCOPE)).toEqual([restored.manifest]);
    }
  });
});


describe("Cold Tier & Evidence edge cases", () => {
  it("sealColdEvidencePartitionOnStore should not crash with TypeError if registryId is null", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const objectStore = new InMemoryColdTierObjectStore();
    
    await expect(sealColdEvidencePartitionOnStore(store, objectStore, {
      ...SCOPE,
      registryId: null as any,
      partitionKey: "2024-05",
      schemaVersion: "tool_call_receipts.safe.v1",
      rows: [{ id: "123", occurredAt: "2024-05-01T00:00:00Z" }],
      sourceReceiptIds: ["123"]
    })).rejects.toThrow("Cold-tier registryId is required.");
  });
  
  it("sealColdEvidencePartitionOnStore should not crash with TypeError if schemaVersion is numeric", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const objectStore = new InMemoryColdTierObjectStore();
    
    await expect(sealColdEvidencePartitionOnStore(store, objectStore, {
      ...SCOPE,
      registryId: "test-registry",
      partitionKey: "2024-05",
      schemaVersion: 123 as any,
      rows: [{ id: "123", occurredAt: "2024-05-01T00:00:00Z" }],
      sourceReceiptIds: ["123"]
    })).rejects.toThrow("Cold-tier schemaVersion is required.");
  });

  it("readColdEvidenceOnStore should not crash with TypeError if manifestId is undefined", async () => {
    const { readColdEvidenceOnStore } = await import("../src/data-lifecycle/cold-evidence.js");
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    
    await expect(readColdEvidenceOnStore(store, undefined, {
      ...SCOPE,
      manifestId: undefined as any
    })).rejects.toThrow("Cold evidence read requires a manifest id.");
  });

  it("readColdEvidenceOnStore should not crash with TypeError if manifestId is numeric", async () => {
    const { readColdEvidenceOnStore } = await import("../src/data-lifecycle/cold-evidence.js");
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    
    await expect(readColdEvidenceOnStore(store, undefined, {
      ...SCOPE,
      manifestId: 123 as any
    })).rejects.toThrow("Cold evidence read requires a manifest id.");
  });

  it("inspectColdEvidenceCoverageOnStore should not crash if limit is NaN", async () => {
    const { inspectColdEvidenceCoverageOnStore } = await import("../src/data-lifecycle/cold-evidence.js");
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    
    await expect(inspectColdEvidenceCoverageOnStore(store, {
      ...SCOPE,
      limit: NaN as any
    })).rejects.toThrow();
  });

});
