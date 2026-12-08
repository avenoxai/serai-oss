import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryColdTierObjectStore,
  InMemoryColdTierRestoreTarget,
  listColdTierManifests,
  restoreColdEvidencePartitionOnStore,
  sealColdEvidencePartitionFromStore,
  sealColdEvidencePartitionOnStore,
  type ColdEvidenceRow,
  type ColdTierLifecycleStore,
  type ColdTierManifest,
  type ColdTierRestoreTarget
} from "../src/data-lifecycle/cold-tier.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubActor, HubDataset, SeatRole, ToolCallReceipt, UUID, WorkspaceMember } from "../src/types.js";

// B-COLDTIER-SEAT (security, P1). Sealing a cold-tier partition uploads a closed evidence
// partition to immutable storage and records its manifest; restoring one writes the archive into
// an isolated target and moves the manifest's latest status, which is what the hot-partition drop
// reads (restore-verified unlocks it, restore-failed locks it). Both append a write receipt.
// Before the gate, sealColdEvidencePartitionFromStore, sealColdEvidencePartitionOnStore and
// restoreColdEvidencePartitionOnStore checked no seat: any actor (a viewer, an operator, an agent
// with no seat, another tenant's agent) could seal or restore. Only the hot drop was seat-gated.
//
// The rule is the write bar of the janitor apply gate (assertJanitorApplySeat) and of lifecycle
// holds: a write-privileged seat (owner, admin, or editor) in the workspace the call names. It runs
// before any read or write, so a refused seat uploads nothing, appends no receipt, makes no backend
// call and learns nothing about which partitions or manifests exist.

const NOW = "2026-07-24T00:00:00.000Z";
const RESTORE_AT = "2026-07-24T00:05:00.000Z";
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const FOREIGN_WORKSPACE = "ws_cold_seat_foreign";
const SCOPE = { workspaceId: WORKSPACE, projectId: PROJECT } as const;
const REGISTRY = "table:tool_call_receipts";
const PARTITION = "2025-01";

const ACTORS = {
  owner: "agent_codex",
  admin: "agent_cold_admin",
  editor: "agent_cold_editor",
  operator: "agent_cold_operator",
  viewer: "agent_readonly",
  disabledEditor: "agent_cold_disabled_editor",
  seatless: "agent_cold_none",
  foreign: "agent_cold_foreign_owner"
} as const;

type SeatCase = keyof typeof ACTORS;

function seatMessage(action: "seal" | "restore", got: string): string {
  return `Cold-tier ${action} requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may inspect cold-tier manifests but cannot seal or restore them.";
}

function exactly(message: string): RegExp {
  return new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

const REFUSED: ReadonlyArray<[SeatCase, string]> = [
  ["viewer", "viewer"],
  ["operator", "operator"],
  ["disabledEditor", "no active role"],
  ["seatless", "no active role"],
  ["foreign", "no active role"]
];

const WRITING: ReadonlyArray<[SeatCase, SeatRole]> = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["editor", "editor"]
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function member(id: string, userId: string, role: SeatRole, status: WorkspaceMember["status"] = "active", workspaceId = WORKSPACE): WorkspaceMember {
  return { id, workspaceId, userId, role, status, invitedBy: "user_avenox", createdAt: "2026-05-17T12:00:00.000Z" };
}

function actor(dataset: HubDataset, id: string, ownerId: string, workspaceId = WORKSPACE): HubActor {
  const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
  return { ...structuredClone(template), id, ownerId, workspaceId, projectId: workspaceId === WORKSPACE ? PROJECT : undefined, label: id, displayName: id };
}

/**
 * Demo dataset plus one actor per seat case: an admin and an operator member, an agent of the demo
 * editor (user_ayse), an editor whose membership is disabled, an agent whose owning user has no
 * membership, and the owner of a DIFFERENT workspace. The demo owner is agent_codex (user_avenox)
 * and the demo viewer is agent_readonly (user_reader).
 */
function seatedDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.workspaces.push({ ...structuredClone(dataset.workspaces[0]!), id: FOREIGN_WORKSPACE, ownerId: "user_cold_foreign", slug: "cold-seat-foreign", name: "Foreign" });
  dataset.members.push(
    member("member_cold_admin", "user_cold_admin", "admin"),
    member("member_cold_operator", "user_cold_operator", "operator"),
    member("member_cold_disabled", "user_cold_disabled", "editor", "disabled"),
    member("member_cold_foreign", "user_cold_foreign", "owner", "active", FOREIGN_WORKSPACE)
  );
  dataset.actors.push(
    actor(dataset, ACTORS.admin, "user_cold_admin"),
    actor(dataset, ACTORS.editor, "user_ayse"),
    actor(dataset, ACTORS.operator, "user_cold_operator"),
    actor(dataset, ACTORS.disabledEditor, "user_cold_disabled"),
    actor(dataset, ACTORS.seatless, "user_cold_nobody"),
    actor(dataset, ACTORS.foreign, "user_cold_foreign", FOREIGN_WORKSPACE)
  );
  return dataset;
}

function rows(): ColdEvidenceRow[] {
  return [
    { id: "receipt_a", occurredAt: "2025-01-01T00:00:00.000Z", toolName: "hub_context", receiptHash: "hash_a" },
    { id: "receipt_b", occurredAt: "2025-01-31T23:59:59.000Z", toolName: "hub_workflow", receiptHash: "hash_b" }
  ];
}

/** Records every object-store call so a refusal can be shown to touch storage zero times. */
class CountingObjectStore extends InMemoryColdTierObjectStore {
  readonly calls: string[] = [];

  override async put(path: string, bytes: Uint8Array): Promise<void> {
    this.calls.push(`put:${path}`);
    return super.put(path, bytes);
  }

  override async get(path: string): Promise<Uint8Array> {
    this.calls.push(`get:${path}`);
    return super.get(path);
  }
}

/** Records every isolated-target call; optionally fails the write the way a broken target would. */
class CountingRestoreTarget implements ColdTierRestoreTarget {
  readonly isolated = true as const;
  readonly calls: string[] = [];
  private readonly inner: InMemoryColdTierRestoreTarget;

  constructor(readonly id: string, private readonly failWrite = false) {
    this.inner = new InMemoryColdTierRestoreTarget(id);
  }

  async write(rows: ColdEvidenceRow[]): Promise<void> {
    this.calls.push("write");
    if (this.failWrite) throw new Error(`Isolated target ${this.id} rejected the drill write.`);
    return this.inner.write(rows);
  }

  async read(): Promise<ColdEvidenceRow[]> {
    this.calls.push("read");
    return this.inner.read();
  }
}

/** An in-memory store whose durable partition reader counts its calls. */
function readerStore(dataset: HubDataset) {
  const store = new InMemoryHubStore(dataset) as InMemoryHubStore & ColdTierLifecycleStore;
  const reads: string[] = [];
  store.readColdEvidencePartition = async (input) => {
    reads.push(`${input.registryId}:${input.partitionKey}`);
    return { rows: input.partitionKey === PARTITION ? rows() : [], sourceReceiptIds: input.partitionKey === PARTITION ? rows().map((row) => row.id) : [] };
  };
  return { store, reads };
}

function sealRowsAs(
  store: ColdTierLifecycleStore,
  objects: InMemoryColdTierObjectStore,
  actorId: string,
  overrides: Partial<Parameters<typeof sealColdEvidencePartitionOnStore>[2]> = {}
) {
  return sealColdEvidencePartitionOnStore(store, objects, {
    ...SCOPE,
    actorId,
    surface: "cli",
    registryId: REGISTRY,
    partitionKey: PARTITION,
    schemaVersion: "tool_call_receipts.v1",
    rows: rows(),
    sourceReceiptIds: rows().map((row) => row.id),
    now: NOW,
    ...overrides
  });
}

function sealFromStoreAs(
  store: ColdTierLifecycleStore,
  objects: InMemoryColdTierObjectStore,
  actorId: string,
  overrides: Partial<Parameters<typeof sealColdEvidencePartitionFromStore>[2]> = {}
) {
  return sealColdEvidencePartitionFromStore(store, objects, {
    ...SCOPE,
    actorId,
    surface: "cli",
    registryId: REGISTRY,
    partitionKey: PARTITION,
    now: NOW,
    ...overrides
  });
}

function restoreAs(
  store: ColdTierLifecycleStore,
  objects: InMemoryColdTierObjectStore,
  target: ColdTierRestoreTarget,
  actorId: string,
  manifestId: UUID,
  scope: { workspaceId: UUID; projectId?: UUID } = SCOPE
) {
  return restoreColdEvidencePartitionOnStore(store, objects, target, {
    ...scope,
    actorId,
    surface: "cli",
    manifestId,
    now: RESTORE_AT
  });
}

function coldReceipts(store: ColdTierLifecycleStore) {
  return store.snapshot().receipts.filter((receipt) => receipt.metadata?.coldTierManifest !== undefined);
}

function latestManifest(store: ColdTierLifecycleStore, manifestId: UUID): ColdTierManifest | undefined {
  return listColdTierManifests(store.snapshot(), SCOPE).find((manifest) => manifest.id === manifestId);
}

/** Owner-sealed manifest, plus the object-store calls the seal itself made. */
async function ownerSealed(dataset = seatedDataset()) {
  const store = new InMemoryHubStore(dataset);
  const objects = new CountingObjectStore();
  const sealed = await sealRowsAs(store, objects, ACTORS.owner);
  expect(sealed.manifest.status).toBe("upload-verified");
  return { store, objects, sealed, sealCalls: [...objects.calls] };
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  return "resolved";
}

describe("sealColdEvidencePartitionOnStore seat gate", () => {
  it.each(REFUSED)("refuses a %s seat without an upload, a manifest or a receipt", async (seat, got) => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();
    const before = structuredClone(store.snapshot());

    await expect(sealRowsAs(store, objects, ACTORS[seat])).rejects.toThrowError(exactly(seatMessage("seal", got)));

    expect(objects.calls).toEqual([]);
    expect(objects.objects.size).toBe(0);
    expect(store.snapshot()).toEqual(before);
    expect(coldReceipts(store)).toEqual([]);
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([]);
  });

  it.each(WRITING)("lets a %s seat seal a partition", async (seat) => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();

    const sealed = await sealRowsAs(store, objects, ACTORS[seat]);

    expect(sealed).toMatchObject({
      existing: false,
      manifest: { ...SCOPE, registryId: REGISTRY, partitionKey: PARTITION, status: "upload-verified", rowCount: 2 },
      receipt: { toolName: "hub_lifecycle_seal_cold_partition", status: "executed", actorId: ACTORS[seat] }
    });
    expect(objects.objects.has(sealed.manifest.objectPath)).toBe(true);
  });

  it("checks the seat before validating the seal input", async () => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();
    const forbidden = { rows: [{ id: "receipt_bad", occurredAt: "2025-01-01T00:00:00.000Z", ciphertext: "must never archive" }] };

    await expect(sealRowsAs(store, objects, ACTORS.viewer, forbidden))
      .rejects.toThrowError(exactly(seatMessage("seal", "viewer")));
    await expect(sealRowsAs(store, objects, ACTORS.viewer, { registryId: " " }))
      .rejects.toThrowError(exactly(seatMessage("seal", "viewer")));
    // The same malformed input from a writing seat reaches validation.
    await expect(sealRowsAs(store, objects, ACTORS.editor, forbidden)).rejects.toThrow(/forbidden raw payload field/);
    await expect(sealRowsAs(store, objects, ACTORS.editor, { registryId: " " }))
      .rejects.toThrowError(/^Cold-tier registryId is required\.$/);
    expect(objects.calls).toEqual([]);
    expect(coldReceipts(store)).toEqual([]);
  });

  it("refuses a repeated seal of an existing manifest without replaying it", async () => {
    const { store, objects, sealCalls } = await ownerSealed();
    const receipts = store.snapshot().receipts.length;

    await expect(sealRowsAs(store, objects, ACTORS.viewer)).rejects.toThrowError(exactly(seatMessage("seal", "viewer")));

    expect(objects.calls).toEqual(sealCalls);
    expect(store.snapshot().receipts).toHaveLength(receipts);
    // A writing seat still gets the idempotent replay.
    await expect(sealRowsAs(store, objects, ACTORS.editor)).resolves.toMatchObject({ existing: true });
  });

  it("does not read a resource-level write grant as a seat", async () => {
    // The demo viewer holds a write grant on one skill. It is a resource override, not a seat.
    const dataset = seatedDataset();
    expect(dataset.resourcePermissions.some((grant) => grant.userId === "user_reader" && grant.permission === "write"))
      .toBe(true);
    const store = new InMemoryHubStore(dataset);

    await expect(sealRowsAs(store, new CountingObjectStore(), ACTORS.viewer))
      .rejects.toThrowError(exactly(seatMessage("seal", "viewer")));
  });

  it("judges the seat in the workspace the call names", async () => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();
    // The foreign owner may seal its own workspace ...
    const own = await sealColdEvidencePartitionOnStore(store, objects, {
      workspaceId: FOREIGN_WORKSPACE,
      actorId: ACTORS.foreign,
      registryId: REGISTRY,
      partitionKey: PARTITION,
      schemaVersion: "tool_call_receipts.v1",
      rows: rows(),
      sourceReceiptIds: rows().map((row) => row.id),
      now: NOW
    });
    expect(own.manifest).toMatchObject({ workspaceId: FOREIGN_WORKSPACE, status: "upload-verified" });
    // ... but not ws_demo, and the demo owner has no seat in the foreign workspace.
    await expect(sealRowsAs(store, objects, ACTORS.foreign)).rejects.toThrowError(exactly(seatMessage("seal", "no active role")));
    await expect(sealRowsAs(store, objects, ACTORS.owner, { workspaceId: FOREIGN_WORKSPACE, projectId: undefined }))
      .rejects.toThrowError(exactly(seatMessage("seal", "no active role")));
  });

  it("refuses an unknown workspace even for the demo owner", async () => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();

    await expect(sealRowsAs(store, objects, ACTORS.owner, { workspaceId: "ws_missing", projectId: undefined }))
      .rejects.toThrowError(exactly(seatMessage("seal", "no active role")));
    expect(objects.calls).toEqual([]);
  });
});

describe("sealColdEvidencePartitionFromStore seat gate", () => {
  it.each(REFUSED)("refuses a %s seat before the durable partition read", async (seat, got) => {
    const { store, reads } = readerStore(seatedDataset());
    const objects = new CountingObjectStore();
    const before = structuredClone(store.snapshot());

    await expect(sealFromStoreAs(store, objects, ACTORS[seat])).rejects.toThrowError(exactly(seatMessage("seal", got)));

    expect(reads).toEqual([]);
    expect(objects.calls).toEqual([]);
    expect(store.snapshot()).toEqual(before);
    expect(coldReceipts(store)).toEqual([]);
  });

  it.each(REFUSED)("gives a %s seat the same refusal for an empty partition, so it learns nothing", async (seat, got) => {
    const { store, reads } = readerStore(seatedDataset());
    const objects = new CountingObjectStore();

    const populated = await rejection(sealFromStoreAs(store, objects, ACTORS[seat]));
    const empty = await rejection(sealFromStoreAs(store, objects, ACTORS[seat], { partitionKey: "2024-11" }));

    expect(populated).toBe(seatMessage("seal", got));
    expect(empty).toBe(populated);
    expect(reads).toEqual([]);
  });

  it.each(WRITING)("lets a %s seat seal through the durable reader", async (seat) => {
    const { store, reads } = readerStore(seatedDataset());

    const sealed = await sealFromStoreAs(store, new CountingObjectStore(), ACTORS[seat]);

    expect(reads).toEqual([`${REGISTRY}:${PARTITION}`]);
    expect(sealed).toMatchObject({
      manifest: { status: "upload-verified", schemaVersion: "tool_call_receipts.safe.v1", rowCount: 2 },
      receipt: { toolName: "hub_lifecycle_seal_cold_partition", actorId: ACTORS[seat] }
    });
  });

  it("keeps the in-memory snapshot fallback for a writing seat", async () => {
    // No durable reader: the demo receipts of May 2026 are read from the snapshot.
    const store = new InMemoryHubStore(seatedDataset());

    const sealed = await sealFromStoreAs(store, new CountingObjectStore(), ACTORS.editor, { partitionKey: "2026-05" });

    expect(sealed.manifest).toMatchObject({ partitionKey: "2026-05", status: "upload-verified" });
    expect(sealed.manifest.rowCount).toBeGreaterThan(0);
    await expect(sealFromStoreAs(store, new CountingObjectStore(), ACTORS.viewer, { partitionKey: "2026-05" }))
      .rejects.toThrowError(exactly(seatMessage("seal", "viewer")));
  });

  it("checks the seat before validating the registry and the partition clock", async () => {
    const { store, reads } = readerStore(seatedDataset());
    const objects = new CountingObjectStore();

    for (const overrides of [{ registryId: "table:hook_events" }, { partitionKey: "2026-07" }, { partitionKey: "2025-13" }]) {
      await expect(sealFromStoreAs(store, objects, ACTORS.viewer, overrides))
        .rejects.toThrowError(exactly(seatMessage("seal", "viewer")));
    }
    // A writing seat reaches each validation.
    await expect(sealFromStoreAs(store, objects, ACTORS.editor, { registryId: "table:hook_events" }))
      .rejects.toThrow(/does not support table:hook_events/);
    await expect(sealFromStoreAs(store, objects, ACTORS.editor, { partitionKey: "2026-07" }))
      .rejects.toThrow(/is not closed yet/);
    await expect(sealFromStoreAs(store, objects, ACTORS.editor, { partitionKey: "2025-13" }))
      .rejects.toThrow(/month must be between 01 and 12/);
    expect(reads).toEqual([]);
    expect(objects.calls).toEqual([]);
  });
});

describe("restoreColdEvidencePartitionOnStore seat gate", () => {
  it.each(REFUSED)("refuses a %s seat without touching storage, the target or the manifest", async (seat, got) => {
    const { store, objects, sealed, sealCalls } = await ownerSealed();
    const target = new CountingRestoreTarget("isolated:seat-drill");
    const before = structuredClone(store.snapshot());

    await expect(restoreAs(store, objects, target, ACTORS[seat], sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", got)));

    expect(target.calls).toEqual([]);
    expect(objects.calls).toEqual(sealCalls);
    expect(store.snapshot()).toEqual(before);
    expect(latestManifest(store, sealed.manifest.id)?.status).toBe("upload-verified");
  });

  it.each(REFUSED)("refuses a %s seat before the manifest lookup, so a missing manifest reads the same", async (seat, got) => {
    const { store, objects, sealed } = await ownerSealed();
    const missingId = sealed.manifest.id.replace(/.$/, (last) => (last === "0" ? "1" : "0"));

    const existing = await rejection(restoreAs(store, objects, new CountingRestoreTarget("isolated:a"), ACTORS[seat], sealed.manifest.id));
    const missing = await rejection(restoreAs(store, objects, new CountingRestoreTarget("isolated:a"), ACTORS[seat], missingId));

    expect(existing).toBe(seatMessage("restore", got));
    expect(missing).toBe(existing);
    // A writing seat gets the scoped not-found.
    expect(await rejection(restoreAs(store, objects, new CountingRestoreTarget("isolated:a"), ACTORS.editor, missingId)))
      .toBe(`Cold-tier manifest ${missingId} was not found in scope.`);
  });

  it.each(WRITING)("lets a %s seat restore the owner's manifest", async (seat) => {
    const { store, objects, sealed } = await ownerSealed();
    const target = new CountingRestoreTarget(`isolated:${seat}`);

    const restored = await restoreAs(store, objects, target, ACTORS[seat], sealed.manifest.id);

    expect(restored).toMatchObject({
      existing: false,
      manifest: { status: "restore-verified", lastRestore: { targetId: `isolated:${seat}`, status: "verified", rowCount: 2 } },
      receipt: { toolName: "hub_lifecycle_restore", status: "executed", actorId: ACTORS[seat] }
    });
    expect(target.calls).toEqual(["write", "read"]);
  });

  it("refuses a read-only seat's replay of a drill a writing seat already ran", async () => {
    const { store, objects, sealed } = await ownerSealed();
    await restoreAs(store, objects, new CountingRestoreTarget("isolated:drill"), ACTORS.owner, sealed.manifest.id);
    const receipts = store.snapshot().receipts.length;

    await expect(restoreAs(store, objects, new CountingRestoreTarget("isolated:drill"), ACTORS.viewer, sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", "viewer")));

    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("checks the seat before validating the restore target", async () => {
    const { store, objects, sealed } = await ownerSealed();
    const shared = { id: "shared:not-isolated", isolated: false, write: async () => undefined, read: async () => [] };
    const notIsolated = shared as unknown as ColdTierRestoreTarget;

    await expect(restoreAs(store, objects, notIsolated, ACTORS.viewer, sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", "viewer")));
    await expect(restoreAs(store, objects, notIsolated, ACTORS.editor, sealed.manifest.id))
      .rejects.toThrowError(/^Cold-tier restore target must be isolated\.$/);
  });

  it("does not let a read-only seat knock a verified manifest back to restore-failed", async () => {
    // A restore-failed manifest locks the hot drop. Before the gate a viewer could append one by
    // pointing a restore at a target that rejects the drill write.
    const { store, objects, sealed } = await ownerSealed();
    await restoreAs(store, objects, new CountingRestoreTarget("isolated:owner-drill"), ACTORS.owner, sealed.manifest.id);
    expect(latestManifest(store, sealed.manifest.id)?.status).toBe("restore-verified");

    for (const seat of ["viewer", "operator", "seatless"] as const) {
      const broken = new CountingRestoreTarget(`isolated:${seat}-broken`, true);
      await expect(restoreAs(store, objects, broken, ACTORS[seat], sealed.manifest.id)).rejects.toThrow(/requires a write-privileged seat/);
      expect(broken.calls).toEqual([]);
    }

    expect(latestManifest(store, sealed.manifest.id)).toMatchObject({
      status: "restore-verified",
      lastRestore: { targetId: "isolated:owner-drill", status: "verified" }
    });
  });

  it("judges the seat in the workspace the call names and keeps the scoped lookup", async () => {
    const { store, objects, sealed } = await ownerSealed();

    // Through ws_demo the foreign owner has no seat ...
    await expect(restoreAs(store, objects, new CountingRestoreTarget("isolated:x"), ACTORS.foreign, sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", "no active role")));
    // ... and through its own workspace the ws_demo manifest is out of scope.
    await expect(restoreAs(store, objects, new CountingRestoreTarget("isolated:x"), ACTORS.foreign, sealed.manifest.id, { workspaceId: FOREIGN_WORKSPACE }))
      .rejects.toThrowError(exactly(`Cold-tier manifest ${sealed.manifest.id} was not found in scope.`));
    expect(latestManifest(store, sealed.manifest.id)?.status).toBe("upload-verified");
  });

  it("judges the seat at restore time, so a member demoted after sealing is refused", async () => {
    const store = new InMemoryHubStore(seatedDataset());
    const objects = new CountingObjectStore();
    const sealed = await sealRowsAs(store, objects, ACTORS.editor);
    store.snapshot().members.find((candidate) => candidate.workspaceId === WORKSPACE && candidate.userId === "user_ayse")!.role = "viewer";

    await expect(restoreAs(store, objects, new CountingRestoreTarget("isolated:demoted"), ACTORS.editor, sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", "viewer")));
    expect(latestManifest(store, sealed.manifest.id)?.status).toBe("upload-verified");
  });
});

describe("Supabase backend", () => {
  function offlineSupabaseStore(dataset: HubDataset, durableColdReceipts: ToolCallReceipt[] = []) {
    const calls: string[] = [];
    function builder(table: string): Record<string, unknown> {
      let exactCount = false;
      const filters = new Map<string, unknown>();
      const base: Record<string, unknown> = {
        select: (_columns: string, options?: { count?: string }) => { exactCount = options?.count === "exact"; return proxy; },
        eq: (column: string, value: unknown) => { filters.set(column, value); return proxy; },
        is: (column: string, value: unknown) => { filters.set(column, value); return proxy; },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve().then(() => {
            if (table !== "tool_call_receipts" || !exactCount) return { data: [], error: null };
            const confirmed = durableColdReceipts.filter((receipt) =>
              receipt.workspaceId === filters.get("workspace_id") &&
              (receipt.projectId ?? null) === filters.get("project_id") &&
              (receipt.metadata?.coldTierManifest as ColdTierManifest | undefined)?.id === filters.get("metadata->coldTierManifest->>id")
            );
            return {
              data: confirmed.map((receipt) => ({
                id: receipt.id, workspace_id: receipt.workspaceId, project_id: receipt.projectId ?? null,
                actor_id: receipt.actorId, tool_name: receipt.toolName, risk: receipt.riskLevel,
                input_hash: receipt.inputHash, output_hash: receipt.outputHash, status: receipt.status,
                sequence: receipt.sequence, metadata: receipt.metadata, started_at: receipt.startedAt,
                completed_at: receipt.completedAt, receipt_hash: receipt.receiptHash, previous_receipt_hash: receipt.previousReceiptHash
              })),
              count: confirmed.length, error: null
            };
          }).then(onFulfilled, onRejected)
      };
      const proxy: Record<string, unknown> = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return () => proxy;
        }
      });
      calls.push(`from:${table}`);
      return proxy;
    }
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: {
        from: (table: string) => builder(table),
        rpc: (name: string, args?: { p_tool_name?: string }) => {
          calls.push(args?.p_tool_name ? `rpc:${name}:${args.p_tool_name}` : `rpc:${name}`);
          return Promise.resolve({ data: null, error: null });
        }
      } as unknown as SupabaseClient
    });
    return { store, calls };
  }

  it.each(REFUSED)("refuses a %s seat's seal before the durable partition read", async (seat, got) => {
    const { store, calls } = offlineSupabaseStore(seatedDataset());
    const objects = new CountingObjectStore();
    const before = structuredClone(store.snapshot());

    await expect(sealFromStoreAs(store, objects, ACTORS[seat])).rejects.toThrowError(exactly(seatMessage("seal", got)));
    await expect(sealRowsAs(store, objects, ACTORS[seat])).rejects.toThrowError(exactly(seatMessage("seal", got)));
    await store.flush();

    expect(calls).toEqual([]);
    expect(objects.calls).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(REFUSED)("refuses a %s seat's restore before the receipt load or any write", async (seat, got) => {
    const seeded = await ownerSealed();
    const { store, calls } = offlineSupabaseStore(structuredClone(seeded.store.snapshot()));
    const missingId = seeded.sealed.manifest.id.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const target = new CountingRestoreTarget("isolated:offline");
    const before = structuredClone(store.snapshot());

    await expect(restoreAs(store, seeded.objects, target, ACTORS[seat], seeded.sealed.manifest.id))
      .rejects.toThrowError(exactly(seatMessage("restore", got)));
    await expect(restoreAs(store, seeded.objects, target, ACTORS[seat], missingId))
      .rejects.toThrowError(exactly(seatMessage("restore", got)));
    await store.flush();

    expect(calls).toEqual([]);
    expect(target.calls).toEqual([]);
    expect(seeded.objects.calls).toEqual(seeded.sealCalls);
    expect(store.snapshot()).toEqual(before);
  });

  it("lets writing seats seal and restore through to the backend", async () => {
    const seeded = await ownerSealed();
    // The restore must find a CONFIRMED scoped manifest, not the unacknowledged local seal below.
    const { store, calls } = offlineSupabaseStore(seatedDataset(), coldReceipts(seeded.store));
    const objects = seeded.objects;

    // The durable reader is reached; the offline client returns no rows.
    await expect(sealFromStoreAs(store, objects, ACTORS.editor)).rejects.toThrow(/has no rows in scope/);
    expect(calls.filter((call) => call === "from:tool_call_receipts").length).toBeGreaterThan(0);

    const sealed = await sealRowsAs(store, objects, ACTORS.editor);
    expect(sealed.manifest.status).toBe("upload-verified");
    const restored = await restoreAs(store, objects, new CountingRestoreTarget("isolated:offline-ok"), ACTORS.admin, sealed.manifest.id);
    expect(restored.manifest.status).toBe("restore-verified");
    // The offline client acknowledges nothing, so the durable append cannot confirm; what matters
    // here is that each write reached the backend at all.
    await store.flush().catch(() => undefined);

    expect(calls.filter((call) => call.endsWith(":hub_lifecycle_seal_cold_partition"))).toHaveLength(1);
    expect(calls.filter((call) => call.endsWith(":hub_lifecycle_restore"))).toHaveLength(1);
  });
});
