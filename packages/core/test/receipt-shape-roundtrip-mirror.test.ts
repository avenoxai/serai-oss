import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashReceipt } from "../src/receipt.js";
import type { HubStore } from "../src/store/contract.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import {
  MirrorSnapshotStore,
  drainOutbox,
  persistMirrorSnapshot,
  readOutboxRecords
} from "../src/store/mirror.js";
import { mapReceiptRow, persistReceipt } from "../src/supabase/repositories/receipts.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { ToolCallReceipt } from "../src/types.js";
import {
  LEDGER_ACTOR_ID,
  LEDGER_OWNER_ID,
  LEDGER_PROJECT_ID,
  LEDGER_SESSION_ID,
  LEDGER_WORKSPACE_ID,
  makeAtomicLedgerContext,
  type AtomicReceiptRpcArgs,
  type FakeAtomicReceiptClient
} from "./helpers/receipt-ledger-client.js";
import { postgrestTimestampRow } from "./helpers/postgrest-timestamptz.js";
import {
  RECEIPT_SHAPES,
  expectReceiptChain,
  expectReceiptShape,
  generatedReceiptShapes,
  jsonForm,
  shapedReceipt,
  unsignedReceipt,
  type ReceiptShape,
  type ReceiptShapeMode
} from "./helpers/receipt-shapes.js";

// The warm-mirror path: a hook appends a receipt to the local MirrorSnapshotStore, which journals
// the call to the outbox as JSON; the sync daemon replays that record into the hosted store, where
// Postgres allocates the chain position, signs the receipt and keeps `metadata` in a JSONB column
// that turns an omitted value into `{}`; the hosted rows are read back, written to the mirror
// snapshot file and loaded by the next local process. Every hop is JSON text or JSONB, so this is
// where a signed shape is most likely to come back as a different one.

const FIXTURE_URL = "https://receipt-shape-mirror.invalid";
const FIXTURE_KEY = "FAKE_TEST_SERVICE_ROLE_KEY";
const SCOPE = { workspaceId: LEDGER_WORKSPACE_ID, projectId: LEDGER_PROJECT_ID };
const SHAPES: readonly ReceiptShape[] = [...RECEIPT_SHAPES, ...generatedReceiptShapes(24)];

/**
 * A JSONB column does not keep the writer's key order: it stores keys shortest first, then
 * bytewise. This double goes one step further and returns the REVERSE of that order, so the keys
 * arrive in an order that is neither the writer's nor the sorted order the hash is taken over.
 * (Integer-like keys still enumerate numerically in JavaScript, whatever order they were set in.)
 */
function jsonbReadback(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbReadback);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((left, right) =>
    Buffer.byteLength(left) - Buffer.byteLength(right) || Buffer.compare(Buffer.from(left), Buffer.from(right))
  );
  const reordered: Record<string, unknown> = {};
  for (const key of keys.reverse()) reordered[key] = jsonbReadback(record[key]);
  return reordered;
}

/** A real Supabase client over an in-memory PostgREST/RPC transport double. */
function hostedReceiptLedger() {
  const rows: DbRecord[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/rest/v1/rpc/append_tool_call_receipt_atomic") {
      const params = JSON.parse(await request.text()) as AtomicReceiptRpcArgs;
      const existing = rows.find((row) => row.id === params.p_id);
      if (existing) return Response.json(existing);
      const previous = rows.at(-1);
      const sequence = Number(previous?.sequence ?? 0) + 1;
      const fragments = {
        ...params.p_receipt_hash_fields,
        sequence: String(sequence),
        ...(previous ? { previousReceiptHash: JSON.stringify(previous.receipt_hash) } : {})
      };
      const hashPayload = `{${Object.keys(fragments).sort()
        .map((key) => `${JSON.stringify(key)}:${fragments[key as keyof typeof fragments]}`)
        .join(",")}}`;
      const row = postgrestTimestampRow({
        id: params.p_id,
        workspace_id: params.p_workspace_id,
        project_id: params.p_project_id,
        owner_id: LEDGER_OWNER_ID,
        scope: params.p_scope,
        actor_id: params.p_actor_id,
        session_id: params.p_session_id,
        approval_id: params.p_approval_id,
        tool_name: params.p_tool_name,
        risk: params.p_risk,
        input_hash: params.p_input_hash,
        output_hash: params.p_output_hash,
        status: params.p_status,
        previous_receipt_hash: previous?.receipt_hash ?? null,
        receipt_hash: createHash("sha256").update(hashPayload).digest("hex"),
        idempotency_key: params.p_idempotency_key,
        request_hash: params.p_request_hash,
        sequence,
        safe_summary: jsonbReadback(params.p_safe_summary),
        // The column default: an omitted value and an empty object are the same stored row.
        metadata: jsonbReadback(params.p_metadata ?? {}),
        started_at: params.p_started_at,
        completed_at: params.p_completed_at
      });
      rows.push(row);
      return Response.json(row);
    }
    if (url.pathname === "/rest/v1/tool_call_receipts" && request.method === "GET") {
      const idempotencyKey = url.searchParams.get("idempotency_key");
      if (idempotencyKey) {
        const match = rows.find((row) => `eq.${String(row.idempotency_key)}` === idempotencyKey);
        return match
          ? Response.json(match)
          : Response.json(null);
      }
      return Response.json(rows);
    }
    throw new Error(`Unexpected receipt fixture request: ${request.method} ${url.pathname}`);
  };
  const client = createClient(FIXTURE_URL, FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: class TestWebSocket {} as unknown as typeof WebSocket },
    global: { fetch }
  });
  const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
  // The slice of the hosted store an outbox replay reaches: appendReceipt enqueues the durable
  // write, and the drain's flush waits for it.
  let tail: Promise<void> = Promise.resolve();
  const replayed: ToolCallReceipt[] = [];
  const target = {
    appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
      // persistReceipt publishes the stored row back onto this object, so keep what arrived.
      replayed.push(jsonForm(receipt));
      tail = tail.then(() => persistReceipt(context, receipt));
      return receipt;
    }
  } as unknown as HubStore;
  return { rows, target, replayed, flush: () => tail };
}

function base(index: number, keyed: boolean) {
  return {
    id: `60000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    workspaceId: LEDGER_WORKSPACE_ID,
    projectId: LEDGER_PROJECT_ID,
    actorId: LEDGER_ACTOR_ID,
    sessionId: LEDGER_SESSION_ID,
    toolName: "hub_receipt_shape_probe",
    riskLevel: "write" as const,
    status: "executed" as const,
    input: { index },
    ...(keyed ? { idempotencyKey: `shape-key-${index}` } : {})
  };
}

describe("receipt shapes across the mirror outbox, the hosted ledger and the mirror snapshot", () => {
  let directory: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-mirror-shape-")));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  async function roundTrip(shapes: readonly ReceiptShape[], mode: ReceiptShapeMode, keyed: boolean) {
    persistMirrorSnapshot(directory, createEmptyDataset(), SCOPE);
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), directory);
    const appended = shapes.map((shape, index) => shapedReceipt(base(index, keyed), shape, mode));
    const local = appended.map((receipt) => mirror.appendReceipt(receipt));

    const hosted = hostedReceiptLedger();
    const drained = await drainOutbox(directory, hosted.target, hosted.flush);
    const hydrated = hosted.rows.map(mapReceiptRow);

    persistMirrorSnapshot(directory, { ...createEmptyDataset(), receipts: hydrated }, SCOPE);
    const reloaded = new MirrorSnapshotStore(createEmptyDataset(), directory).snapshot().receipts;
    return { appended, local, hosted, drained, hydrated, reloaded };
  }

  it.each<[ReceiptShapeMode, boolean]>([
    ["minted", true],
    ["minted", false],
    ["raw", true],
    ["raw", false]
  ])("keeps every %s receipt shape verifying and chained (caller idempotency key: %s)", async (mode, keyed) => {
    const outboxBefore = readOutboxRecords(directory);
    expect(outboxBefore).toEqual([]);
    const { appended, local, hosted, drained, hydrated, reloaded } = await roundTrip(SHAPES, mode, keyed);

    expect(drained.errors).toEqual([]);
    expect(drained.deferred).toBe(false);
    expect(drained.pushed).toBe(SHAPES.length);
    expect(hosted.rows).toHaveLength(SHAPES.length);

    // Local: what the hook was handed verifies and chains before anything is pushed.
    expectReceiptChain(local);

    // Outbox: the replayed receipt is the JSON form of the appended one, plus the replay's own
    // idempotency key when the caller supplied none.
    hosted.replayed.forEach((receipt, index) => {
      const { idempotencyKey, ...rest } = receipt;
      const { idempotencyKey: appendedKey, ...appendedRest } = jsonForm(appended[index]!);
      expect(rest).toStrictEqual(appendedRest);
      if (keyed) expect(idempotencyKey).toBe(appendedKey);
      else expect(idempotencyKey).toMatch(/^mirror-outbox:.+/u);
    });

    // Hosted: the row Postgres signed verifies after hydration, in the shape that was signed.
    expectReceiptChain(hydrated);
    expect(hydrated.map((receipt) => receipt.receiptHash)).toEqual(hosted.rows.map((row) => row.receipt_hash));
    // Snapshot: the next local process loads exactly the hydrated receipts.
    expectReceiptChain(reloaded);
    expect(reloaded).toEqual(hydrated);

    reloaded.forEach((receipt, index) => {
      const label = `${mode} / ${SHAPES[index]!.label}`;
      expect(receipt.id).toBe(appended[index]!.id);
      expectReceiptShape(receipt, appended[index]!, label);
      if (keyed) {
        // Same content at the same chain position: the hosted allocator and the local store
        // arrive at the same hash independently.
        expect(receipt.receiptHash, `${label}: hosted and local hashes differ`).toBe(local[index]!.receiptHash);
        expect(receipt).toEqual(jsonForm(local[index]));
      } else {
        // The replay key is part of the signed receipt, so the hosted hash is its own; everything
        // the hook wrote is unchanged.
        const { idempotencyKey: _key, receiptHash: _hash, previousReceiptHash: _previous, ...hostedRest } = receipt;
        const { receiptHash: _localHash, previousReceiptHash: _localPrevious, ...localRest } = jsonForm(local[index]!);
        expect(hostedRest).toEqual(localRest);
      }
    });
  });

  it("hands the next local process the hosted hash unchanged when the hosted row no longer verifies", async () => {
    const shapes: ReceiptShape[] = [
      { label: "omitted", metadata: undefined },
      { label: "empty", metadata: {} },
      { label: "populated", metadata: { source: "fixture" } },
      { label: "omitted, forged hash", metadata: undefined }
    ];
    persistMirrorSnapshot(directory, createEmptyDataset(), SCOPE);
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), directory);
    for (const [index, shape] of shapes.entries()) mirror.appendReceipt(shapedReceipt(base(index, true), shape, "minted"));
    const hosted = hostedReceiptLedger();
    await drainOutbox(directory, hosted.target, hosted.flush);
    const issued = hosted.rows.map((row) => String(row.receipt_hash));

    hosted.rows[0]!.metadata = { source: "tampered" };
    hosted.rows[1]!.tool_name = "hub_tampered_tool";
    hosted.rows[2]!.metadata = {};
    hosted.rows[3]!.receipt_hash = "0".repeat(64);

    const hydrated = hosted.rows.map(mapReceiptRow);
    persistMirrorSnapshot(directory, { ...createEmptyDataset(), receipts: hydrated }, SCOPE);
    const reloaded = new MirrorSnapshotStore(createEmptyDataset(), directory).snapshot().receipts;

    expect(reloaded).toEqual(hydrated);
    // No hop re-signs: each receipt still carries the stored hash and still fails it, and the
    // stored metadata is reported as stored (never reconstructed as omitted).
    expect(reloaded.map((receipt) => receipt.receiptHash)).toEqual([issued[0], issued[1], issued[2], "0".repeat(64)]);
    expect(reloaded.map((receipt) => receipt.metadata)).toEqual([{ source: "tampered" }, {}, {}, {}]);
    for (const receipt of reloaded) {
      expect(hashReceipt(unsignedReceipt(receipt)), `receipt ${receipt.id} must not verify`).not.toBe(receipt.receiptHash);
    }
  });

  it("does not re-sign a receipt edited inside the snapshot file", async () => {
    const shapes: ReceiptShape[] = [
      { label: "omitted", metadata: undefined },
      { label: "empty", metadata: {} }
    ];
    const { hydrated } = await roundTrip(shapes, "minted", true);
    const snapshotPath = join(directory, "snapshot.json");
    const file = JSON.parse(readFileSync(snapshotPath, "utf8")) as { dataset: { receipts: ToolCallReceipt[] } };
    file.dataset.receipts[0]!.metadata = {};
    delete file.dataset.receipts[1]!.metadata;
    writeFileSync(snapshotPath, JSON.stringify(file));

    const reloaded = new MirrorSnapshotStore(createEmptyDataset(), directory).snapshot().receipts;

    expect(reloaded.map((receipt) => receipt.receiptHash)).toEqual(hydrated.map((receipt) => receipt.receiptHash));
    expect(reloaded[0]!.metadata).toEqual({});
    expect(reloaded[1]).not.toHaveProperty("metadata");
    for (const receipt of reloaded) {
      expect(hashReceipt(unsignedReceipt(receipt)), `receipt ${receipt.id} must not verify`).not.toBe(receipt.receiptHash);
    }
  });
});
