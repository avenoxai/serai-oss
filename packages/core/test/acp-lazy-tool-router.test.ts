import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The ACP invocation path is the ONLY reason `acp.ts` needs the tool router, and `acp.ts` is
 * imported by `store/in-memory.ts` (the store exposes `invokeAcpTool`). A static edge therefore
 * linked the router, the tool executors and `@modelcontextprotocol/sdk` into every graph that
 * touches the in-memory store — 41 packages/core modules and three MCP SDK subpaths — including
 * the slim hook entrypoint, which resolves a governed DECISION and can never invoke a tool.
 *
 * So the laziness is a contract, not a style choice: the type import erases at build time and the
 * one async call site loads the router with `await import()`. `apps/cli/test/hook-import-graph.test.ts`
 * asserts the consequence (no MCP SDK on the hook graph); this asserts the mechanism, because
 * "this edge must stay lazy" is not observable from behavior alone — a static import would keep
 * every ACP test green while quietly restoring the weight.
 *
 * The behavioral half — that the lazy call site still routes a real invocation through the hub —
 * is `test/acp.test.ts` (`store.invokeAcpTool(...)`).
 */
describe("acp.ts reaches the tool router only through a dynamic import", () => {
  const source = readFileSync(new URL("../src/acp.ts", import.meta.url), "utf8");

  it("has no value-level static import of the tool router", () => {
    const staticEdges = [...source.matchAll(/(?:^|\n)\s*import\s+([^"';]*?)\s+from\s*["'](\.\/tool-router(?:\.js)?)["']/g)];
    const valueEdges = staticEdges.filter(([, clause]) => !/^type\s/.test((clause ?? "").trim()));
    expect(
      valueEdges.map(([match]) => match.trim()),
      "acp.ts must import ./tool-router.js for TYPES only; the invocation call site uses await import()"
    ).toEqual([]);
  });

  it("keeps the lazy call site", () => {
    expect(source).toMatch(/await import\("\.\/tool-router\.js"\)/);
  });

  it("resolves the lazily imported binding", async () => {
    const router = await import("../src/tool-router.js");
    expect(typeof router.invokeToolThroughHub).toBe("function");
  }, 60_000);
});
