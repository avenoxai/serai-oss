import { createClient } from "@supabase/supabase-js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { StoreBackendKind } from "../src/contracts/backend-capabilities.js";
import type { AppendResourceVersionOptions } from "../src/contracts/kernel-ledgers.js";
import { createDemoDataset } from "../src/fixtures.js";
import { reconcileExpectedParentVersion } from "../src/skill-sync/reconcile.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { MirrorSnapshotStore, readOutboxRecords } from "../src/store/mirror.js";
import { ResourceVersionCapabilityError } from "../src/store/schema-compatibility.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { isTransientStoreError } from "../src/store/transient-retry.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createResourceVersion } from "../src/versioning.js";
import type { HubDataset } from "../src/types.js";
import { createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_SCOPE } from "./helpers/db-request-recorder.js";

const directories: string[] = [];
const sqliteStores: SqliteHubStore[] = [];
const localKinds = ["in-memory", "jsonl", "mirror", "sqlite"] as const satisfies readonly StoreBackendKind[];

afterEach(() => {
  for (const store of sqliteStores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function versionInput(dataset: HubDataset) {
  return {
    dataset,
    ...DB_SCOPE,
    actorId: "10000000-0000-4000-8000-000000000004",
    resourceKind: "skill" as const,
    resourceId: "10000000-0000-4000-8000-000000000005",
    resourceName: "schema-contract-fixture",
    snapshot: { body: "fixture" },
    changeSummary: "compatibility boundary"
  };
}

function openLocal(kind: typeof localKinds[number]) {
  const directory = mkdtempSync(join(tmpdir(), "serai-schema-compatibility-"));
  directories.push(directory);
  const seed = createDemoDataset();
  const filePath = join(directory, kind === "sqlite" ? "hub.sqlite" : "hub.jsonl");
  const store = kind === "in-memory" ? new InMemoryHubStore(seed)
    : kind === "jsonl" ? new JsonlHubStore(seed, filePath)
    : kind === "mirror" ? new MirrorSnapshotStore(seed, directory)
    : new SqliteHubStore(seed, filePath);
  if (store instanceof SqliteHubStore) sqliteStores.push(store);
  const persistedEvidence = () => {
    if (kind === "sqlite") {
      const database = openSqliteDatabase(filePath, { createIfMissing: false });
      try {
        return database.prepare("SELECT event_type, payload_json FROM store_events ORDER BY sequence").all();
      } finally {
        database.close();
      }
    }
    if (kind === "mirror") return readOutboxRecords(directory);
    return existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;
  };
  return { store, persistedEvidence };
}

// HTTP responses are protocol fixtures, not SQL enforcement evidence. The real Supabase client
// and store execute; the transport opens no socket and only accepts the fixture origin.
function openHosted(mode: "accepted" | "missing") {
  const calls: Array<Record<string, unknown>> = [];
  const recorder = createDbRequestRecorder();
  let store: SupabaseHubStore;
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === DB_FIXTURE_URL && url.pathname === "/rest/v1/rpc/append_tool_call_receipt_atomic") {
          const params = await request.json() as Record<string, unknown>;
          // Echo the real store's canonical receipt in the protocol fixture. This exercises the
          // sibling receipt write without implementing or claiming the database's allocator.
          const receipt = store.snapshot().receipts.find((item) => item.id === params.p_id)!;
          const row = Object.fromEntries(Object.entries(params).map(([key, value]) => [key.slice(2), value]));
          return new Response(JSON.stringify({
            ...row,
            previous_receipt_hash: receipt.previousReceiptHash ?? null,
            receipt_hash: receipt.receiptHash,
            sequence: receipt.sequence
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.origin === DB_FIXTURE_URL && url.pathname === "/rest/v1/rpc/append_resource_version_atomic") {
          const params = await request.json() as Record<string, unknown>;
          calls.push(params);
          if (mode === "missing") return new Response(JSON.stringify({
            code: "PGRST202",
            message: "Could not find the function public.append_resource_version_atomic(p_expected_parent_version, p_id) in the schema cache"
          }), { status: 404, headers: { "content-type": "application/json" } });
          const row = Object.fromEntries(Object.entries(params).map(([key, value]) => [key.slice(2), value]));
          return new Response(JSON.stringify({
            ...row, version: 1, parent_version_id: null, previous_content_hash: null
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return recorder.fetch(input, init);
      }
    }
  });
  store = new SupabaseHubStore(createDemoDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
  return { store, calls, requests: recorder.requests };
}

describe("store schema compatibility at real writer boundaries", () => {
  it.each(localKinds)("%s refuses a requested CAS before projection, receipt or durable journal changes", (kind) => {
    const { store, persistedEvidence } = openLocal(kind);
    const before = structuredClone(store.snapshot());
    const persistedBefore = persistedEvidence();
    const input = versionInput(store.snapshot());
    const version = createResourceVersion(input).version;
    const report = store.getSchemaCompatibility();
    expect(report).toMatchObject({
      schemaVersion: 1,
      backendKind: kind,
      resourceVersionCas: { presence: "absent", enforcement: "not-enforced" },
      schemaCapabilities: {}
    });
    expect(reconcileExpectedParentVersion(store, 0)).toEqual({});

    for (const options of [{ expectedParentVersion: 0 }, { expectedParentVersion: 0, requireEnforcementProof: true }]) {
      expect(() => store.appendResourceVersion(version, options)).toThrow(ResourceVersionCapabilityError);
      expect(() => store.createResourceVersion(input, options)).toThrow(ResourceVersionCapabilityError);
    }
    expect(() => store.createResourceVersion(input, { expectedParentVersion: Number.NaN })).toThrow(RangeError);
    expect(store.snapshot()).toEqual(before);
    expect(persistedEvidence()).toEqual(persistedBefore);
    if (store instanceof MirrorSnapshotStore) expect(store.hasPendingOutbox()).toBe(false);
  });

  it.each(localKinds)("%s keeps ordinary version creation and append available", (kind) => {
    const { store } = openLocal(kind);
    const input = versionInput(store.snapshot());
    const created = store.createResourceVersion(input);
    const appended = store.appendResourceVersion(createResourceVersion(input).version);
    expect([created.version.version, appended.version]).toEqual([1, 2]);
    expect(store.snapshot().resourceVersions).toEqual(expect.arrayContaining([created.version, appended]));
    expect(store.snapshot().receipts).toContainEqual(created.receipt);
  });

  it.each([null, "", 0, "false"])("refuses malformed enforcement proof %j before mutation", async (proof) => {
    const { store, calls, requests } = openHosted("accepted");
    const before = structuredClone(store.snapshot());
    const input = versionInput(store.snapshot());
    const options = { expectedParentVersion: 0, requireEnforcementProof: proof } as unknown as AppendResourceVersionOptions;
    expect(() => store.createResourceVersion(input, options)).toThrow(TypeError);
    expect(() => store.appendResourceVersion(createResourceVersion(input).version, options)).toThrow(TypeError);
    await store.flush();
    expect(store.snapshot()).toEqual(before);
    expect(calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("a hosted proof requirement refuses unknown before receipts, projections, queues or network", async () => {
    const { store, calls, requests } = openHosted("accepted");
    const before = structuredClone(store.snapshot());
    const input = versionInput(store.snapshot());
    const options = { expectedParentVersion: 0, requireEnforcementProof: true };
    expect(store.getSchemaCompatibility().resourceVersionCas).toMatchObject({ presence: "unknown", enforcement: "unknown" });
    expect(() => store.createResourceVersion(input, options)).toThrow(ResourceVersionCapabilityError);
    expect(() => store.appendResourceVersion(createResourceVersion(input).version, options)).toThrow(ResourceVersionCapabilityError);
    expect(() => store.createResourceVersion(input, { requireEnforcementProof: true })).toThrow(RangeError);
    await store.flush();
    expect(store.snapshot()).toEqual(before);
    expect(store.drainStatus().pending).toBe(0);
    expect(calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("a missing hosted signature fails the actual guarded wire request and blocks later creates", async () => {
    const { store, calls } = openHosted("missing");
    store.appendResourceVersion(createResourceVersion(versionInput(store.snapshot())).version, { expectedParentVersion: 0 });
    const failure: unknown = await store.flush().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ResourceVersionCapabilityError);
    expect(isTransientStoreError(failure)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveProperty("p_expected_parent_version", 0);
    expect(store.getSchemaCompatibility().resourceVersionCas).toMatchObject({ presence: "absent", enforcement: "not-enforced" });

    const before = structuredClone(store.snapshot());
    expect(() => store.createResourceVersion(versionInput(store.snapshot()), { expectedParentVersion: 0 }))
      .toThrow(ResourceVersionCapabilityError);
    await store.flush();
    expect(store.snapshot()).toEqual(before);
    expect(calls).toHaveLength(1);
  });

  it("hosted acceptance is reported as presence while reconcile and proven writes still refuse to assume enforcement", async () => {
    const { store, calls, requests } = openHosted("accepted");
    store.appendResourceVersion(createResourceVersion(versionInput(store.snapshot())).version, { expectedParentVersion: 0 });
    await store.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveProperty("p_expected_parent_version", 0);
    const requestCount = requests.length;
    expect(store.getSchemaCompatibility().resourceVersionCas).toMatchObject({ presence: "present", enforcement: "unknown" });
    expect(reconcileExpectedParentVersion(store, 1)).toEqual({});
    expect(() => store.createResourceVersion(versionInput(store.snapshot()), {
      expectedParentVersion: 1, requireEnforcementProof: true
    })).toThrow(ResourceVersionCapabilityError);
    await store.flush();
    expect(requests).toHaveLength(requestCount);
    expect(calls).toHaveLength(1);
  });

  it.each(["append", "create"] as const)("%s retains the requested CAS after the caller mutates its options", async (method) => {
    const { store, calls } = openHosted("accepted");
    const input = versionInput(store.snapshot());
    const options: AppendResourceVersionOptions = { expectedParentVersion: 0 };
    if (method === "append") store.appendResourceVersion(createResourceVersion(input).version, options);
    else store.createResourceVersion(input, options);
    delete options.expectedParentVersion;
    options.requireEnforcementProof = true;

    await store.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveProperty("p_expected_parent_version", 0);
    expect(store.getSchemaCompatibility().resourceVersionCas).toMatchObject({ presence: "present", enforcement: "unknown" });
  });
});
