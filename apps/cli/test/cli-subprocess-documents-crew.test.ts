import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("document commands", () => {

    it("rejects zero line numbers without changing document content", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-document-zero-line-")));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const created = await runHub([
          "document-create",
          "--json",
          "--title",
          "Zero line fixture",
          "--content",
          "first line\nsecond line"
        ], env);
        expect(created.code).toBe(0);
        const createdPayload = parseJson(created.stdout) as {
          document: { id: string };
          revision: { id: string; content: string };
        };

        const rejected = await runHub([
          "document-edit-lines",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--parentRevision",
          createdPayload.revision.id,
          "--startLine",
          "0",
          "--endLine",
          "0",
          "--replacementContent",
          "overwritten"
        ], env);
        expect(rejected.code).not.toBe(0);

        const after = await runHub([
          "document-content",
          "--json",
          "--documentId",
          createdPayload.document.id
        ], env);
        expect(after.code).toBe(0);
        const afterPayload = parseJson(after.stdout) as { content: string; revision: { id: string } };
        expect(afterPayload).toMatchObject({
          content: createdPayload.revision.content,
          revision: { id: createdPayload.revision.id }
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("names the offending flag for every out-of-range line number and leaves the document alone", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-document-line-range-")));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const created = await runHub([
          "document-create", "--json", "--title", "Line range fixture", "--content", "first line\nsecond line"
        ], env);
        expect(created.code).toBe(0);
        const createdPayload = parseJson(created.stdout) as {
          document: { id: string };
          revision: { id: string; content: string };
        };
        const target = ["--documentId", createdPayload.document.id];
        const edit = ["document-edit-lines", "--json", ...target, "--parentRevision", createdPayload.revision.id, "--replacementContent", "overwritten"];

        // A zero end line used to fall back to the start line and rewrite that line instead.
        for (const [argv, flag, received] of [
          [[...edit, "--startLine", "2", "--endLine", "0"], "endLine", "0"],
          [[...edit, "--startLine", "-1"], "startLine", "-1"],
          [["document-lines", "--json", ...target, "--startLine", "0"], "startLine", "0"]
        ] as const) {
          const rejected = await runHub([...argv], env);
          expect(rejected.code).toBe(2);
          expect(parseJson(rejected.stdout)).toMatchObject({
            error: {
              code: "invalid_arguments",
              message: expect.stringMatching(new RegExp(`--${flag}\\b.*greater than or equal to 1 but received: ${received}`, "s"))
            }
          });
        }

        const after = await runHub(["document-content", "--json", ...target], env);
        expect(after.code).toBe(0);
        expect(parseJson(after.stdout)).toMatchObject({
          content: createdPayload.revision.content,
          revision: { id: createdPayload.revision.id }
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("creates, updates, retrieves, searches, lists, and archives a document through the JSONL runtime store", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-documents-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const created = await runHub([
          "document-create",
          "--json",
          "--path",
          "docs/agent-brief.md",
          "--title",
          "Agent Brief",
          "--content",
          "Upload markdown into the hub context. Alpha beta gamma."
        ], env);
        expect(created.code).toBe(0);
        const createdPayload = parseJson(created.stdout) as {
          document: { id: string; currentVersion: number; status: string; path: string };
          revision: { id: string; content: string };
          chunks: Array<{ content: string; tokenCount: number }>;
          receipt: { toolName: string; riskLevel: string };
        };
        expect(createdPayload.document).toMatchObject({
          currentVersion: 1,
          status: "active",
          path: "docs/agent-brief.md"
        });
        expect(createdPayload.revision.content).toContain("Alpha beta gamma");
        expect(createdPayload.chunks[0]?.tokenCount).toBeGreaterThan(0);
        expect(createdPayload.receipt).toMatchObject({ toolName: "hub_create_document", riskLevel: "write" });

        const updated = await runHub([
          "document-update",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--parentRevision",
          createdPayload.revision.id,
          "--path",
          "docs/agent-brief.md",
          "--title",
          "Agent Brief",
          "--content",
          "Updated hub context document. Delta epsilon zeta."
        ], env);
        expect(updated.code).toBe(0);
        const updatedPayload = parseJson(updated.stdout) as {
          document: { currentVersion: number };
          revision: { id: string; content: string; parentRevisionId: string };
          receipt: { toolName: string };
        };
        expect(updatedPayload.document.currentVersion).toBe(2);
        expect(updatedPayload.revision.parentRevisionId).toBe(createdPayload.revision.id);
        expect(updatedPayload.revision.content).toContain("Delta epsilon zeta");
        expect(updatedPayload.receipt.toolName).toBe("hub_update_document");

        const listed = await runHub(["documents", "--json", "--limit", "20"], env);
        expect(listed.code).toBe(0);
        const listedPayload = parseJson(listed.stdout) as { documents: Array<{ id: string; title: string }> };
        expect(listedPayload.documents.some((document) => document.id === createdPayload.document.id)).toBe(true);

        const content = await runHub([
          "document-content",
          "--json",
          "--documentId",
          createdPayload.document.id
        ], env);
        expect(content.code).toBe(0);
        const contentPayload = parseJson(content.stdout) as {
          content: string;
          revision: { id: string };
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(contentPayload.revision.id).toBe(updatedPayload.revision.id);
        expect(contentPayload.content).toContain("Delta epsilon zeta");
        expect(contentPayload.retrievalReceipt.metadata.mode).toBe("document-content");

        const lines = await runHub([
          "document-lines",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--startLine",
          "1",
          "--endLine",
          "1"
        ], env);
        expect(lines.code).toBe(0);
        const linesPayload = parseJson(lines.stdout) as {
          totalLines: number;
          lines: Array<{ lineNumber: number; content: string }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(linesPayload.totalLines).toBe(1);
        expect(linesPayload.lines[0]).toMatchObject({ lineNumber: 1, content: expect.stringContaining("Delta epsilon zeta") });
        expect(linesPayload.retrievalReceipt.metadata.mode).toBe("document-lines");

        const patched = await runHub([
          "document-edit-lines",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--parentRevision",
          updatedPayload.revision.id,
          "--startLine",
          "1",
          "--endLine",
          "1",
          "--replacementContent",
          "Line edited hub context document. Eta theta iota."
        ], env);
        expect(patched.code).toBe(0);
        const patchedPayload = parseJson(patched.stdout) as {
          document: { currentVersion: number };
          revision: { id: string; content: string; parentRevisionId: string };
          linePatch: { insertedLineCount: number; deletedLineCount: number };
        };
        expect(patchedPayload.document.currentVersion).toBe(3);
        expect(patchedPayload.revision.parentRevisionId).toBe(updatedPayload.revision.id);
        expect(patchedPayload.revision.content).toContain("Eta theta iota");
        expect(patchedPayload.linePatch).toMatchObject({ insertedLineCount: 1, deletedLineCount: 1 });

        const context = await runHub([
          "document-context",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--query",
          "iota",
          "--maxChunks",
          "2"
        ], env);
        expect(context.code).toBe(0);
        const contextPayload = parseJson(context.stdout) as {
          chunks: Array<{ content: string }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(contextPayload.chunks[0]?.content).toContain("iota");
        expect(contextPayload.retrievalReceipt.metadata.mode).toBe("document-context");

        const search = await runHub([
          "document-search",
          "--json",
          "--query",
          "iota",
          "--limit",
          "5"
        ], env);
        expect(search.code).toBe(0);
        const searchPayload = parseJson(search.stdout) as {
          items: Array<{ document: { id: string }; revision: Record<string, unknown>; chunk: { snippet: string; content?: string } }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(searchPayload.items.some((item) => item.document.id === createdPayload.document.id)).toBe(true);
        expect(searchPayload.items[0]?.chunk.snippet).toContain("iota");
        expect(searchPayload.items[0]?.revision).not.toHaveProperty("content");
        expect(searchPayload.items[0]?.chunk).not.toHaveProperty("content");
        expect(searchPayload.retrievalReceipt.metadata.mode).toBe("document-search");

        const reindexed = await runHub([
          "document-reindex",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--maxTokens",
          "0"
        ], env);
        expect(reindexed.code).toBe(0);
        const reindexedPayload = parseJson(reindexed.stdout) as {
          requestedDocuments: number;
          candidateChunks: number;
          embedded: number;
          deferred: number;
          warnings: string[];
        };
        expect(reindexedPayload).toMatchObject({
          requestedDocuments: 1,
          candidateChunks: 0,
          embedded: 0,
          deferred: 0
        });
        expect(reindexedPayload.warnings.join("\n")).toMatch(/no embedding backend/);

        const history = await runHub([
          "document-history",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--windowDays",
          "3",
          "--maxChanges",
          "5"
        ], env);
        expect(history.code).toBe(0);
        const historyPayload = parseJson(history.stdout) as {
          currentRevision: { id: string };
          retention: { selectedBy: string };
          changes: Array<{ diff: { newLines: string[] } }>;
          retrievalReceipt: { metadata: { mode: string } };
        };
        expect(historyPayload.currentRevision.id).toBe(patchedPayload.revision.id);
        expect(historyPayload.retention.selectedBy).toMatch(/window-days|max-changes/);
        expect(historyPayload.changes[0]?.diff.newLines.join("\n")).toContain("Eta theta iota");
        expect(historyPayload.retrievalReceipt.metadata.mode).toBe("document-history");

        const restored = await runHub([
          "document-restore",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--targetRevision",
          updatedPayload.revision.id,
          "--parentRevision",
          patchedPayload.revision.id
        ], env);
        expect(restored.code).toBe(0);
        const restoredPayload = parseJson(restored.stdout) as {
          document: { currentVersion: number };
          revision: { id: string; operation: string; content: string; parentRevisionId: string };
        };
        expect(restoredPayload.document.currentVersion).toBe(4);
        expect(restoredPayload.revision).toMatchObject({
          operation: "restore",
          parentRevisionId: patchedPayload.revision.id,
          content: expect.stringContaining("Delta epsilon zeta")
        });

        const archived = await runHub([
          "document-archive",
          "--json",
          "--documentId",
          createdPayload.document.id,
          "--parentRevision",
          restoredPayload.revision.id
        ], env);
        expect(archived.code).toBe(0);
        const archivedPayload = parseJson(archived.stdout) as {
          document: { status: string; currentVersion: number };
          revision: { operation: string; parentRevisionId: string };
          receipt: { toolName: string };
        };
        expect(archivedPayload.document).toMatchObject({ status: "archived", currentVersion: 5 });
        expect(archivedPayload.revision).toMatchObject({
          operation: "archive",
          parentRevisionId: restoredPayload.revision.id
        });
        expect(archivedPayload.receipt.toolName).toBe("hub_archive_document");

        const afterArchive = await runHub(["documents", "--json", "--limit", "20"], env);
        expect(afterArchive.code).toBe(0);
        const afterArchivePayload = parseJson(afterArchive.stdout) as { documents: Array<{ id: string }> };
        expect(afterArchivePayload.documents.some((document) => document.id === createdPayload.document.id)).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
