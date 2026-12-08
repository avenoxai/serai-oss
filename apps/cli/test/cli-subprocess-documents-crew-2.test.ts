import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("document commands", () => {

    it("moves a document through the JSONL runtime store", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-document-move-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const created = await runHub([
          "document-create",
          "--json",
          "--path",
          "notes/original.md",
          "--title",
          "Original",
          "--content",
          "# Original\n\nMove me without changing content."
        ], env);
        expect(created.code).toBe(0);
        const createdPayload = parseJson(created.stdout) as {
          document: { id: string; contentHash: string };
          revision: { id: string; content: string };
        };

        const moved = await runHub([
          "document-move",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--parentRevision",
          createdPayload.revision.id,
          "--path",
          "archive/moved.md",
          "--title",
          "Moved"
        ], env);
        expect(moved.code).toBe(0);
        const movedPayload = parseJson(moved.stdout) as {
          document: { id: string; path: string; title: string; currentVersion: number; contentHash: string };
          revision: { operation: string; parentRevisionId: string; content: string };
          receipt: { toolName: string };
          version: { operation: string };
        };
        expect(movedPayload.document).toMatchObject({
          id: createdPayload.document.id,
          path: "archive/moved.md",
          title: "Moved",
          currentVersion: 2,
          contentHash: createdPayload.document.contentHash
        });
        expect(movedPayload.revision).toMatchObject({
          operation: "move",
          parentRevisionId: createdPayload.revision.id,
          content: createdPayload.revision.content
        });
        expect(movedPayload.receipt.toolName).toBe("hub_move_document");
        expect(movedPayload.version.operation).toBe("update");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("exposes faceted search, backlinks, and provenance over a JSONL runtime store", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-doc-oversight-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const target = await runHub(["document-create", "--json", "--path", "notes/beta.md", "--title", "Beta", "--content", "# Beta\n\nbeta note about kappa"], env);
        expect(target.code).toBe(0);
        const targetPayload = parseJson(target.stdout) as { document: { id: string } };

        const linker = await runHub(["document-create", "--json", "--path", "notes/alpha.md", "--title", "Alpha", "--content", "# Alpha\n\nalpha note about kappa, see [[beta]]"], env);
        expect(linker.code).toBe(0);
        const linkerPayload = parseJson(linker.stdout) as { document: { id: string } };

        const offTree = await runHub(["document-create", "--json", "--path", "src/gamma.md", "--title", "Gamma", "--content", "# Gamma\n\ngamma note about kappa"], env);
        expect(offTree.code).toBe(0);

        // Faceted search: path:notes narrows to the notes/ subtree even though all three match "kappa".
        const search = await runHub(["document-search", "--json", "--query", "path:notes kappa", "--limit", "20"], env);
        expect(search.code).toBe(0);
        const searchPayload = parseJson(search.stdout) as {
          items: Array<{ document: { path: string } }>;
          retrievalReceipt: { metadata: { mode: string; appliedFacets?: { path?: string } } };
        };
        expect(searchPayload.items.length).toBeGreaterThan(0);
        expect(searchPayload.items.every((item) => item.document.path.includes("notes/"))).toBe(true);
        expect(searchPayload.retrievalReceipt.metadata.appliedFacets?.path).toBe("notes");

        // Backlinks: beta is referenced by alpha's [[beta]] wikilink.
        const backlinks = await runHub(["document-backlinks", "--json", "--documentId", targetPayload.document.id], env);
        expect(backlinks.code).toBe(0);
        const backlinksPayload = parseJson(backlinks.stdout) as {
          document: { id: string };
          backlinks: Array<{ fromDocumentId: string; fromPath: string }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(backlinksPayload.document.id).toBe(targetPayload.document.id);
        expect(backlinksPayload.backlinks.map((link) => link.fromDocumentId)).toContain(linkerPayload.document.id);
        expect(backlinksPayload.retrievalReceipt.metadata.mode).toBe("document-backlinks");

        // Provenance for a single doc: authoring actor resolved, freshly written → not stale.
        const provenance = await runHub(["document-provenance", "--json", "--documentId", linkerPayload.document.id], env);
        expect(provenance.code).toBe(0);
        const provenancePayload = parseJson(provenance.stdout) as {
          items: Array<{ documentId: string; authoringActorId?: string; isStale: boolean }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(provenancePayload.items.map((item) => item.documentId)).toEqual([linkerPayload.document.id]);
        expect(typeof provenancePayload.items[0]?.authoringActorId).toBe("string");
        expect(provenancePayload.items[0]?.isStale).toBe(false);
        expect(provenancePayload.retrievalReceipt.metadata.mode).toBe("document-provenance");

        // Whole-corpus provenance returns every visible doc.
        const allProv = await runHub(["document-provenance", "--json"], env);
        expect(allProv.code).toBe(0);
        const allProvPayload = parseJson(allProv.stdout) as { items: Array<{ documentId: string }> };
        expect(allProvPayload.items.length).toBeGreaterThanOrEqual(3);

        // Note-link graph: alpha's [[beta]] resolves to a directed edge over the readable corpus.
        const graph = await runHub(["document-graph", "--json"], env);
        expect(graph.code).toBe(0);
        const graphPayload = parseJson(graph.stdout) as {
          nodes: Array<{ id: string }>;
          edges: Array<{ source: string; target: string }>;
          truncated: boolean;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(graphPayload.nodes.map((node) => node.id)).toEqual(
          expect.arrayContaining([linkerPayload.document.id, targetPayload.document.id])
        );
        expect(
          graphPayload.edges.some((edge) => edge.source === linkerPayload.document.id && edge.target === targetPayload.document.id)
        ).toBe(true);
        expect(graphPayload.truncated).toBe(false);
        expect(graphPayload.retrievalReceipt.metadata.mode).toBe("document-graph");

        // --maxNodes caps the graph and flags truncation (no silent cap).
        const capped = await runHub(["document-graph", "--json", "--maxNodes", "1"], env);
        expect(capped.code).toBe(0);
        const cappedPayload = parseJson(capped.stdout) as { nodes: unknown[]; truncated: boolean };
        expect(cappedPayload.nodes).toHaveLength(1);
        expect(cappedPayload.truncated).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
