import { describe, expect, it } from "vitest";
import {
  buildRetrievalDocumentEmbeddingRequest,
  capRetrievalEmbeddingContent,
  retrievalEmbeddingInputHash
} from "../src/retrieval/embedding-keys.js";
import { countModelTokens } from "../src/tokenizer.js";
import { knobNumber } from "../src/tuning/index.js";
import type { SearchableRecord } from "../src/retrieval/records.js";

const MAX_TOKENS = knobNumber("embedding.recordEmbedMaxTokens");

function record(content: string, overrides: Partial<SearchableRecord> = {}): SearchableRecord {
  return {
    id: "rec-1",
    sourceId: "src-1",
    sourceKind: "skills",
    resourceKind: "skill",
    workspaceId: "ws_demo",
    scope: "global",
    title: "Test skill",
    content,
    scopePath: "workspace/skills/test-skill",
    semanticPath: "skills/test-skill",
    ...overrides
  } as SearchableRecord;
}

describe("capRetrievalEmbeddingContent (ctx-audit-v1 P1d)", () => {
  it("returns short content byte-identical (no hash churn for existing small rows)", () => {
    const text = "A short procedural skill body.";
    expect(capRetrievalEmbeddingContent(text, "skills")).toBe(text);
  });

  it("caps oversized content to at most the knob token ceiling", () => {
    const oversized = "vector retrieval maintenance ".repeat(5000);
    const capped = capRetrievalEmbeddingContent(oversized, "skills");
    expect(capped.length).toBeLessThan(oversized.length);
    expect(countModelTokens({ text: capped, sourceKind: "mixed" }).count).toBeLessThanOrEqual(MAX_TOKENS);
  });

  it("keeps the longest prefix — the capped text is a prefix of the original", () => {
    const oversized = "irregular tokens: αβγ δ123 /path/to/file.ts ".repeat(3000);
    const capped = capRetrievalEmbeddingContent(oversized, "receipts");
    expect(oversized.startsWith(capped)).toBe(true);
    // Adding one more chunk of characters must exceed the cap (maximality).
    const extended = oversized.slice(0, capped.length + 32);
    expect(countModelTokens({ text: extended, sourceKind: "mixed" }).count).toBeGreaterThan(MAX_TOKENS);
  });

  it("never ends on a split surrogate pair", () => {
    const emojiBody = "📚".repeat(3_000);
    const capped = capRetrievalEmbeddingContent(emojiBody, "memories");
    const last = capped.charCodeAt(capped.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it("counts repo_code with the code tokenizer kind", () => {
    const code = "export const value = 42;\n".repeat(4000);
    const capped = capRetrievalEmbeddingContent(code, "repo_code");
    expect(countModelTokens({ text: capped, sourceKind: "code" }).count).toBeLessThanOrEqual(MAX_TOKENS);
  });
});

describe("buildRetrievalDocumentEmbeddingRequest with the cap", () => {
  it("keeps title and paths intact when content is capped", () => {
    const oversized = record("retrieval maintenance pass ".repeat(5000));
    const request = buildRetrievalDocumentEmbeddingRequest(oversized);
    expect(request.text.startsWith("Test skill\n")).toBe(true);
    expect(request.text.endsWith("\nworkspace/skills/test-skill\nskills/test-skill")).toBe(true);
    expect(request.title).toBe("Test skill");
  });

  it("produces an unchanged hash for small records and a stable hash for capped ones", () => {
    const small = record("stable small body");
    const hashA = retrievalEmbeddingInputHash(buildRetrievalDocumentEmbeddingRequest(small), "gemini", "google/gemini-embedding-2");
    const hashB = retrievalEmbeddingInputHash(buildRetrievalDocumentEmbeddingRequest(small), "gemini", "google/gemini-embedding-2");
    expect(hashA).toBe(hashB);

    const big = record("oversized body ".repeat(8000));
    const bigHashA = retrievalEmbeddingInputHash(buildRetrievalDocumentEmbeddingRequest(big), "gemini", "google/gemini-embedding-2");
    const bigHashB = retrievalEmbeddingInputHash(buildRetrievalDocumentEmbeddingRequest(big), "gemini", "google/gemini-embedding-2");
    expect(bigHashA).toBe(bigHashB);
    expect(bigHashA).not.toBe(hashA);
  });
});
