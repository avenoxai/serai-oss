import type { DocumentChunk } from "../types.js";

export const DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA = "stableEmbeddingKey";
export const DOCUMENT_CHUNK_STABLE_EMBEDDING_OCCURRENCE_METADATA = "stableEmbeddingOccurrence";

export interface DocumentChunkStableEmbeddingKeyInput {
  documentId: string;
  contentHash: string;
  occurrence: number;
}

export function documentChunkStableEmbeddingKey(input: DocumentChunkStableEmbeddingKeyInput): string {
  if (!input.documentId.trim()) throw new Error("Stable document chunk embedding key requires documentId.");
  if (!input.contentHash.trim()) throw new Error("Stable document chunk embedding key requires contentHash.");
  if (!Number.isInteger(input.occurrence) || input.occurrence < 0) {
    throw new Error("Stable document chunk embedding key occurrence must be a non-negative integer.");
  }
  return `${input.documentId}:${input.contentHash}:${input.occurrence}`;
}

export function stableEmbeddingKeyForDocumentChunk(chunk: DocumentChunk): string {
  const value = chunk.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA];
  return typeof value === "string" && value.trim().length > 0 ? value : chunk.id;
}

export function documentChunkRetrievalRecordId(chunk: DocumentChunk): string {
  return `retr_doc_${stableEmbeddingKeyForDocumentChunk(chunk)}`;
}
