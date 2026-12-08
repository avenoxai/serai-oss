import { describe, expect, it, vi } from "vitest";
import { chunkChatTurns, chunkCode, chunkDocs, chunkReceipt, createReceiptRollup, type ChunkInput } from "../src/chunker.js";

describe("chunker", () => {
  it("chunks code on declaration boundaries with file headers and version metadata", () => {
    const chunks = chunkCode({
      sourceId: "src_demo",
      path: "packages/core/src/demo.ts",
      text: "export function alpha() { return 1; }\nexport class Beta {}\nexport interface Gamma {}"
    });

    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks[0]?.metadata.source_kind).toBe("code");
    expect(chunks[0]?.metadata.scope_path).toBe("packages/core/src/demo.ts");
    expect(chunks[0]?.text).toContain("file: packages/core/src/demo.ts");
    expect(chunks.every((chunk) => chunk.embeddingTokenCount <= 900)).toBe(true);
  });

  it("chunks docs heading-aware and preserves tokenizer/version columns", () => {
    const chunks = chunkDocs({
      sourceId: "doc_demo",
      path: "docs/ADR-001.md",
      text: "# ADR-001\nDecision\n## Context\nLots of details\n## Outcome\nDone"
    });

    expect(chunks[0]?.metadata.source_kind).toBe("docs");
    expect(chunks[0]?.tokenizerName).toBe("o200k_base");
    expect(chunks[0]?.embeddingModel).toBe("google/gemini-embedding-2");
  });

  it("chunks chats in four-turn windows and receipts as primary plus derived rollup", () => {
    const chatChunks = chunkChatTurns({
      sourceId: "chat_demo",
      turns: ["user: a", "assistant: b", "user: c", "assistant: d", "user: e"],
      text: ""
    });
    const receipt = chunkReceipt({ sourceId: "receipt_demo", text: "tool executed", title: "receipt" });
    const rollup = createReceiptRollup({ sourceId: "receipt_demo", text: "day one summary", primaryChunkIds: receipt.map((chunk) => chunk.id) });

    expect(chatChunks).toHaveLength(2);
    expect(receipt).toHaveLength(1);
    expect(rollup.metadata.derived).toBe(true);
    expect(rollup.metadata.parent_chunk_id).toBe(receipt[0]?.id);
  });

  it("assigns unique contiguous ids when a chat turn window splits into multiple chunks", () => {
    const longTurn = (role: string, prefix: string) =>
      `${role}: ${Array.from({ length: 700 }, (_, index) => `${prefix}${index}`).join(" ")}`;
    const chunks = chunkChatTurns({
      sourceId: "chat_big",
      title: "Chat Big",
      turns: [
        longTurn("user", "alpha"),
        longTurn("assistant", "beta"),
        longTurn("user", "gamma"),
        longTurn("assistant", "delta")
      ],
      text: ""
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.id)).toEqual(chunks.map((_, index) => `chat_big:chunk:${index}`));
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(chunks.length);
    expect(new Set(chunks.map((chunk) => chunk.metadata.semantic_path)).size).toBe(chunks.length);
  });

  it("splits an oversized unsectioned blob into hardcap-bounded chunks (finding #19)", () => {
    // One giant section with no headings -> the hardCap path. Must produce many
    // chunks, each within the 900-token cap, and preserve content end-to-end.
    const blob = Array.from({ length: 4000 }, (_, i) => `word${i}`).join(" ");
    const chunks = chunkDocs({ sourceId: "doc_big", path: "docs/big.md", text: blob });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.embeddingTokenCount <= 900)).toBe(true);

    const joined = chunks.map((chunk) => chunk.text).join(" ");
    expect(joined).toContain("word0");
    expect(joined).toContain("word3999");
  });

  it("drops retained overlap before splitting an oversized heading section", () => {
    const words = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(" ");
    const text = [
      `# Intro\n${words("intro", 260)}`,
      `## Prior context\n${words("prior", 260)}`,
      `## Huge section\n${words("huge", 1800)}`
    ].join("\n\n");

    const chunks = chunkDocs({ sourceId: "doc_heading_big", path: "docs/heading-big.md", text });

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.embeddingTokenCount <= 900)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join(" ")).toContain("huge1799");
  });

  it("keeps Unicode document chunks within the hard cap without losing text", () => {
    const text = "𠮷".repeat(600);
    const chunks = chunkDocs({ sourceId: "doc_unicode", text });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    expect(chunks.every((chunk) => chunk.embeddingTokenCount <= 900)).toBe(true);
    expect(chunks.every((chunk) => chunk.chunkerVersion === "capability-harness-b1-v2")).toBe(true);
  });
});

describe("batch6 chunker exported input boundaries", () => {
  const consumers: Array<[string, (input: ChunkInput) => unknown]> = [
    ["code", chunkCode], ["docs", chunkDocs], ["chat", chunkChatTurns], ["receipt", chunkReceipt],
    ["rollup", (input) => createReceiptRollup({ ...input, primaryChunkIds: [] })]
  ];

  it.each(consumers)("refuses missing JavaScript text at the %s export without producing invented evidence", (_name, consume) => {
    // Explicit untyped-call boundary, not a claim that a typed store admitted this value.
    const input = { sourceId: "malformed_text", text: undefined as unknown as string };
    expect(() => consume(input)).toThrow(TypeError);
    expect(input).toEqual({ sourceId: "malformed_text", text: undefined });
  });

  it.each(consumers)("refuses numeric JavaScript text at the %s export instead of certifying its string spelling", (_name, consume) => {
    const input = { sourceId: "numeric_text", text: 0 as unknown as string };
    expect(() => consume(input)).toThrow(TypeError);
    expect(input.text).toBe(0);
  });

  it("refuses a malformed supplied chat turn without running its coercion hook", () => {
    const coerce = vi.fn(() => { throw new Error("Chat turn coercion must not run"); });
    const turn = { [Symbol.toPrimitive]: coerce, toString: coerce };
    const turns = [turn] as unknown as string[];
    expect(() => chunkChatTurns({ sourceId: "malformed_turn", text: "", turns })).toThrow(TypeError);
    expect(coerce).not.toHaveBeenCalled();
    expect(turns[0]).toBe(turn);
  });

  it("keeps valid frozen caller inputs and arrays intact, including authoritative supplied turns", () => {
    const turns = ["user: a", "assistant: b", "user: c", "assistant: d", "user: e"];
    Object.freeze(turns);
    const chatInput = Object.freeze({ sourceId: "frozen_chat", text: "", turns });
    const chats = chunkChatTurns(chatInput);
    expect(chats).toHaveLength(2);
    expect(chats.map((chunk) => chunk.text).join("\n")).toBe(turns.join("\n"));
    expect(chatInput.turns).toBe(turns);
    const primaryChunkIds = ["receipt:chunk:0", "receipt:chunk:1"];
    Object.freeze(primaryChunkIds);
    const rollupInput = Object.freeze({ sourceId: "frozen_receipt", text: "actual summary", primaryChunkIds });
    const rollup = createReceiptRollup(rollupInput);
    expect(rollup.text).toBe(rollupInput.text);
    expect(rollup.metadata.parent_chunk_id).toBe(primaryChunkIds.join(","));
    expect(rollupInput.primaryChunkIds).toBe(primaryChunkIds);
    for (const consume of [chunkCode, chunkDocs, chunkReceipt]) {
      const input = Object.freeze({ sourceId: "frozen_valid", text: "real content" });
      expect(consume(input)[0]?.text).toBe(input.text);
    }
  });

  it.each([["docs", chunkDocs], ["code", chunkCode]] as const)("keeps a giant unsectioned %s scalar stream complete and hard-cap bounded", (_name, consume) => {
    const text = "𠮷".repeat(600);
    const chunks = consume(Object.freeze({ sourceId: "finite_cap", text }));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    expect(chunks.every((chunk) => Number.isFinite(chunk.embeddingTokenCount) && chunk.embeddingTokenCount > 0 && chunk.embeddingTokenCount <= 900)).toBe(true);
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(chunks.length);
  });

  it("preserves real empty text as empty chunk bodies with legacy admission count one", () => {
    expect(chunkCode({ sourceId: "empty", text: "" })).toEqual([]);
    expect(chunkDocs({ sourceId: "empty", text: "" })).toEqual([]);
    expect(chunkChatTurns({ sourceId: "empty", text: "" })).toEqual([]);
    const [receipt] = chunkReceipt({ sourceId: "empty", text: "" });
    expect(receipt).toMatchObject({ text: "", embeddingTokenCount: 1 });
  });
});
