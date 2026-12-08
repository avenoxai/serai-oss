import { describe, expect, it } from "vitest";

import { buildCompiledContextSourceDocumentInput, COMPILED_DOCUMENT_MAX_BYTES } from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";

function seedSourceDocument(store: InMemoryHubStore) {
  return store.upsertDocument({
    workspaceId,
    projectId,
    actorId,
    contextSourceId: "ctx_prd",
    path: "raw/source.md",
    title: "Raw Source",
    content: "# Raw Source\n\nVault note says compiled recall should cite distilled knowledge."
  });
}

describe("document-compile", () => {
  it("creates a compiled document with source provenance, receipt, version, chunks, and search visibility", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const source = seedSourceDocument(store);

    const compiledInput = buildCompiledContextSourceDocumentInput({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      contextSourceId: "ctx_prd",
      title: "Compiled Vault Knowledge",
      content: "# Compiled Vault Knowledge\n\nCompiled recall should rank one curated note instead of raw-note scatter.",
      sourceRevisionIds: [source.revision.id],
      sourceChunkIds: source.chunks.map((chunk) => chunk.id)
    });
    const result = store.upsertDocument(compiledInput);

    expect(result.created).toBe(true);
    expect(result.receipt.toolName).toBe("hub_create_document");
    expect(result.version.resourceKind).toBe("document");
    expect(result.revision.sourceReceiptId).toBe(result.receipt.id);
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.document.metadata).toMatchObject({
      documentRole: "compiled-knowledge",
      compiledFromSource: {
        sourceId: "ctx_prd",
        sourceRevisionIds: [source.revision.id],
        sourceChunkIds: source.chunks.map((chunk) => chunk.id)
      }
    });

    const search = store.searchDocuments({
      workspaceId,
      projectId,
      actorId,
      surface: "codex",
      query: "curated note raw scatter"
    });
    expect(search.items.some((item) => item.document.id === result.document.id)).toBe(true);
  });

  it("re-compiles to a new revision of the existing compiled document", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    seedSourceDocument(store);

    const firstInput = buildCompiledContextSourceDocumentInput({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      contextSourceId: "ctx_prd",
      title: "Compiled Vault Knowledge",
      content: "# First\n\nCompiled body v1."
    });
    const first = store.upsertDocument(firstInput);
    const secondInput = buildCompiledContextSourceDocumentInput({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      contextSourceId: "ctx_prd",
      title: "Compiled Vault Knowledge",
      content: "# Second\n\nCompiled body v2."
    });
    const second = store.upsertDocument(secondInput);

    expect(second.created).toBe(false);
    expect(second.document.id).toBe(first.document.id);
    expect(second.revision.id).not.toBe(first.revision.id);
    expect(second.revision.parentRevisionId).toBe(first.revision.id);
    expect(second.document.currentVersion).toBe(first.document.currentVersion + 1);
  });

  it("throws clear validation errors for missing source, wrong source kind, empty body, and oversized body", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_repo",
      workspaceId,
      projectId,
      scope: "project",
      type: "git-repo",
      name: "Repo",
      rootUri: "file:///repo",
      includeGlobs: ["**/*"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true
    });

    const base = {
      dataset,
      workspaceId,
      projectId,
      actorId,
      title: "Compiled",
      content: "body"
    };

    expect(() => buildCompiledContextSourceDocumentInput({ ...base, contextSourceId: "ctx_missing" })).toThrow(/Context source ctx_missing was not found in scope/);
    expect(() => buildCompiledContextSourceDocumentInput({ ...base, contextSourceId: "ctx_repo" })).toThrow(/requires obsidian-vault or markdown-folder/);
    expect(() => buildCompiledContextSourceDocumentInput({ ...base, contextSourceId: "ctx_prd", content: "   " })).toThrow(/requires non-empty compiled markdown body/);
    expect(() => buildCompiledContextSourceDocumentInput({
      ...base,
      contextSourceId: "ctx_prd",
      content: "x".repeat(COMPILED_DOCUMENT_MAX_BYTES + 1)
    })).toThrow(/Compiled document body exceeds/);
  });
});
