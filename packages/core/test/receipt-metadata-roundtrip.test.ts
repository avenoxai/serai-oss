import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createReceipt, hashReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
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

const FIXTURE_URL = "https://receipt-metadata.invalid";
const FIXTURE_KEY = "FAKE_TEST_SERVICE_ROLE_KEY";

function unsigned(receipt: ToolCallReceipt): Omit<ToolCallReceipt, "receiptHash"> {
  const { receiptHash: _receiptHash, ...value } = receipt;
  return value;
}

function makeReceipt(id: string, metadata?: Record<string, unknown>): ToolCallReceipt {
  return createReceipt({
    id,
    workspaceId: LEDGER_WORKSPACE_ID,
    projectId: LEDGER_PROJECT_ID,
    actorId: LEDGER_ACTOR_ID,
    sessionId: LEDGER_SESSION_ID,
    toolName: "hub_receipt_metadata_probe",
    riskLevel: "write",
    status: "executed",
    input: { id },
    ...(metadata === undefined ? {} : { metadata })
  });
}

/** A real Supabase client over an in-memory PostgREST/RPC transport double. */
function receiptClientFixture() {
  const rows: DbRecord[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/rest/v1/rpc/append_tool_call_receipt_atomic") {
      const params = JSON.parse(await request.text()) as AtomicReceiptRpcArgs;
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
        safe_summary: params.p_safe_summary,
        // This is the database default that erases the distinction under test.
        metadata: params.p_metadata ?? {},
        started_at: params.p_started_at,
        completed_at: params.p_completed_at
      });
      rows.push(row);
      return Response.json(row);
    }
    if (url.pathname === "/rest/v1/tool_call_receipts" && request.method === "GET") {
      return Response.json(rows);
    }
    throw new Error(`Unexpected receipt fixture request: ${request.method} ${url.pathname}`);
  };
  const client = createClient(FIXTURE_URL, FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: class TestWebSocket {} as unknown as typeof WebSocket },
    global: { fetch }
  });
  return { client, rows };
}

describe("receipt metadata across a Supabase round trip", () => {
  afterEach(() => vi.useRealTimers());

  it("recovers omitted metadata without changing empty or populated signed shapes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    const receipts = [
      makeReceipt("10000000-0000-4000-8000-000000000001"),
      makeReceipt("10000000-0000-4000-8000-000000000002", {}),
      makeReceipt("10000000-0000-4000-8000-000000000003", { source: "fixture" })
    ];

    for (const receipt of receipts) await persistReceipt(context, receipt);
    const { data, error } = await client.from("tool_call_receipts").select("*").order("sequence");
    expect(error).toBeNull();
    const stored = data as DbRecord[];
    const hydrated = stored.map(mapReceiptRow);

    expect(hydrated.map((receipt) => hashReceipt(unsigned(receipt)))).toEqual(
      stored.map((row) => row.receipt_hash)
    );
    expect(hydrated.map((receipt) => receipt.receiptHash)).toEqual(stored.map((row) => row.receipt_hash));
    expect(hydrated.map((receipt) => receipt.previousReceiptHash)).toEqual(
      stored.map((row) => row.previous_receipt_hash ?? undefined)
    );
    expect(hydrated.map((receipt) => receipt.metadata)).toEqual([undefined, {}, { source: "fixture" }]);
    expect(hydrated.map((receipt) => receipt.previousReceiptHash)).toEqual([
      undefined,
      hydrated[0]!.receiptHash,
      hydrated[1]!.receiptHash
    ]);
  });

  it("signs the stored JSON form of values that serialise differently from their in-memory shape", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    const instant = new Date("2026-01-02T03:04:05.678Z");
    // Not minted through createReceipt, so the durable write is the first thing to see the values.
    const receipt: ToolCallReceipt = {
      ...makeReceipt("60000000-0000-4000-8000-000000000001"),
      metadata: { at: instant, nested: { list: [instant] }, custom: { toJSON: () => ({ rendered: true }) } },
      safeSummary: { at: instant } as unknown as ToolCallReceipt["safeSummary"]
    };
    const following = makeReceipt("60000000-0000-4000-8000-000000000002");

    await persistReceipt(context, receipt);
    await persistReceipt(context, following);

    expect(rows).toHaveLength(2);
    expect(rows[0]!.metadata).toEqual({
      at: "2026-01-02T03:04:05.678Z",
      nested: { list: ["2026-01-02T03:04:05.678Z"] },
      custom: { rendered: true }
    });
    expect(rows[0]!.safe_summary).toEqual({ at: "2026-01-02T03:04:05.678Z" });
    const hydrated = rows.map(mapReceiptRow);
    expect(hydrated.map((item) => hashReceipt(unsigned(item)))).toEqual(rows.map((row) => row.receipt_hash));
    expect(hydrated[1]!.previousReceiptHash).toBe(hydrated[0]!.receiptHash);
    // The caller's handle carries the stored, verifying receipt.
    expect(hashReceipt(unsigned(receipt))).toBe(rows[0]!.receipt_hash);
    expect(receipt.metadata).toEqual(rows[0]!.metadata);
  });

  it.each([
    ["metadata", "a toJSON that renders nothing", () => ({ hidden: 1, toJSON: () => undefined })],
    ["metadata", "a function", () => () => 1],
    ["metadata", "a symbol", () => Symbol("free-form")],
    ["safeSummary", "a toJSON that renders nothing", () => ({ hidden: 1, toJSON: () => undefined })],
    ["safeSummary", "a function", () => () => 1]
  ] as const)("omits a %s that is %s, as the local journal does", async (field, _label, value) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    const other = field === "metadata" ? "safeSummary" : "metadata";
    // Not minted through createReceipt, so the durable write is the first thing to see the value.
    const shaped = (): ToolCallReceipt => ({
      ...makeReceipt("60000000-0000-4000-8000-000000000011"),
      [other]: { kept: true },
      [field]: value()
    }) as ToolCallReceipt;
    const receipt = shaped();
    const following = makeReceipt("60000000-0000-4000-8000-000000000012");

    // JSON text cannot carry the member at all, so the journal store signs the receipt without it.
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-metadata-")));
    let journaled: ToolCallReceipt;
    try {
      journaled = new JsonlHubStore(createEmptyDataset(), join(directory, "hub.jsonl")).appendReceipt(shaped());
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    expect(Object.keys(journaled)).not.toContain(field);

    await persistReceipt(context, receipt);
    await persistReceipt(context, following);

    expect(rows).toHaveLength(2);
    const hydrated = rows.map(mapReceiptRow);
    expect(hydrated.map((item) => hashReceipt(unsigned(item)))).toEqual(rows.map((row) => row.receipt_hash));
    expect(hydrated[1]!.previousReceiptHash).toBe(hydrated[0]!.receiptHash);
    // The stored row, the hydrated receipt and the caller's handle all omit the member, and the
    // hosted allocator arrives at the hash the journal store signed for the same receipt.
    expect(hydrated[0]![field]).toBeUndefined();
    expect(hydrated[0]![other]).toEqual({ kept: true });
    expect(receipt[field]).toBeUndefined();
    expect(receipt[other]).toEqual({ kept: true });
    expect(hashReceipt(unsigned(receipt))).toBe(rows[0]!.receipt_hash);
    expect(rows[0]!.receipt_hash).toBe(journaled.receiptHash);
    expect(rows[0]!.metadata).toEqual(field === "metadata" ? {} : { kept: true });
    expect(rows[0]!.safe_summary).toEqual(field === "safeSummary" ? null : { kept: true });
  });

  it("leaves a metadata key that is present but undefined as it was", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    const receipt = { ...makeReceipt("60000000-0000-4000-8000-000000000021"), metadata: undefined } as ToolCallReceipt;
    const omitted = makeReceipt("60000000-0000-4000-8000-000000000021");

    await persistReceipt(context, receipt);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.receipt_hash).toBe(hashReceipt(unsigned({ ...omitted, sequence: 1 })));
    expect(hashReceipt(unsigned(receipt))).toBe(rows[0]!.receipt_hash);
    expect(mapReceiptRow(rows[0]!).metadata).toBeUndefined();
  });

  it("does not discard empty or nonempty metadata when neither candidate matches the stored hash", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    await persistReceipt(context, makeReceipt("20000000-0000-4000-8000-000000000001"));
    await persistReceipt(context, makeReceipt("20000000-0000-4000-8000-000000000002", { source: "fixture" }));
    rows[0]!.receipt_hash = "0".repeat(64);
    rows[1]!.metadata = { source: "tampered" };

    const emptyTampered = mapReceiptRow(rows[0]!);
    const populatedTampered = mapReceiptRow(rows[1]!);
    expect(emptyTampered.metadata).toEqual({});
    expect(populatedTampered.metadata).toEqual({ source: "tampered" });
    expect(hashReceipt(unsigned(emptyTampered))).not.toBe(emptyTampered.receiptHash);
    expect(hashReceipt(unsigned(populatedTampered))).not.toBe(populatedTampered.receiptHash);
  });

  it.each([
    { label: "omitted", metadata: undefined },
    { label: "empty", metadata: {} },
    { label: "populated", metadata: { source: "fixture" } }
  ])("rejects unrelated field tampering for $label metadata", async ({ metadata }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    await persistReceipt(context, makeReceipt("50000000-0000-4000-8000-000000000001", metadata));
    const storedHash = rows[0]!.receipt_hash;
    const storedMetadata = rows[0]!.metadata;
    rows[0]!.tool_name = "hub_tampered_tool";

    const { data, error } = await client.from("tool_call_receipts").select("*");
    expect(error).toBeNull();
    const hydrated = mapReceiptRow((data as DbRecord[])[0]!);

    expect(hydrated.receiptHash).toBe(storedHash);
    expect(hydrated.toolName).toBe("hub_tampered_tool");
    expect(hydrated.metadata).toEqual(storedMetadata);
    expect(hashReceipt(unsigned(hydrated))).not.toBe(storedHash);
  });

  it.each([
    ["array", ["tampered"]],
    ["string", "tampered"]
  ])("rejects %s metadata tampering after a Supabase readback", async (_label, metadata) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    const { client, rows } = receiptClientFixture();
    const context = makeAtomicLedgerContext(client as unknown as FakeAtomicReceiptClient);
    await persistReceipt(context, makeReceipt("40000000-0000-4000-8000-000000000001", {}));
    await persistReceipt(context, makeReceipt("40000000-0000-4000-8000-000000000002"));
    const storedHash = rows[1]!.receipt_hash;
    const storedPreviousHash = rows[1]!.previous_receipt_hash;
    rows[1]!.metadata = metadata;

    const { data, error } = await client.from("tool_call_receipts").select("*").order("sequence");
    expect(error).toBeNull();
    expect((data as DbRecord[])[1]!.metadata).toEqual(metadata);
    const [previous, tampered] = (data as DbRecord[]).map(mapReceiptRow);

    expect(hashReceipt(unsigned(previous!))).toBe(previous!.receiptHash);
    expect(tampered!.receiptHash).toBe(storedHash);
    expect(tampered!.previousReceiptHash).toBe(storedPreviousHash);
    expect(tampered!.previousReceiptHash).toBe(previous!.receiptHash);
    expect(hashReceipt(unsigned(tampered!))).not.toBe(tampered!.receiptHash);
  });
});
