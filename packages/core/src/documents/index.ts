// internal.ts is intentionally NOT re-exported — it holds all private helpers. types/write/queries
// each export ONLY public symbols, so `export *` here cannot leak a private. Adding
// `export * from "./internal.js"` would leak ~47 helpers; the documents encapsulation guard fails if you do.
export type * from "./types.js";
export * from "./embedding-keys.js";
export type {
  LocalDocumentArchiveCursor,
  LocalDocumentArchiveBatchInput,
  LocalDocumentArchiveBatchResult,
  LocalDocumentMaintenanceScope,
  LocalDocumentPruneCursor,
  LocalDocumentPruneBatchInput,
  LocalDocumentPruneBatchResult
} from "./local-index-runtime.js";
export * from "./write.js";
export * from "./move.js";
export * from "./queries.js";
export * from "./presentation.js";
export * from "./compile.js";
export {
  assessDocumentLifecycle,
  planDocumentGardener,
  scoreDocumentInjectionCandidate
} from "./lifecycle.js";
