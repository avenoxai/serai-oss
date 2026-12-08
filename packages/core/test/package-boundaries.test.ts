import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { walkRuntimeImports, type RuntimeImportGraph } from "./helpers/dependency-graph.js";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const relativeModules = (graph: RuntimeImportGraph) => graph.modules.map((file) => relative(sourceRoot, file).replaceAll("\\", "/"));

function passiveAmbientViolations(text: string, fileName = "passive-fixture.ts"): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const ambient = new Set(["process", "fetch", "XMLHttpRequest", "WebSocket", "Worker", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "require", "eval", "Function", "performance", "crypto"]);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ambient.has(node.text)) violations.push(node.text);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
      const owner = node.expression.getText(source);
      if ((owner === "Math" || owner === "globalThis.Math") && name === "random") violations.push("Math.random");
      if ((owner === "Date" || owner === "globalThis.Date") && name === "now") violations.push("Date.now");
      if (owner === "globalThis" && name && ambient.has(name)) violations.push(name);
    }
    if (ts.isNewExpression(node) && node.expression.getText(source) === "Date" && !node.arguments?.length) violations.push("new Date()");
    if (ts.isCallExpression(node) && node.expression.getText(source) === "Date") violations.push("Date()");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

describe("executable package dependency boundaries", () => {
  it("keeps passive decisions in their declared transitive source layer", () => {
    const graph = walkRuntimeImports(join(sourceRoot, "decisions/index.ts"));
    expect(graph.external).toEqual([]);
    expect(graph.deferred).toEqual([]);
    for (const file of graph.modules) {
      const name = relative(sourceRoot, file).replaceAll("\\", "/");
      expect(name).toMatch(/^(decisions\/[^/]+\.ts|(?:safe-envelope|diagnostics-redaction|secret-patterns|iso-instant)\.ts|tuning\/(?:accessors|defaults)\.ts|tuning\/knobs\/[^/]+\.ts)$/);
      expect(passiveAmbientViolations(readFileSync(file, "utf8"), file), name).toEqual([]);
    }
  });

  it("rejects ambient entropy and computed effect access without mocking crypto", () => {
    for (const text of [
      "crypto.randomUUID()", "globalThis.crypto.getRandomValues(new Uint8Array(8))",
      'globalThis["crypto"].randomUUID()', 'Math["random"]()', 'Date["now"]()',
      'globalThis["fetch"]("https://fixture.invalid")'
    ]) expect(passiveAmbientViolations(text), text).not.toEqual([]);
    expect(passiveAmbientViolations('new Date(Date.parse("2026-10-09T00:00:00.000Z") + 1000)')).toEqual([]);
  });

  it("keeps the runs capability free of stores, providers and unrelated domains", () => {
    const graph = walkRuntimeImports(join(sourceRoot, "run-events.ts"));
    expect(graph.external).toEqual(["node:crypto"]);
    expect(graph.deferred).toEqual([]);
    for (const file of relativeModules(graph)) {
      expect(file).toMatch(/^(run-events|safe-envelope|diagnostics-redaction|secret-patterns|iso-instant)\.ts$|^tuning\/(?:accessors|defaults)\.ts$|^tuning\/knobs\/[^/]+\.ts$/);
    }
    const source = readFileSync(join(sourceRoot, "run-events.ts"), "utf8");
    expect(source).not.toContain("HubDataset");
    expect(source).not.toContain('from "./types.js"');
  });

  it("imports no backend through the lazy runtime's eager closure", () => {
    const graph = walkRuntimeImports(join(sourceRoot, "store/runtime-async.ts"));
    expect(graph.external).not.toContain("@supabase/supabase-js");
    const modules = relativeModules(graph);
    expect(modules.filter((name) => /^(?:supabase(?:\/|-store)|store\/(?:in-memory|event-sourced|jsonl|sqlite|mirror|runtime-supabase)\.ts)/.test(name))).toEqual([]);
    expect(graph.deferred.map((edge) => edge.specifier).sort()).toEqual([
      "./in-memory.js", "./jsonl.js", "./mirror.js", "./runtime-supabase.js", "./sqlite.js"
    ]);
  });

  it("keeps direct SQLite construction free of the Supabase provider", () => {
    // The 256-module closure is a real AST walk. Reuse it for both assertions instead
    // of parsing the same graph twice (0.85 s locally; the double walk exceeded 5 s on CI).
    const graph = walkRuntimeImports(join(sourceRoot, "store/sqlite.ts"));
    expect(graph.external).not.toContain("@supabase/supabase-js");
    expect(relativeModules(graph).filter((name) => /^supabase(?:\/|-store)/.test(name))).toEqual([]);
  });

  it("distinguishes erased types, reexports and deferred imports without executing fixtures", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-import-contract-"));
    try {
      writeFileSync(join(directory, "entry.ts"), 'import type { A } from "missing-types";\nimport { type B } from "also-types";\nexport type { C } from "types-only";\nexport { value } from "./leaf.js";\nexport const later = () => import("./later.js");\n');
      writeFileSync(join(directory, "leaf.ts"), 'import "node:fs"; export const value = 1;\n');
      writeFileSync(join(directory, "later.ts"), 'import "node:net"; throw new Error("must not execute");\n');
      const graph = walkRuntimeImports(join(directory, "entry.ts"));
      expect(graph.modules.map((file) => relative(directory, file))).toEqual(["entry.ts", "leaf.ts"]);
      expect(graph.external).toEqual(["node:fs"]);
      expect(graph.deferred.map((edge) => edge.specifier)).toEqual(["./later.js"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
