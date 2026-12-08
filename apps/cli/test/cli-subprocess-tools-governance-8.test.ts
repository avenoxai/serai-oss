import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("document-compile command", () => {
    it("creates and revises a compiled knowledge document for a markdown context source", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-document-compile-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const first = await runHub([
          "document-compile",
          "--json",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex",
          "--surface",
          "codex",
          "--contextSource",
          "ctx_prd",
          "--title",
          "Compiled PRD Knowledge",
          "--content",
          "# Compiled PRD Knowledge\n\nThe compiled vault path stores agent-authored markdown."
        ], env);
        expect(first.code).toBe(0);
        const firstPayload = parseJson(first.stdout) as {
          document: { id: string; currentVersion: number; metadata?: Record<string, unknown> };
          revision: { id: string; sourceReceiptId?: string };
          receipt: { id: string; toolName: string };
          version: { resourceKind: string };
        };
        expect(firstPayload.receipt.toolName).toBe("hub_create_document");
        expect(firstPayload.version.resourceKind).toBe("document");
        expect(firstPayload.revision.sourceReceiptId).toBe(firstPayload.receipt.id);
        expect(firstPayload.document.metadata).toMatchObject({
          documentRole: "compiled-knowledge",
          compiledFromSource: { sourceId: "ctx_prd" }
        });

        const second = await runHub([
          "document-compile",
          "--json",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex",
          "--surface",
          "codex",
          "--contextSource",
          "ctx_prd",
          "--title",
          "Compiled PRD Knowledge",
          "--content",
          "# Compiled PRD Knowledge\n\nUpdated compiled markdown."
        ], env);
        expect(second.code).toBe(0);
        const secondPayload = parseJson(second.stdout) as {
          document: { id: string; currentVersion: number };
          revision: { parentRevisionId?: string };
          receipt: { toolName: string };
        };
        expect(secondPayload.receipt.toolName).toBe("hub_update_document");
        expect(secondPayload.document.id).toBe(firstPayload.document.id);
        expect(secondPayload.document.currentVersion).toBe(firstPayload.document.currentVersion + 1);
        expect(secondPayload.revision.parentRevisionId).toBe(firstPayload.revision.id);

        const search = await runHub([
          "document-search",
          "--json",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex",
          "--surface",
          "codex",
          "--query",
          "updated compiled markdown"
        ], env);
        expect(search.code).toBe(0);
        const searchPayload = parseJson(search.stdout) as { items: Array<{ document: { id: string } }> };
        expect(searchPayload.items.some((item) => item.document.id === firstPayload.document.id)).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
