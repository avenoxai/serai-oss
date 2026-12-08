import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  DOCUMENT_SEARCH_SNIPPET_MAX_CHARS,
  InMemoryHubStore
} from "@serai/core";
import { handleDocumentsCommand } from "../src/handlers/documents.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function store(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

describe("handleDocumentsCommand", () => {
  it("keeps the installed documents skill aligned with the live document-search query flag", () => {
    const skillPath = resolve(fileURLToPath(new URL("../../../.agents/skills/serai-documents/SKILL.md", import.meta.url)));
    const skill = readFileSync(skillPath, "utf8");
    const searchSection = skill.match(/### Search documents[\s\S]*?### Line-precise reads and edits/)?.[0] ?? "";

    // The invariant is the search flag, not the scope flags around it: a bound repository resolves
    // workspace/project/actor itself, so the example no longer spells them.
    expect(searchSection).toMatch(/hub document-search [^\n]*--query "<query>"/);
    expect(searchSection).not.toMatch(/hub document-search [^\n]*--subject/);
  });

  it("keeps CLI and MCP wired to the one shared core response projector", () => {
    const cliSource = readFileSync(resolve(fileURLToPath(new URL("../src/handlers/documents.ts", import.meta.url))), "utf8");
    const mcpSource = readFileSync(resolve(fileURLToPath(new URL("../../mcp-server/src/tools/documents.ts", import.meta.url))), "utf8");

    expect(cliSource).toContain("projectDocumentSearchResultForAgent");
    expect(cliSource).toContain("}), query, Boolean(flags.verbose))");
    expect(mcpSource).toContain("projectDocumentSearchResultForAgent");
    expect(mcpSource).toContain("}), input.query, input.includeFullContent)");
    for (const source of [cliSource, mcpSource]) {
      expect(source).not.toContain("function documentSearchResponseForAgent");
      expect(source).not.toContain("function boundedDocumentSearchSnippet");
    }
  });

  it("creates, lists, and reads a document through the runtime store", async () => {
    const runtimeStore = store();

    const created = await handleDocumentsCommand({
      command: "document-create",
      flags: {
        surface: "codex",
        path: "docs/handler.md",
        title: "Handler Doc",
        content: "Handler extracted document content."
      },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { document: { id: string; path: string }; revision: { content: string } };

    expect(created.document.path).toBe("docs/handler.md");
    expect(created.revision.content).toContain("Handler extracted document content.");

    const listed = await handleDocumentsCommand({
      command: "documents",
      flags: { surface: "codex" },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { documents: Array<{ id: string }> };

    expect(listed.documents.some((document) => document.id === created.document.id)).toBe(true);

    const content = await handleDocumentsCommand({
      command: "document-content",
      flags: { surface: "codex", documentId: created.document.id },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { content: string };

    expect(content.content).toContain("Handler extracted document content.");
  });

  it("throws the existing message when document-search lacks a query", async () => {
    await expect(handleDocumentsCommand({
      command: "document-search",
      flags: { surface: "codex" },
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    })).rejects.toThrow(/document-search requires --query or --task/);
  });

  it("centers a bounded late-match search snippet and returns full records only with --verbose", async () => {
    const runtimeStore = store();
    const marker = "agent-native-doc-search-marker";
    runtimeStore.upsertDocument({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      path: "docs/oversized-search-result.md",
      title: "Oversized Search Result",
      content: `${"a".repeat(850)} ${marker} ${"z".repeat(850)}`
    });

    const compact = await handleDocumentsCommand({
      command: "document-search",
      flags: { surface: "codex", query: marker, limit: 1 },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as {
      items: Array<{
        document: { id: string; path: string };
        revision: Record<string, unknown>;
        chunk: Record<string, unknown> & {
          snippet: string;
          snippetMatchKind: string;
          snippetTruncated: boolean;
          snippetTruncatedAtStart: boolean;
          snippetTruncatedAtEnd: boolean;
        };
        citationId: string;
        score: number;
      }>;
    };

    expect(compact.items).toHaveLength(1);
    expect(compact.items[0]?.document.path).toBe("docs/oversized-search-result.md");
    expect(compact.items[0]?.revision).not.toHaveProperty("content");
    expect(compact.items[0]?.chunk).not.toHaveProperty("content");
    expect(compact.items[0]?.chunk.snippet.length).toBeLessThanOrEqual(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
    expect(compact.items[0]?.chunk.snippet).toContain(marker);
    expect(compact.items[0]?.chunk.snippetMatchKind).toBe("literal-query");
    expect(compact.items[0]?.chunk.snippetTruncated).toBe(true);
    expect(compact.items[0]?.chunk.snippetTruncatedAtStart).toBe(true);
    expect(compact.items[0]?.chunk.snippetTruncatedAtEnd).toBe(true);
    expect(compact.items[0]?.citationId).toMatch(/^citation_/);
    expect(JSON.stringify(compact).length).toBeLessThan(5_000);

    const verbose = await handleDocumentsCommand({
      command: "document-search",
      flags: { surface: "codex", query: marker, limit: 1, verbose: true },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as {
      items: Array<{ revision: { content: string }; chunk: { content: string } }>;
    };

    expect(verbose.items[0]?.revision.content.length).toBeGreaterThan(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
    expect(verbose.items[0]?.chunk.content).toContain(marker);
  });
});
