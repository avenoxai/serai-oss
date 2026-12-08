import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { analyzeProject, closure, graphFromEdges, moduleReferences, parseCliArgs, stronglyConnectedComponents,
  summarizeReport, writeReport } from "./analyze-core-import-graph.mjs";

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "serai-import-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({
    "package.json": '{"type":"module"}',
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext",
      moduleResolution: "NodeNext", strict: true, types: [], skipLibCheck: true }, include: ["src/**/*.ts"] }), ...files
  })) { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); }
  return { root, config: join(root, "tsconfig.json") };
}

test("AST separates explicit type imports, mixed imports, reexports and nonliteral boundaries", () => {
  const result = moduleReferences(`
    import type { A } from './a.js';
    import { type B } from './b.js';
    import { type C, value } from './c.js';
    export type { A } from './a.js';
    export { type B } from './b.js';
    export * from './barrel.js';
    type D = import('./d.js').D;
    import('./lazy.js'); import(variable); require(variable);
    // import './not-real.js';
    const text = "export * from './not-real-either.js'";
  `, "fixture.ts");
  assert.deepEqual(result.references.map(({ specifier, kind, explicitTypeOnly }) => [specifier, kind, explicitTypeOnly]), [
    ['./a.js', 'import', true], ['./b.js', 'import', true], ['./c.js', 'import', false],
    ['./a.js', 'reexport', true], ['./b.js', 'reexport', true], ['./barrel.js', 'reexport', false],
    ['./d.js', 'import-type', true], ['./lazy.js', 'dynamic-import', false]
  ]);
  assert.deepEqual(result.nonliteral.map(({ kind }) => kind), ['dynamic-import', 'require']);
});

test("compiler erases inferred type-only import and reexport; .js resolution preserves runtime barrel cycles", (t) => {
  const { root, config } = fixture(t, {
    "src/start.ts": `import { Shape } from './types.js'; import { value } from './barrel.js';
      export const shape: Shape = { value }; export type { Shape } from './types.js';`,
    "src/types.ts": `export interface Shape { value: number }`,
    "src/barrel.ts": `export { Shape } from './types.js'; export { value } from './leaf.js';`,
    "src/leaf.ts": `import { shape } from './start.js'; export const value = 1; export function later() { return shape; }`
  });
  const report = analyzeProject(config, { repoRoot: root, entries: ['src/start.ts', 'src/types.ts'] });
  assert.deepEqual(report.diagnostics, []);
  const typeEdges = report.sourceEdges.filter((edge) => edge.target === 'src/types.ts');
  assert.equal(typeEdges.length, 3);
  assert.ok(typeEdges.every((edge) => edge.retainedAtRuntime === false));
  assert.equal(report.summaries.source.entries['src/start.ts'].moduleCountIncludingEntry, 4);
  assert.equal(report.summaries.staticRuntime.entries['src/start.ts'].moduleCountIncludingEntry, 3);
  assert.deepEqual(report.summaries.staticRuntime.cyclicComponents, [['src/barrel.ts', 'src/leaf.ts', 'src/start.ts']]);
  assert.equal(report.summaries.staticRuntime.entries['src/types.ts'].moduleCountIncludingEntry, 1);
  assert.ok(report.runtimeEdges.some((edge) => edge.kind === 'reexport' && edge.target === 'src/leaf.ts'));
});

test("dynamic imports are possible runtime edges, not unconditional static edges; unresolved paths are visible", (t) => {
  const { root, config } = fixture(t, {
    "src/start.ts": `export async function load(name: string) { await import(name); return import('./lazy.js'); }
      import './missing.js';`,
    "src/lazy.ts": `export { load } from './start.js';`
  });
  const report = analyzeProject(config, { repoRoot: root, entries: ['src/start.ts'] });
  assert.equal(report.summaries.staticRuntime.entries['src/start.ts'].moduleCountIncludingEntry, 1);
  assert.equal(report.summaries.possibleRuntime.entries['src/start.ts'].moduleCountIncludingEntry, 2);
  assert.deepEqual(report.summaries.possibleRuntime.cyclicComponents, [['src/lazy.ts', 'src/start.ts']]);
  assert.ok(report.runtimeEdges.some((edge) => edge.resolution === 'unresolved-relative' && edge.specifier === './missing.js'));
  assert.equal(report.nonliteral.length, 1);
});

test("removing a shortcut does not erase an alternate path or its SCC", () => {
  const files = ['a', 'b', 'c', 'd', 'alone'];
  const edges = [{ from: 'a', target: 'b' }, { from: 'a', target: 'c' },
    { from: 'c', target: 'd' }, { from: 'd', target: 'b' }, { from: 'b', target: 'a' }];
  const before = graphFromEdges(files, edges);
  const after = graphFromEdges(files, edges.slice(1));
  assert.deepEqual(closure(before, 'a'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(closure(after, 'a'), closure(before, 'a'));
  assert.deepEqual(stronglyConnectedComponents(after), [['a', 'b', 'c', 'd']]);
  assert.deepEqual(closure(after, 'alone'), ['alone']);
});

test("call inventory counts AST calls and constructors, not declarations or comments", async () => {
  const { namedCallSites } = await import('./analyze-core-import-graph.mjs');
  const sites = namedCallSites(`function createDemoDataset() {};
    // createDemoDataset();
    const a = createDemoDataset(); const b = core.createDemoDataset();
    const c = new InMemoryHubStore(a); const text = 'createDemoDataset()';`, 'input.ts', ['createDemoDataset', 'InMemoryHubStore']);
  assert.deepEqual(sites.map(({ name, kind }) => [name, kind]), [
    ['createDemoDataset', 'call'], ['createDemoDataset', 'call'], ['InMemoryHubStore', 'new']
  ]);
});

test("core encryption has no alternate emitted-runtime path to context barrel or harness", () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const report = analyzeProject(join(root, 'packages/core/tsconfig.json'), {
    repoRoot: root, entries: ['packages/core/src/encryption.ts']
  });
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.nonliteral, []);
  assert.ok(report.runtimeEdges.every((edge) => edge.resolution !== 'unresolved-relative'));
  for (const mode of ['staticRuntime', 'possibleRuntime']) {
    const modules = report.summaries[mode].entries['packages/core/src/encryption.ts'].modules;
    assert.ok(modules.includes('packages/core/src/context/scope.ts'));
    assert.ok(!modules.includes('packages/core/src/context.ts'), `${mode}: context barrel still reachable`);
    assert.ok(!modules.includes('packages/core/src/harness.ts'), `${mode}: harness still reachable`);
  }
});

test("low-connectivity inventory keeps isolated type/entry modules and exposes lazy and source-only consumers", async () => {
  const { lowConnectivityInventory } = await import('./analyze-core-import-graph.mjs');
  const runtime = [{ from: 'a', target: 'b', kind: 'dynamic-import' }];
  const inventory = lowConnectivityInventory(['a', 'b', 'types', 'isolated'],
    [...runtime, { from: 'a', target: 'types', kind: 'import', explicitTypeOnly: true }], runtime);
  assert.equal(inventory.length, 4);
  assert.deepEqual(inventory.find(({ file }) => file === 'b').lazyIncoming, [{ from: 'a', kind: 'dynamic-import' }]);
  assert.deepEqual(inventory.find(({ file }) => file === 'types').sourceIncoming, ['a']);
  assert.deepEqual(inventory.find(({ file }) => file === 'isolated').incoming, []);
});

test("CLI flags select summary and output file, and reject anything else before analysis", () => {
  assert.deepEqual(parseCliArgs([]), { summary: false, out: null });
  assert.deepEqual(parseCliArgs(["--summary", "--out", "reports/graph.json"]), { summary: true, out: "reports/graph.json" });
  // pnpm forwards a literal `--` separator when a caller writes `pnpm analyze:core-imports -- --summary`.
  assert.deepEqual(parseCliArgs(["--", "--out=graph.json"]), { summary: false, out: "graph.json" });
  assert.throws(() => parseCliArgs(["--out"]), /--out needs a file path/);
  assert.throws(() => parseCliArgs(["--out", "--summary"]), /--out needs a file path/);
  assert.throws(() => parseCliArgs(["--json"]), /Unknown argument: --json/);
  const script = fileURLToPath(new URL('./analyze-core-import-graph.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, "--sumary"], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Unknown argument: --sumary/);
  assert.equal(result.stdout, "");
});

test("summary keeps counts, SCC sizes and closure sizes but drops edge and module lists", (t) => {
  const { root, config } = fixture(t, {
    "src/start.ts": `import { Shape } from './types.js'; import { value } from './barrel.js';
      export const shape: Shape = { value }; export async function lazy() { return import('./lazy.js'); }`,
    "src/types.ts": `export interface Shape { value: number }`,
    "src/barrel.ts": `export { value } from './leaf.js';`,
    "src/leaf.ts": `import { shape } from './start.js'; export const value = 1; export function later() { return shape; }`,
    "src/lazy.ts": `export const lazyValue = 2;`
  });
  const report = analyzeProject(config, { repoRoot: root, entries: ['src/start.ts'] });
  const summary = summarizeReport({ ...report, revision: "abc", sourceChanges: "",
    namedCalls: [{ name: "b", category: "other" }, { name: "a", category: "test-or-fixture" }, { name: "a", category: "other" },
      { name: "a", category: "test-or-fixture" }] });
  assert.equal(summary.revision, "abc");
  assert.equal(summary.sourceEdges, report.sourceEdges.length);
  assert.equal(summary.runtimeEdges, report.runtimeEdges.length);
  assert.equal(summary.diagnosticCount, 0);
  assert.equal(summary.nonliteralCount, 0);
  assert.equal(summary.unresolvedRelativeRuntimeEdges, 0);
  assert.deepEqual(summary.graphs.staticRuntime, { internalEdges: 3, cyclicComponentSizes: [3],
    entries: { 'src/start.ts': { moduleCountIncludingEntry: 3,
      sourceBytes: report.summaries.staticRuntime.entries['src/start.ts'].sourceBytes } } });
  assert.equal(summary.graphs.possibleRuntime.entries['src/start.ts'].moduleCountIncludingEntry, 4);
  assert.equal(summary.graphs.source.entries['src/start.ts'].moduleCountIncludingEntry, 5);
  assert.deepEqual(summary.lowConnectivity.zeroStaticIncoming, [
    { file: 'src/lazy.ts', emittedRole: 'implementation' }, { file: 'src/types.ts', emittedRole: 'type-only-or-empty' }]);
  assert.equal(summary.lowConnectivity.candidates, report.lowConnectivity.length);
  assert.deepEqual(summary.namedCallCounts, { a: { other: 1, 'test-or-fixture': 2 }, b: { other: 1 } });
  const text = JSON.stringify(summary);
  for (const dropped of ['"modules"', '"cyclicComponents"', '"incoming"', '"sourceIncoming"', '"specifier"']) {
    assert.ok(!text.includes(dropped), `summary still carries ${dropped}`);
  }
});

test("report output goes to stdout by default or to a new file under a missing directory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "serai-import-graph-out-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const written = [];
  writeReport({ files: 1 }, { write: (text) => written.push(text) });
  assert.deepEqual(written, ['{\n  "files": 1\n}\n']);
  const out = join(root, "reports", "core-import-graph", "summary.json");
  writeReport({ files: 2 }, { out, write: () => assert.fail("stdout used despite --out") });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { files: 2 });
});
