import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countTokens } from "@serai/core";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("context-frame command", () => {
    it("returns a lean context-frame.v1 payload with accurate wire diagnostics", async () => {
      const result = await runHub(["context-frame", "--json", "--task", "wire up a new connector"], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        version: string;
        contract: { status: string; body?: unknown };
        diagnostics: { wireBytes: number; wireTokens: number; bodyTokens: number };
        included?: unknown;
        memories?: unknown;
        facts?: unknown;
        skills?: unknown;
        timings?: { totalMs: number; hydrationMs: number; degradedFacets: string[] };
      };
      expect(parsed.version).toBe("context-frame.v1");
      expect(parsed.contract.status).toBe("included");
      expect(parsed.included).toBeUndefined();
      expect(parsed.memories).toBeUndefined();
      expect(parsed.facts).toBeUndefined();
      expect(parsed.skills).toBeUndefined();
      expect(parsed.timings).toEqual({
        totalMs: expect.any(Number),
        hydrationMs: expect.any(Number),
        degradedFacets: []
      });
      expect(parsed.timings!.totalMs).toBeGreaterThanOrEqual(parsed.timings!.hydrationMs);

      const compact = result.stdout.trim();
      const actualBytes = Buffer.byteLength(compact);
      const actualTokens = countTokens(compact, "mixed");
      expect(Math.abs(parsed.diagnostics.wireBytes - actualBytes) / actualBytes).toBeLessThanOrEqual(0.02);
      expect(Math.abs(parsed.diagnostics.wireTokens - actualTokens) / actualTokens).toBeLessThanOrEqual(0.02);
      expect(parsed.diagnostics.bodyTokens).toBeLessThanOrEqual(19_000);
    });

    it("honors include sections and knownContractHash warm calls", async () => {
      const cold = await runHub(["context-frame", "--json", "--include", "tools,memories"], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(cold.code).toBe(0);
      const coldParsed = parseJson(cold.stdout) as {
        contractHash: string;
        included?: { tools?: unknown[]; memories?: unknown[] };
      };
      expect(coldParsed.included?.tools?.length).toBeGreaterThan(0);
      expect(coldParsed.included?.memories?.length).toBeGreaterThan(0);

      const warm = await runHub(["context-frame", "--json", "--knownContractHash", coldParsed.contractHash], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(warm.code).toBe(0);
      const warmParsed = parseJson(warm.stdout) as {
        contract: { status: string; body?: unknown };
        diagnostics: { bodyTokens: number };
      };
      expect(warmParsed.contract.status).toBe("known");
      expect(warmParsed.contract.body).toBeUndefined();
      expect(warmParsed.diagnostics.bodyTokens).toBeLessThanOrEqual(6_000);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("accepts wire/content retrieval budget modes", async () => {
      const result = await runHub([
        "context-frame",
        "--json",
        "--taskHint",
        "memory receipt skill context",
        "--budget",
        "custom",
        "--maxItems",
        "4",
        "--maxTokens",
        "500",
        "--budgetMode",
        "content"
      ], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { state: { retrievalSummary: { budget: { budgetMode: string; maxItems: number } } } };
      expect(parsed.state.retrievalSummary.budget).toMatchObject({ budgetMode: "content", maxItems: 4 });
    });

    it("auto-reuses a cached contract hash only on a warm repeat WITHIN the same session", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-context-cache-"));
      const cachePath = join(tempDir, "context-cache.json");
      const env = { SERAI_CONTEXT_CACHE_PATH: cachePath };
      try {
        const cold = await runHub(["context-frame", "--json", "--session", "sess_a", "--task", "wire up a new connector"], env);
        expect(cold.code).toBe(0);
        const coldParsed = parseJson(cold.stdout) as { contractHash: string; contract: { status: string } };
        expect(coldParsed.contract.status).toBe("included");

        // Same session, warm repeat → contract suppressed.
        const warm = await runHub(["context-frame", "--json", "--session", "sess_a", "--task", "wire up a new connector"], env);
        expect(warm.code).toBe(0);
        const warmParsed = parseJson(warm.stdout) as { contract: { status: string; body?: unknown } };
        expect(warmParsed.contract.status).toBe("known");
        expect(warmParsed.contract.body).toBeUndefined();

        const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { entries: Record<string, { contractHash: string }> };
        expect(Object.values(cache.entries).some((entry) => entry.contractHash === coldParsed.contractHash)).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delivers the full contract to a fresh session against a warmed cache (no cross-session suppression)", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-context-cache-fresh-"));
      const cachePath = join(tempDir, "context-cache.json");
      const env = { SERAI_CONTEXT_CACHE_PATH: cachePath };
      try {
        // Warm the cache under session A.
        const warmA = await runHub(["context-frame", "--json", "--session", "sess_a", "--task", "wire up a new connector"], env);
        expect(warmA.code).toBe(0);
        await runHub(["context-frame", "--json", "--session", "sess_a", "--task", "wire up a new connector"], env);

        // A genuinely new session must still receive the agent-first contract at least once.
        const fresh = await runHub(["context-frame", "--json", "--session", "sess_b", "--task", "wire up a new connector"], env);
        expect(fresh.code).toBe(0);
        const freshParsed = parseJson(fresh.stdout) as { contract: { status: string } };
        expect(freshParsed.contract.status).toBe("included");

        // A bare, sessionless call is never auto-suppressed either.
        const sessionless = await runHub(["context-frame", "--json", "--task", "wire up a new connector"], env);
        expect(sessionless.code).toBe(0);
        const sessionlessParsed = parseJson(sessionless.stdout) as { contract: { status: string } };
        expect(sessionlessParsed.contract.status).toBe("included");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
