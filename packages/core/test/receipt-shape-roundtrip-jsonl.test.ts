import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyDataset } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import type { MemoryRecord, ToolCallReceipt } from "../src/types.js";
import {
  RECEIPT_SHAPES,
  expectReceiptChain,
  expectReceiptVerifies,
  expectReceiptShape,
  generatedReceiptShapes,
  shapedReceipt,
  type ReceiptShape,
  type ReceiptShapeMode
} from "./helpers/receipt-shapes.js";

// The JSONL store keeps each receipt as one JSON line and rebuilds its ledger by replaying those
// lines. A line is JSON text, so a receipt has to be signed over its JSON form: otherwise the
// hash a caller was handed at write time is not the hash the same receipt carries after a reload.

const SHAPES: readonly ReceiptShape[] = [...RECEIPT_SHAPES, ...generatedReceiptShapes(40)];

function base(index: number) {
  return {
    id: `shape-${index}`,
    workspaceId: "ws-shape",
    projectId: "proj-shape",
    actorId: "actor-shape",
    sessionId: "session-shape",
    toolName: "hub.receipt_shape_probe",
    riskLevel: "write" as const,
    status: "executed" as const,
    input: { index }
  };
}

interface ReceiptLine { type: "receipt"; record: ToolCallReceipt }

// Journals written by the store's own writer at earlier commits, byte for byte (each was produced by
// running JsonlHubStore and createReceipt from that commit's source). Their receipt hashes are the
// ones those writers computed, so replay must accept them as written.
// - Before 2026-06-20 (parent of b3dd9e4f4): the serializer rendered a field present with no value
//   (a ledger's first `previousReceiptHash`, a caller's `projectId: undefined`) as `"field":undefined`.
const JOURNAL_BEFORE_2026_06_20 = [
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"planned\",\"id\":\"legacy-1\",\"inputHash\":\"8565a568653654ae5b4d4444245fa76e8bdea8c7d0db4a75bcffbb60bd6a0452\",\"requestHash\":\"541e1133a184f94f5f96ef7ad5a33b8f50f83f7ab4c01f5cb15f34db04df67c0\",\"startedAt\":\"2026-10-07T22:59:04.697Z\",\"receiptHash\":\"d514975329140c0330bbfaca3444b6c80cd9058d381e864e48f576317019f00b\",\"sequence\":1}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"executed\",\"completedAt\":\"2026-06-01T13:00:00+03:00\",\"outputHash\":\"out-2\",\"metadata\":{\"note\":\"kept\",\"list\":[1,null]},\"id\":\"legacy-2\",\"inputHash\":\"aebcca5f2da4999140b08302faef160fb1ee0efe9badb8415b4cb57c1b9ce0df\",\"requestHash\":\"2caccff0a95aefed7fb67cb840c935710883aac562e26e0a7a85db7398301419\",\"startedAt\":\"2026-10-07T22:59:04.701Z\",\"receiptHash\":\"114931afbe11aaa3dad8e8b2dd069da11a1280fe5a97581442411a6182fde984\",\"previousReceiptHash\":\"d514975329140c0330bbfaca3444b6c80cd9058d381e864e48f576317019f00b\",\"sequence\":2}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"projectId\":\"proj-legacy\",\"sessionId\":\"session-legacy\",\"status\":\"executed\",\"idempotencyKey\":\"legacy-key-3\",\"id\":\"legacy-3\",\"inputHash\":\"f2c76473acac2fa2146cd9615b918e8ae33033c5a78dd320338b04ac6fa438ab\",\"requestHash\":\"5a09f899a86d412418c6f4b907985c41c95660f7e2af1878ebfa337255bea44b\",\"startedAt\":\"2026-10-07T22:59:04.701Z\",\"receiptHash\":\"52ebea7decdf2cf9652d6030e8bfa33b2baa5d54042b1ee01b62b4e40d5a9fb0\",\"sequence\":1}}"
];
// - Before 2026-09-21 (parent of cb23ba5e2): timestamps were hashed as written, here a completedAt
//   carrying a zone offset and one with second precision.
const JOURNAL_BEFORE_2026_09_21_OFFSET = [
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"planned\",\"id\":\"legacy-1\",\"inputHash\":\"8565a568653654ae5b4d4444245fa76e8bdea8c7d0db4a75bcffbb60bd6a0452\",\"requestHash\":\"a8bca60a3f721b4272708b9f035623172baab61b4f853f5fa098b791cbe8af1f\",\"startedAt\":\"2026-10-07T22:59:16.843Z\",\"receiptHash\":\"90287bbe1ad8d469d0fb2d016d6378d9ea0ccc57a9ee48554f05cc41a3a15756\",\"sequence\":1}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"executed\",\"completedAt\":\"2026-06-01T13:00:00+03:00\",\"outputHash\":\"out-2\",\"metadata\":{\"note\":\"kept\",\"list\":[1,null]},\"id\":\"legacy-2\",\"inputHash\":\"aebcca5f2da4999140b08302faef160fb1ee0efe9badb8415b4cb57c1b9ce0df\",\"requestHash\":\"49f88df445647e4e2480a0444bae40af75666a115443d7e40f425d0966d7adfd\",\"startedAt\":\"2026-10-07T22:59:16.855Z\",\"receiptHash\":\"4ec29d619c15a350524a0c5e93038e868212d610c60c4810e5ece82b94cb3a21\",\"previousReceiptHash\":\"90287bbe1ad8d469d0fb2d016d6378d9ea0ccc57a9ee48554f05cc41a3a15756\",\"sequence\":2}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"projectId\":\"proj-legacy\",\"sessionId\":\"session-legacy\",\"status\":\"executed\",\"idempotencyKey\":\"legacy-key-3\",\"id\":\"legacy-3\",\"inputHash\":\"f2c76473acac2fa2146cd9615b918e8ae33033c5a78dd320338b04ac6fa438ab\",\"requestHash\":\"5a09f899a86d412418c6f4b907985c41c95660f7e2af1878ebfa337255bea44b\",\"startedAt\":\"2026-10-07T22:59:16.856Z\",\"receiptHash\":\"ef999bdd125685b81992d72368c7ec61a0a26f7ecdbd99b01572f0c054fee0a9\",\"sequence\":1}}"
];
const JOURNAL_BEFORE_2026_09_21_SECONDS = [
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"planned\",\"id\":\"legacy-1\",\"inputHash\":\"8565a568653654ae5b4d4444245fa76e8bdea8c7d0db4a75bcffbb60bd6a0452\",\"requestHash\":\"a8bca60a3f721b4272708b9f035623172baab61b4f853f5fa098b791cbe8af1f\",\"startedAt\":\"2026-10-07T22:59:22.214Z\",\"receiptHash\":\"8f1cf0ebcd9e9ae625b963d1fea5c1618375ac73c230920d7b4393b11f69af31\",\"sequence\":1}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"status\":\"executed\",\"completedAt\":\"2026-06-01T10:00:00Z\",\"outputHash\":\"out-2\",\"metadata\":{\"note\":\"kept\",\"list\":[1,null]},\"id\":\"legacy-2\",\"inputHash\":\"aebcca5f2da4999140b08302faef160fb1ee0efe9badb8415b4cb57c1b9ce0df\",\"requestHash\":\"49f88df445647e4e2480a0444bae40af75666a115443d7e40f425d0966d7adfd\",\"startedAt\":\"2026-10-07T22:59:22.219Z\",\"receiptHash\":\"83683acd2f706d9df0f5fcdb74ac814e16d13a7366e58d16e6d6e2e5e1eded2c\",\"previousReceiptHash\":\"8f1cf0ebcd9e9ae625b963d1fea5c1618375ac73c230920d7b4393b11f69af31\",\"sequence\":2}}",
  "{\"type\":\"receipt\",\"record\":{\"workspaceId\":\"ws-legacy\",\"actorId\":\"actor-legacy\",\"toolName\":\"hub.legacy_probe\",\"riskLevel\":\"write\",\"projectId\":\"proj-legacy\",\"sessionId\":\"session-legacy\",\"status\":\"executed\",\"idempotencyKey\":\"legacy-key-3\",\"id\":\"legacy-3\",\"inputHash\":\"f2c76473acac2fa2146cd9615b918e8ae33033c5a78dd320338b04ac6fa438ab\",\"requestHash\":\"5a09f899a86d412418c6f4b907985c41c95660f7e2af1878ebfa337255bea44b\",\"startedAt\":\"2026-10-07T22:59:22.220Z\",\"receiptHash\":\"fb4aa2e4cd053c347ae0b94560bafa7f600c9382656537f98009f58469788859\",\"sequence\":1}}"
];

describe("JsonlHubStore receipt shapes across a reload", () => {
  let directory: string;
  let journalPath: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-jsonl-shape-")));
    journalPath = join(directory, "hub.jsonl");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function open(): JsonlHubStore {
    return new JsonlHubStore(createEmptyDataset(), journalPath);
  }

  function journaledReceipts(): ToolCallReceipt[] {
    return readFileSync(journalPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as ReceiptLine)
      .filter((event) => event.type === "receipt")
      .map((event) => event.record);
  }

  function rewriteJournaledReceipt(receiptId: string, edit: (record: ToolCallReceipt) => ToolCallReceipt): void {
    const lines = readFileSync(journalPath, "utf8").split("\n").map((line) => {
      if (line.length === 0) return line;
      const event = JSON.parse(line) as ReceiptLine;
      return event.type === "receipt" && event.record.id === receiptId
        ? JSON.stringify({ ...event, record: edit(event.record) })
        : line;
    });
    writeFileSync(journalPath, lines.join("\n"));
  }

  it.each<ReceiptShapeMode>(["minted", "raw"])(
    "keeps every %s receipt shape verifying, chained and unchanged",
    (mode) => {
      const writer = open();
      const appended = SHAPES.map((shape, index) => shapedReceipt(base(index), shape, mode));
      const written = appended.map((receipt) => writer.appendReceipt(receipt));

      expectReceiptChain(written);

      // The line on disk is the signed receipt, key for key: an omitted key is not written.
      const journaled = journaledReceipts();
      expectReceiptChain(journaled);
      expect(journaled.map((receipt) => receipt.receiptHash)).toEqual(written.map((receipt) => receipt.receiptHash));

      const reloaded = open().snapshot().receipts;
      expect(reloaded.map((receipt) => receipt.id)).toEqual(appended.map((receipt) => receipt.id));
      expectReceiptChain(reloaded);
      reloaded.forEach((receipt, index) => {
        const label = `${mode} / ${SHAPES[index]!.label}`;
        expect(receipt.receiptHash, `${label}: hash moved across the reload`).toBe(written[index]!.receiptHash);
        // toEqual: replay leaves an explicit `previousReceiptHash: undefined` on a ledger's first
        // receipt, which a JSON line cannot carry and the hash does not see.
        expect(receipt, `${label}: receipt differs from its journal line`).toEqual(journaled[index]);
        expectReceiptShape(receipt, appended[index]!, label);
        expectReceiptShape(journaled[index]!, appended[index]!, `${label} (journal line)`);
      });
    }
  );

  it("signs the stored JSON form of values that serialise differently from their in-memory shape", () => {
    const instant = new Date("2026-01-02T03:04:05.678Z");
    const metadata = {
      at: instant,
      nested: { at: instant, list: [instant] },
      custom: { toJSON: () => ({ rendered: true }) }
    };
    const writer = open();
    const first = writer.appendReceipt(shapedReceipt(base(0), { label: "date", metadata }, "raw"));
    const second = writer.appendReceipt(shapedReceipt(base(1), { label: "after", metadata: undefined }, "raw"));

    expect(first.metadata).toStrictEqual({
      at: "2026-01-02T03:04:05.678Z",
      nested: { at: "2026-01-02T03:04:05.678Z", list: ["2026-01-02T03:04:05.678Z"] },
      custom: { rendered: true }
    });
    expectReceiptChain([first, second]);
    expectReceiptChain(journaledReceipts());

    const reloaded = open().snapshot().receipts;
    expectReceiptChain(reloaded);
    // The hash a caller was handed is the hash the ledger still carries after a reload.
    expect(reloaded.map((receipt) => receipt.receiptHash)).toEqual([first.receiptHash, second.receiptHash]);
    expect(reloaded).toStrictEqual([first, second]);
  });

  it("returns the held receipt when a receipt with such values is appended again", () => {
    const receipt = shapedReceipt(base(0), { label: "date", metadata: { at: new Date("2026-01-02T03:04:05.678Z") } }, "raw");
    const writer = open();
    const first = writer.appendReceipt(receipt);
    const again = writer.appendReceipt(receipt);

    expect(again).toBe(first);
    expect(writer.snapshot().receipts).toHaveLength(1);
    expect(journaledReceipts()).toHaveLength(1);
    expect(open().snapshot().receipts).toStrictEqual([first]);
  });

  describe("an edited journal line", () => {
    function writeLedger(): ToolCallReceipt[] {
      const writer = open();
      return [
        writer.appendReceipt(shapedReceipt(base(0), { label: "omitted", metadata: undefined }, "minted")),
        writer.appendReceipt(shapedReceipt(base(1), { label: "empty", metadata: {} }, "minted")),
        writer.appendReceipt(shapedReceipt(base(2), { label: "populated", metadata: { list: [null] } }, "minted"))
      ];
    }

    function lineOffsetOf(receiptId: string): number {
      const content = readFileSync(journalPath, "utf8");
      const start = content.indexOf(`"id":"${receiptId}"`);
      return Buffer.byteLength(content.slice(0, content.lastIndexOf("\n", start) + 1), "utf8");
    }

    it.each([
      ["omitted metadata rewritten as an empty object", "shape-0", (record: ToolCallReceipt) => ({ ...record, metadata: {} })],
      ["empty metadata rewritten as omitted", "shape-1", ({ metadata: _metadata, ...record }: ToolCallReceipt) => record as ToolCallReceipt],
      ["a null array member rewritten as absent", "shape-2", (record: ToolCallReceipt) => ({ ...record, metadata: { list: [] } })],
      ["a different tool name", "shape-0", (record: ToolCallReceipt) => ({ ...record, toolName: "hub.tampered_tool" })],
      ["the receipt hash removed", "shape-1", ({ receiptHash: _hash, ...record }: ToolCallReceipt) => record as ToolCallReceipt],
      ["a later chain position", "shape-2", (record: ToolCallReceipt) => ({ ...record, sequence: 7 })]
    ])("refuses a journal line edited without resigning: %s", (_label, receiptId, edit) => {
      writeLedger();
      rewriteJournaledReceipt(receiptId, edit);
      const offset = lineOffsetOf(receiptId);

      expect(() => open()).toThrow(
        `JSONL journal line at byte ${offset} (receipt ${receiptId}) does not match the receipt hash on that line`
      );
    });

    it("does not accept added null array elements using the historical empty-element spelling", () => {
      const writer = open();
      writer.appendReceipt(shapedReceipt(base(0), { label: "empty array", metadata: { list: [] } }, "minted"));
      rewriteJournaledReceipt("shape-0", (record) => ({ ...record, metadata: { list: [null] } }));
      expect(() => open()).toThrow(/does not match the receipt hash/);
    });

    it("does not echo a receipt id that is not a plain identifier", () => {
      writeLedger();
      rewriteJournaledReceipt("shape-1", (record) => ({ ...record, id: "shape-1\nforged log line" }));

      expect(() => open()).toThrow(/^JSONL journal line at byte \d+ does not match the receipt hash on that line;/);
    });

    it("refuses a line a peer appended after this store opened, without folding in the lines before it", () => {
      writeLedger();
      const reader = open();
      expect(reader.snapshot().receipts).toHaveLength(3);

      // A peer appends a memory and then a receipt line that was edited after it was written.
      const memory: MemoryRecord = {
        id: "memory-from-peer",
        workspaceId: "ws-shape",
        scope: "global",
        namespace: "peer",
        subject: "peer-subject",
        content: "written by a peer",
        source: "agent",
        confidence: 1,
        createdAt: "2026-10-02T21:33:43.120Z"
      } as MemoryRecord;
      const edited = journaledReceipts()[0]!;
      appendFileSync(journalPath, `${JSON.stringify({ type: "memory", record: memory })}\n`);
      const editedOffset = readFileSync(journalPath).byteLength;
      appendFileSync(journalPath, `${JSON.stringify({ type: "receipt", record: { ...edited, toolName: "hub.tampered_tool" } })}\n`);

      const next = shapedReceipt(base(9), { label: "after", metadata: undefined }, "minted");
      expect(() => reader.appendReceipt(next)).toThrow(`JSONL journal line at byte ${editedOffset} (receipt shape-0)`);
      expect(reader.snapshot().memories.filter((item) => item.id === memory.id)).toHaveLength(0);

      // Once the edited line is gone the peer's memory is folded in exactly once.
      truncateSync(journalPath, editedOffset);
      reader.appendReceipt(next);
      expect(reader.snapshot().memories.filter((item) => item.id === memory.id)).toHaveLength(1);
      expect(reader.snapshot().receipts.map((receipt) => receipt.id)).toEqual(["shape-0", "shape-1", "shape-2", "shape-9"]);
      expect(readFileSync(journalPath).byteLength).toBeGreaterThan(editedOffset);
    });
  });

  describe("a journal written by an earlier release", () => {
    function writeJournal(lines: readonly string[]): void {
      writeFileSync(journalPath, `${lines.join("\n")}\n`);
    }

    // Serializer copied from b3dd9e4f4^:packages/core/src/receipt.ts. Unlike the
    // modern signer, it signs undefined object members and empty array elements.
    function historicalJson(value: unknown): string {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map((item) => historicalJson(item)).join(",")}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${historicalJson(record[key])}`).join(",")}}`;
    }

    function historicalJournal(metadata: Record<string, unknown>): string {
      const receipt = {
        workspaceId: "ws-legacy", actorId: "actor-legacy", projectId: undefined,
        sessionId: undefined, toolName: "hub_hook_PreToolUse", riskLevel: "write",
        status: "planned", id: "legacy-hook", inputHash: "historical-input",
        requestHash: "historical-request", startedAt: "2026-06-01T10:00:00Z",
        sequence: 1, previousReceiptHash: undefined, metadata
      };
      const receiptHash = createHash("sha256").update(historicalJson(receipt)).digest("hex");
      return JSON.stringify({ type: "receipt", record: { ...receipt, receiptHash } });
    }

    const historicalHookMetadata = {
      auditRoute: "harness.quick_pretool", harnessDecisionCategory: "advisory-allow",
      harnessPermission: "allow", recommendedCategory: undefined,
      advisoryRecommendation: undefined, requiredAction: undefined, toolInputHash: undefined
    };

    it.each([
      ["omitted harness metadata", historicalHookMetadata],
      ["partly populated harness metadata", { ...historicalHookMetadata, requiredAction: "request_approval" }],
      ["undefined array elements", { list: [1, undefined, null], nested: { list: [undefined, "kept"] } }],
      ["harness metadata and arrays", { ...historicalHookMetadata, list: [undefined, null] }]
    ])("replays historical %s without rewriting the journal", (_label, metadata) => {
      const line = historicalJournal(metadata);
      writeJournal([line]);
      const before = readFileSync(journalPath, "utf8");
      const receipts = open().snapshot().receipts;
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.metadata).toEqual(JSON.parse(line).record.metadata);
      expect(readFileSync(journalPath, "utf8")).toBe(before);
    });

    it("requires explicit recovery for a historical singleton undefined array", () => {
      writeJournal([historicalJournal({ list: [undefined] })]);
      const before = readFileSync(journalPath, "utf8");
      expect(() => open()).toThrow(/historical signed shape cannot be recovered automatically/);
      expect(readFileSync(journalPath, "utf8")).toBe(before);
    });

    it("bounds historical reconstruction and preserves an unrecoverable journal", () => {
      writeJournal([historicalJournal({ list: Array(17).fill(undefined) })]);
      const before = readFileSync(journalPath, "utf8");
      expect(() => open()).toThrow(/historical signed shape cannot be recovered automatically/);
      expect(readFileSync(journalPath, "utf8")).toBe(before);
    });

    it.each([
      { ...historicalHookMetadata, harnessPermission: "deny" },
      { ...historicalHookMetadata, list: ["changed", null] }
    ])("refuses changed historical metadata with lost undefined values", (changed) => {
      const line = historicalJournal({ ...historicalHookMetadata, list: [undefined, null] });
      const event = JSON.parse(line) as ReceiptLine;
      writeJournal([JSON.stringify({ ...event, record: { ...event.record, metadata: changed } })]);
      expect(() => open()).toThrow(/does not match the receipt hash/);
    });

    it.each([
      ["before 2026-06-20 (fields present with no value)", JOURNAL_BEFORE_2026_06_20],
      ["before 2026-09-21 (completedAt with a zone offset)", JOURNAL_BEFORE_2026_09_21_OFFSET],
      ["before 2026-09-21 (completedAt with second precision)", JOURNAL_BEFORE_2026_09_21_SECONDS]
    ])("replays every receipt the writer signed %s", (_label, lines) => {
      writeJournal(lines);
      const written = lines.map((line) => (JSON.parse(line) as ReceiptLine).record);

      const reloaded = open().snapshot().receipts;

      expect(reloaded.map((receipt) => receipt.id)).toEqual(["legacy-1", "legacy-2", "legacy-3"]);
      reloaded.forEach((receipt, index) => {
        const line = written[index]!;
        expect(receipt.toolName).toBe(line.toolName);
        expect(receipt.status).toBe(line.status);
        expect(receipt.inputHash).toBe(line.inputHash);
        expect(receipt.metadata).toEqual(line.metadata);
      });
      expectReceiptChain(reloaded.slice(0, 2));
      expectReceiptVerifies(reloaded[2]!);
      expect(reloaded[2]!.sequence).toBe(1);
    });

    it.each([
      ["before 2026-06-20", 1, JOURNAL_BEFORE_2026_06_20, (record: ToolCallReceipt) => ({ ...record, status: "failed" as const })],
      ["before 2026-06-20", 0, JOURNAL_BEFORE_2026_06_20, (record: ToolCallReceipt) => ({ ...record, projectId: "proj-other" })],
      ["before 2026-09-21", 1, JOURNAL_BEFORE_2026_09_21_OFFSET, (record: ToolCallReceipt) => ({ ...record, completedAt: "2026-06-01T14:00:00+03:00" })],
      ["before 2026-09-21", 1, JOURNAL_BEFORE_2026_09_21_SECONDS, (record: ToolCallReceipt) => ({ ...record, metadata: { note: "changed", list: [1, null] } })]
    ])("refuses a line written %s and edited afterwards (journal index %i)", (_label, index, lines, edit) => {
      const edited = lines.map((line, position) => {
        if (position !== index) return line;
        const event = JSON.parse(line) as ReceiptLine;
        return JSON.stringify({ ...event, record: edit(event.record) });
      });
      writeJournal(edited);
      const offset = Buffer.byteLength(edited.slice(0, index).map((line) => `${line}\n`).join(""), "utf8");

      expect(() => open()).toThrow(`JSONL journal line at byte ${offset} (receipt legacy-${index + 1})`);
    });
  });
});
