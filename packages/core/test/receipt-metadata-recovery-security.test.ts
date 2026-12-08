import { describe, expect, it } from "vitest";

import { hashReceipt } from "../src/receipt.js";
import { mapReceiptRow } from "../src/supabase/repositories/receipts.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import type { ToolCallReceipt } from "../src/types.js";

function omissionSignedRow(metadata: unknown): DbRecord {
  const signed: Omit<ToolCallReceipt, "receiptHash"> = {
    id: "30000000-0000-4000-8000-000000000001",
    workspaceId: "30000000-0000-4000-8000-000000000002",
    actorId: "30000000-0000-4000-8000-000000000003",
    toolName: "hub_receipt_metadata_probe",
    riskLevel: "write",
    inputHash: "1".repeat(64),
    status: "executed",
    sequence: 1,
    startedAt: "2026-10-02T21:33:43.120Z"
  };
  return {
    id: signed.id,
    workspace_id: signed.workspaceId,
    actor_id: signed.actorId,
    tool_name: signed.toolName,
    risk: signed.riskLevel,
    input_hash: signed.inputHash,
    status: signed.status,
    sequence: signed.sequence,
    started_at: "2026-10-02T21:33:43.12+00:00",
    metadata,
    receipt_hash: hashReceipt(signed)
  };
}

/**
 * A row whose stored hash was taken over `signedMetadata` (`undefined` = the key was omitted) but
 * whose `metadata` column now holds `storedMetadata`; `tamper` edits the row after signing.
 */
function signedRow(
  signedMetadata: Record<string, unknown> | undefined,
  storedMetadata: unknown,
  tamper: Partial<DbRecord> = {}
): DbRecord {
  const row = omissionSignedRow(storedMetadata);
  const signed: Omit<ToolCallReceipt, "receiptHash"> = {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    actorId: String(row.actor_id),
    toolName: String(row.tool_name),
    riskLevel: "write",
    inputHash: String(row.input_hash),
    status: "executed",
    sequence: 1,
    startedAt: "2026-10-02T21:33:43.120Z",
    ...(signedMetadata === undefined ? {} : { metadata: signedMetadata })
  };
  return { ...row, receipt_hash: hashReceipt(signed), ...tamper };
}

function withoutMetadata<T extends { metadata?: unknown }>(receipt: T): Omit<T, "metadata"> {
  const { metadata: _metadata, ...rest } = receipt;
  return rest;
}

describe("receipt metadata omission recovery security", () => {
  // JSONB permits arrays and scalars: the normalized mapper value cannot prove
  // that the persisted metadata was the database's empty-object default.
  it.each([
    ["nonempty object", { source: "tampered" }],
    ["nonempty array", ["tampered"]],
    ["nonempty string", "tampered"],
    ["empty array", []],
    ["empty string", ""],
    ["boolean", false],
    ["number", 0],
    ["JSON null", null],
    ["missing column", undefined]
  ])("keeps %s metadata tampering hash-invalid", (_label, metadata) => {
    const row = omissionSignedRow(metadata);
    const { receiptHash, ...hydrated } = mapReceiptRow(row);

    expect(receiptHash).toBe(row.receipt_hash);
    expect(hashReceipt(hydrated)).not.toBe(receiptHash);
    expect(hydrated).toHaveProperty("metadata");
  });

  it("recovers omission from a raw empty object with the matching stored hash", () => {
    const row = omissionSignedRow({});
    const { receiptHash, ...hydrated } = mapReceiptRow(row);

    expect(receiptHash).toBe(row.receipt_hash);
    expect(hashReceipt(hydrated)).toBe(receiptHash);
    expect(hydrated).not.toHaveProperty("metadata");
  });

  it("keeps an explicitly signed empty object as an empty object", () => {
    const row = signedRow({}, {});
    const { receiptHash, ...hydrated } = mapReceiptRow(row);

    expect(receiptHash).toBe(row.receipt_hash);
    expect(hashReceipt(hydrated)).toBe(receiptHash);
    expect(hydrated.metadata).toEqual({});
    // The omitted form is a different signed shape and must not also verify.
    expect(hashReceipt(withoutMetadata(hydrated))).not.toBe(receiptHash);
  });

  // The stored column is an empty object and the stored hash matches NEITHER the empty-object
  // candidate NOR the omitted candidate. Nothing proves omission was the signed shape, so the row
  // must be reported exactly as stored — `metadata: {}` — and must stay hash-invalid. Reporting it
  // as metadata-less would replace the evidence a reader needs (what the column holds) with a
  // reconstruction no hash supports.
  it.each([
    ["a forged stored hash", signedRow(undefined, {}, { receipt_hash: "0".repeat(64) })],
    ["another column edited on an omission-signed row", signedRow(undefined, {}, { tool_name: "hub_tampered_tool" })],
    ["another column edited on an empty-signed row", signedRow({}, {}, { input_hash: "2".repeat(64) })],
    ["populated signed metadata erased to the column default", signedRow({ source: "fixture" }, {})],
    ["a chain link edited on an omission-signed row", signedRow(undefined, {}, { previous_receipt_hash: "3".repeat(64) })],
    ["a sequence edited on an omission-signed row", signedRow(undefined, {}, { sequence: 2 })]
  ])("does not recover omission when neither candidate matches: %s", (_label, row) => {
    const { receiptHash, ...hydrated } = mapReceiptRow(row);

    expect(receiptHash).toBe(row.receipt_hash);
    expect(hydrated).toHaveProperty("metadata");
    expect(hydrated.metadata).toEqual({});
    expect(hashReceipt(hydrated)).not.toBe(receiptHash);
    expect(hashReceipt(withoutMetadata(hydrated))).not.toBe(receiptHash);
  });

  it("leaves a hashless row with empty metadata untouched", () => {
    const row = signedRow(undefined, {}, { receipt_hash: null });
    const hydrated = mapReceiptRow(row);

    expect(hydrated.receiptHash).toBeUndefined();
    expect(hydrated.metadata).toEqual({});
  });
});
