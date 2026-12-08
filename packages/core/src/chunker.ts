import {
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME,
  countModelTokens,
  splitTextByTokenWindow,
  type TokenizerSourceKind
} from "./tokenizer.js";

export type ChunkSourceKind = "code" | "docs" | "chats" | "receipts";

export interface ChunkMetadata {
  scope_path: string;
  semantic_path: string;
  source_kind: ChunkSourceKind;
  parent_chunk_id?: string;
  derived?: boolean;
}

export interface SourceChunk {
  id: string;
  sourceKind: ChunkSourceKind;
  text: string;
  embeddingTokenCount: number;
  tokenizerName: string;
  tokenizerLibrary: string;
  tokenizerLibraryVersion: string;
  chunkerVersion: string;
  embeddingModel: string;
  embeddingDimensions: number;
  metadata: ChunkMetadata;
}

export interface ChunkInput {
  sourceId: string;
  text: string;
  path?: string;
  title?: string;
  createdAt?: string;
}

const CHUNKER_VERSION = "capability-harness-b1-v2";
const DEFAULT_EMBEDDING_MODEL = "google/gemini-embedding-2";
const DEFAULT_EMBEDDING_DIMENSIONS = 1536;

function assertChunkText(input: ChunkInput): void {
  if (typeof input.text !== "string") throw new TypeError("Chunk text must be a string");
}

function makeChunk(input: {
  sourceId: string;
  sourceKind: ChunkSourceKind;
  index: number;
  text: string;
  path?: string;
  semanticPath?: string;
  sourceTokenKind: TokenizerSourceKind;
  parentChunkId?: string;
  derived?: boolean;
}): SourceChunk {
  const tokenCount = countModelTokens({ text: input.text, sourceKind: input.sourceTokenKind });
  return {
    id: `${input.sourceId}:chunk:${input.index}`,
    sourceKind: input.sourceKind,
    text: input.text,
    embeddingTokenCount: tokenCount.count,
    tokenizerName: TOKENIZER_NAME,
    tokenizerLibrary: TOKENIZER_LIBRARY,
    tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    embeddingModel: DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    metadata: {
      scope_path: input.path ?? input.sourceId,
      semantic_path: input.semanticPath ?? input.path ?? input.sourceId,
      source_kind: input.sourceKind,
      parent_chunk_id: input.parentChunkId,
      derived: input.derived
    }
  };
}

function packSections(input: {
  sourceId: string;
  sourceKind: ChunkSourceKind;
  sections: string[];
  targetTokens: number;
  hardCapTokens: number;
  overlapTokens?: number;
  path?: string;
  semanticPrefix?: string;
  sourceTokenKind: TokenizerSourceKind;
}): SourceChunk[] {
  const chunks: SourceChunk[] = [];
  let current: string[] = [];
  let currentTokens = 0;

  const flush = (options: { retainOverlap?: boolean } = {}) => {
    if (!current.length) return;
    const text = current.join("\n").trim();
    if (!text) return;
    chunks.push(makeChunk({
      sourceId: input.sourceId,
      sourceKind: input.sourceKind,
      index: chunks.length,
      text,
      path: input.path,
      semanticPath: `${input.semanticPrefix ?? input.path ?? input.sourceId}#${chunks.length + 1}`,
      sourceTokenKind: input.sourceTokenKind
    }));
    if (options.retainOverlap !== false && input.overlapTokens && current.length > 1) {
      current = current.slice(-1);
      currentTokens = countModelTokens({ text: current.join("\n"), sourceKind: input.sourceTokenKind }).count;
    } else {
      current = [];
      currentTokens = 0;
    }
  };

  for (const section of input.sections.map((item) => item.trim()).filter(Boolean)) {
    const sectionTokens = countModelTokens({ text: section, sourceKind: input.sourceTokenKind }).count;
    if (sectionTokens > input.hardCapTokens) {
      if (current.length && currentTokens + sectionTokens > input.targetTokens) {
        flush({ retainOverlap: false });
      }
      // Oversized single section (unsectioned blob / minified content): split by
      // token-id windows in O(n) instead of re-tokenizing a growing slice per word.
      // current is empty here: retained overlap would combine with the first split
      // piece and can push it back over the hard cap.
      const pieces = splitTextByTokenWindow(section, input.hardCapTokens, input.sourceTokenKind);
      for (let p = 0; p < pieces.length; p++) {
        const piece = pieces[p]!;
        if (p < pieces.length - 1) {
          current.push(piece);
          flush();
        } else {
          // Carry the final partial piece so it can merge with the next section.
          current.push(piece);
          currentTokens += countModelTokens({ text: piece, sourceKind: input.sourceTokenKind }).count;
        }
      }
      continue;
    }
    if (current.length && currentTokens + sectionTokens > input.targetTokens) flush();
    current.push(section);
    currentTokens += sectionTokens;
  }
  flush();
  return chunks;
}

export function chunkCode(input: ChunkInput): SourceChunk[] {
  assertChunkText(input);
  const header = input.path ? [`// file: ${input.path}`] : [];
  const sections = `${header.join("\n")}\n${input.text}`
    .split(/(?=^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+)/gm)
    .map((section) => section.trim())
    .filter(Boolean);
  return packSections({
    sourceId: input.sourceId,
    sourceKind: "code",
    sections,
    targetTokens: 600,
    hardCapTokens: 900,
    path: input.path,
    semanticPrefix: input.title ?? input.path,
    sourceTokenKind: "code"
  });
}

export function chunkDocs(input: ChunkInput): SourceChunk[] {
  assertChunkText(input);
  const sections = input.text
    .split(/(?=^#{1,6}\s+)/gm)
    .map((section) => section.trim())
    .filter(Boolean);
  return packSections({
    sourceId: input.sourceId,
    sourceKind: "docs",
    sections,
    targetTokens: 700,
    hardCapTokens: 900,
    overlapTokens: 75,
    path: input.path,
    semanticPrefix: input.title ?? input.path,
    sourceTokenKind: "markdown"
  });
}

export function chunkChatTurns(input: ChunkInput & { turns?: string[] }): SourceChunk[] {
  assertChunkText(input);
  if (input.turns !== undefined && (!Array.isArray(input.turns) || input.turns.some((turn) => typeof turn !== "string"))) {
    throw new TypeError("Chat turns must be an array of strings");
  }
  const turns = input.turns ?? input.text.split(/\n(?=(?:user|assistant|system|tool):)/i).filter(Boolean);
  const chunks: SourceChunk[] = [];
  for (let index = 0; index < turns.length; index += 4) {
    const text = turns.slice(index, index + 4).join("\n").trim();
    const packed = packSections({
      sourceId: input.sourceId,
      sourceKind: "chats",
      sections: [text],
      targetTokens: 800,
      hardCapTokens: 800,
      path: input.path,
      semanticPrefix: input.title ?? input.path,
      sourceTokenKind: "prose"
    });
    for (const chunk of packed) {
      const chunkIndex = chunks.length;
      chunks.push({
        ...chunk,
        id: `${input.sourceId}:chunk:${chunkIndex}`,
        metadata: {
          ...chunk.metadata,
          semantic_path: `${input.title ?? input.path ?? input.sourceId}#${chunkIndex + 1}`
        }
      });
    }
  }
  return chunks;
}

export function chunkReceipt(input: ChunkInput): SourceChunk[] {
  assertChunkText(input);
  return [
    makeChunk({
      sourceId: input.sourceId,
      sourceKind: "receipts",
      index: 0,
      text: input.text,
      path: input.path,
      semanticPath: input.title ?? input.path ?? input.sourceId,
      sourceTokenKind: "mixed"
    })
  ];
}

export function createReceiptRollup(input: ChunkInput & { primaryChunkIds: string[] }): SourceChunk {
  assertChunkText(input);
  return makeChunk({
    sourceId: input.sourceId,
    sourceKind: "receipts",
    index: 1,
    text: input.text,
    path: input.path,
    semanticPath: `${input.title ?? input.sourceId}#day-1-rollup`,
    sourceTokenKind: "mixed",
    parentChunkId: input.primaryChunkIds.join(","),
    derived: true
  });
}
