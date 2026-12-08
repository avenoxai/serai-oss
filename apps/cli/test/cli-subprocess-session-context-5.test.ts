import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, createReceipt, JsonlHubStore } from "@serai/core";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("context command", () => {
    it("returns a bounded retrieval-first frame by default", async () => {
      const result = await runHub(["context", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        version: string;
        scope: { workspaceId: string; projectId?: string; surface: string };
        retrieval: { items: unknown[]; citations: unknown[] };
        memoryProvider?: unknown;
        diagnostics: { bodyTokens: number; wireBytes: number; budget?: { effective: { maxFrameTokens: number } } };
        workspace?: unknown;
        receipts?: unknown;
      };
      expect(parsed.version).toBe("context-frame.v1");
      expect(parsed.scope).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
      expect(parsed.memoryProvider).toBeDefined();
      expect(parsed.retrieval.items).toEqual(expect.any(Array));
      expect(parsed.retrieval.citations).toEqual(expect.any(Array));
      expect(parsed.workspace).toBeUndefined();
      expect(parsed.receipts).toBeUndefined();
      expect(parsed.diagnostics.bodyTokens).toBeLessThanOrEqual(2_000);
      expect(parsed.diagnostics.budget?.effective.maxFrameTokens).toBe(2_000);
      expect(parsed.diagnostics.wireBytes).toBeGreaterThan(0);
    });

    it("preserves the legacy full bundle behind --verbose", async () => {
      const result = await runHub(["context", "--json", "--verbose"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed.workspace).toBeDefined();
      expect(parsed.project).toBeDefined();
      expect(parsed.agentDirectory).toBeDefined();
      expect(parsed.items).toBeDefined();
      expect(parsed.receipts).toBeDefined();
      expect(parsed.state).toBeDefined();
      expect(parsed.version).toBeUndefined();
    });

    it("accepts retrieval budget, event, force refresh, and task hint flags", async () => {
      const result = await runHub([
        "context",
        "--json",
        "--taskHint",
        "ADR-0013",
        "--event",
        "UserPromptSubmit",
        "--budget",
        "custom",
        "--maxItems",
        "2",
        "--maxTokens",
        "500",
        "--forceRefresh"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        retrieval: { items: unknown[] };
        diagnostics: {
          requestDiagnostics: {
            retrieval: { effective: { tier: string; maxItems: number; maxTokens: number }; returned: { items: number } };
          };
          retrievalQuality: { cacheStatus?: string };
        };
      };
      expect(parsed.retrieval.items.length).toBeLessThanOrEqual(2);
      expect(parsed.diagnostics.requestDiagnostics.retrieval.effective).toMatchObject({ tier: "custom", maxItems: 2, maxTokens: 500 });
      expect(parsed.diagnostics.requestDiagnostics.retrieval.returned.items).toBeGreaterThanOrEqual(parsed.retrieval.items.length);
      expect(parsed.diagnostics.retrievalQuality).toBeDefined();
    });

    it("keeps legacy per-collection structural payload sections under --verbose", async () => {
      const result = await runHub(["context", "--json", "--verbose", "--collectionLimits", "tools=2,receipts=1,facts=1"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        tools: unknown[];
        receipts: unknown[];
        facts: unknown[];
        diagnostics: { collectionLimits: Record<string, number>; counts: Record<string, { truncated: boolean }> };
        state: { collectionLimits: { collections: Record<string, number> } };
      };
      expect(parsed.tools).toHaveLength(2);
      expect(parsed.receipts).toHaveLength(1);
      expect(parsed.facts).toHaveLength(1);
      expect(parsed.diagnostics.collectionLimits.tools).toBe(2);
      expect(parsed.state.collectionLimits.collections.receipts).toBe(1);
      expect(parsed.diagnostics.counts.tools?.truncated).toBe(true);
    });

    it("bounds a real large-store response, preserves narrow retrieval, and excludes unrelated receipts", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-context-compact-"));
      const storePath = join(tempDir, "store.jsonl");
      const queryMarker = "compact-context-memory-marker-0820";
      const excludedReceiptMarker = "excluded-receipt-payload-marker-0820";
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        store.recordMemory({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          namespace: "dogfood",
          subject: "compact context retrieval proof",
          content: `Useful narrow evidence ${queryMarker}`
        });
        for (let index = 0; index < 40; index++) {
          store.appendReceipt(createReceipt({
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            toolName: `hub.large_context_fixture_${index}`,
            riskLevel: "write",
            status: "executed",
            input: { index },
            metadata: { fixture: `${excludedReceiptMarker}-${index}-${"x".repeat(12_000)}` }
          }));
        }
        const env = { SERAI_STORE_PATH: storePath };
        const compact = await runHub([
          "context", "--json", "--query", queryMarker, "--budget", "low", "--include", "memories"
        ], env);
        expect(compact.code).toBe(0);
        expect(Buffer.byteLength(compact.stdout)).toBeLessThan(20_000);
        expect(compact.stdout).not.toContain(excludedReceiptMarker);
        const compactPayload = parseJson(compact.stdout) as {
          version: string;
          retrieval: { items: Array<{ content?: string }> };
          included?: Record<string, unknown>;
          receipts?: unknown;
          diagnostics: { requestDiagnostics?: { retrieval?: { effective?: { tier?: string } } } };
        };
        expect(compactPayload.version).toBe("context-frame.v1");
        expect(compactPayload.retrieval.items.some((item) => item.content?.includes(queryMarker))).toBe(true);
        expect(Object.keys(compactPayload.included ?? {})).toEqual(["memories"]);
        expect(compactPayload.receipts).toBeUndefined();
        expect(compactPayload.diagnostics.requestDiagnostics?.retrieval?.effective?.tier).toBe("low");

        const verbose = await runHub([
          "context", "--json", "--verbose", "--query", queryMarker, "--budget", "low", "--limit", "50"
        ], env);
        expect(verbose.code).toBe(0);
        expect(Buffer.byteLength(verbose.stdout)).toBeGreaterThan(Buffer.byteLength(compact.stdout) * 10);
        expect(verbose.stdout).toContain(excludedReceiptMarker);
        const verbosePayload = parseJson(verbose.stdout) as { receipts: unknown[]; items: Array<{ content?: string }> };
        expect(verbosePayload.receipts.length).toBeGreaterThanOrEqual(40);
        expect(verbosePayload.items.some((item) => item.content?.includes(queryMarker))).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  });
});
