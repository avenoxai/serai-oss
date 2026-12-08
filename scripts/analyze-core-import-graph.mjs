#!/usr/bin/env node
// Offline source/emit graph. Never imports or executes the modules being inspected.
import ts from "typescript";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { isMainModule } from "./lib/script-entry.mjs";

const posix = (path) => path.replaceAll("\\", "/");

export function moduleReferences(text, fileName) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const references = [];
  const nonliteral = [];
  function add(node, specifier, kind, explicitTypeOnly = false) {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      references.push({ specifier: specifier.text, kind, explicitTypeOnly, line });
    } else {
      nonliteral.push({ kind, line });
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const allNamedTypes = !clause?.name && named && ts.isNamedImports(named)
        && named.elements.length > 0 && named.elements.every((item) => item.isTypeOnly);
      add(node, node.moduleSpecifier, "import", Boolean(clause?.isTypeOnly || allNamedTypes));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const named = node.exportClause;
      const allNamedTypes = named && ts.isNamedExports(named) && named.elements.length > 0
        && named.elements.every((item) => item.isTypeOnly);
      add(node, node.moduleSpecifier, "reexport", Boolean(node.isTypeOnly || allNamedTypes));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression, "require", node.isTypeOnly);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node, node.argument.literal, "import-type", true);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node, node.arguments[0], "dynamic-import");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      add(node, node.arguments[0], "require");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { references, nonliteral };
}

export function closure(graph, start) {
  const seen = new Set();
  const queue = [start];
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    if (seen.has(node)) continue;
    seen.add(node);
    queue.push(...(graph.get(node) ?? []));
  }
  return [...seen].sort();
}

export function stronglyConnectedComponents(graph) {
  let next = 0;
  const index = new Map(), low = new Map(), stack = [], active = new Set(), components = [];
  function visit(node) {
    index.set(node, next); low.set(node, next++); stack.push(node); active.add(node);
    for (const child of graph.get(node) ?? []) {
      if (!index.has(child)) { visit(child); low.set(node, Math.min(low.get(node), low.get(child))); }
      else if (active.has(child)) low.set(node, Math.min(low.get(node), index.get(child)));
    }
    if (low.get(node) !== index.get(node)) return;
    const members = [];
    let child;
    do { child = stack.pop(); active.delete(child); members.push(child); } while (child !== node);
    if (members.length > 1 || graph.get(node)?.has(node)) components.push(members.sort());
  }
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) visit(node);
  return components.sort((a, b) => a[0].localeCompare(b[0]));
}

export function graphFromEdges(files, edges) {
  const graph = new Map(files.map((file) => [file, new Set()]));
  for (const edge of edges) if (edge.target && graph.has(edge.target)) graph.get(edge.from).add(edge.target);
  return graph;
}

export function analyzeProject(configPath, { repoRoot = resolve(configPath, "../../.."), entries = [] } = {}) {
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(configPath, ".."));
  if (parsed.errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, {
    getCanonicalFileName: (file) => file, getCurrentDirectory: () => repoRoot, getNewLine: () => "\n"
  }));
  // Use the project's real type checker and emit: transpileModule alone cannot
  // reliably erase imports/reexports whose only use is a type in another module.
  const options = { ...parsed.options, noEmit: false, noEmitOnError: false,
    declaration: false, declarationMap: false, emitDeclarationOnly: false, sourceMap: false, incremental: false };
  const program = ts.createProgram(parsed.fileNames, options);
  const names = new Set(parsed.fileNames.filter((file) => !file.endsWith(".d.ts")).map(resolveFile));
  const label = (file) => posix(relative(repoRoot, file));
  const files = [...names].map(label).sort();
  const emitted = new Map();
  program.emit(undefined, (file, text, _bom, _error, sources) => {
    if (/\.(?:m|c)?js$/.test(file)) for (const source of sources ?? []) {
      if (names.has(resolveFile(source.fileName))) emitted.set(resolveFile(source.fileName), text);
    }
  });
  const sourceEdges = [], runtimeEdges = [], nonliteral = [], sourceBytes = {};
  function resolveReference(from, reference) {
    const result = ts.resolveModuleName(reference.specifier, from, options, ts.sys).resolvedModule;
    const resolved = result && resolveFile(result.resolvedFileName);
    return { from: label(from), ...reference, target: resolved && names.has(resolved) ? label(resolved) : null,
      resolution: resolved && names.has(resolved) ? "internal" : result ? "outside-scope" : reference.specifier.startsWith(".") ? "unresolved-relative" : "external" };
  }
  for (const file of [...names].sort()) {
    const text = readFileSync(file, "utf8");
    sourceBytes[label(file)] = Buffer.byteLength(text);
    const source = moduleReferences(text, file);
    if (!emitted.has(file)) throw new Error(`No JavaScript emitted for ${label(file)}`);
    const runtime = moduleReferences(emitted.get(file), file.replace(/\.tsx?$/, ".js"));
    const runtimeKeys = new Set(runtime.references.map((ref) => `${ref.kind}:${ref.specifier}`));
    sourceEdges.push(...source.references.map((ref) => ({ ...resolveReference(file, ref),
      retainedAtRuntime: !ref.explicitTypeOnly && runtimeKeys.has(`${ref.kind}:${ref.specifier}`) })));
    runtimeEdges.push(...runtime.references.map((ref) => resolveReference(file, ref)));
    nonliteral.push(...runtime.nonliteral.map((ref) => ({ from: label(file), ...ref })));
  }
  const staticEdges = runtimeEdges.filter((edge) => edge.kind === "import" || edge.kind === "reexport");
  const graphs = {
    source: graphFromEdges(files, sourceEdges),
    staticRuntime: graphFromEdges(files, staticEdges),
    possibleRuntime: graphFromEdges(files, runtimeEdges)
  };
  const lowConnectivity = lowConnectivityInventory(files, sourceEdges, runtimeEdges).map((item) => {
    const emittedSource = ts.createSourceFile(item.file, emitted.get(resolve(repoRoot, item.file)), ts.ScriptTarget.Latest, true);
    const emptyExport = (node) => ts.isExportDeclaration(node) && !node.moduleSpecifier
      && node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length === 0;
    const runtimeEmpty = emittedSource.statements.every(emptyExport);
    const facade = !runtimeEmpty && emittedSource.statements.some(ts.isExportDeclaration)
      && emittedSource.statements.every((node) =>
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node));
    return { ...item, emittedRole: runtimeEmpty ? "type-only-or-empty" : facade ? "reexport-facade" : "implementation" };
  });
  const summaries = {};
  for (const [name, graph] of Object.entries(graphs)) {
    summaries[name] = {
      internalEdges: [...graph.values()].reduce((sum, targets) => sum + targets.size, 0),
      cyclicComponents: stronglyConnectedComponents(graph),
      entries: Object.fromEntries(entries.map((entry) => {
        if (!graph.has(entry)) throw new Error(`Entry not in project: ${entry}`);
        const modules = closure(graph, entry);
        return [entry, { moduleCountIncludingEntry: modules.length,
          sourceBytes: modules.reduce((sum, module) => sum + sourceBytes[module], 0), modules }];
      }))
    };
  }
  return { typescriptVersion: ts.version, files: files.length, lowConnectivity,
    semantics: "Project compiler JavaScript emit; staticRuntime excludes require/dynamic import; possibleRuntime includes literal require/dynamic import. Internal project files only. Closure bytes are source size, not bundle/startup measurements.",
    summaries, sourceEdges, runtimeEdges, nonliteral,
    diagnostics: ts.getPreEmitDiagnostics(program).map((item) => ({ code: item.code,
      file: item.file ? label(item.file.fileName) : null,
      message: ts.flattenDiagnosticMessageText(item.messageText, "\n") })) };
}
function resolveFile(file) { return resolve(file); }

export function lowConnectivityInventory(files, sourceEdges, runtimeEdges) {
  const staticEdges = runtimeEdges.filter((edge) => edge.kind === "import" || edge.kind === "reexport");
  const graph = graphFromEdges(files, staticEdges);
  return files.flatMap((file) => {
    const incoming = [...new Set(staticEdges.filter((edge) => edge.target === file).map((edge) => edge.from))].sort();
    const outgoing = [...graph.get(file)].sort();
    if (incoming.length > 1 || outgoing.length > 1) return [];
    return [{ file, incoming, outgoing,
      sourceIncoming: [...new Set(sourceEdges.filter((edge) => edge.target === file).map((edge) => edge.from))].sort(),
      lazyIncoming: runtimeEdges.filter((edge) => edge.target === file && edge.kind !== "import" && edge.kind !== "reexport")
        .map(({ from, kind }) => ({ from, kind })) }];
  });
}

export function namedCallSites(text, fileName, names) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const sites = [];
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const expression = node.expression;
      const name = ts.isIdentifier(expression) ? expression.text
        : ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined;
      if (names.includes(name)) sites.push({ name, kind: ts.isNewExpression(node) ? "new" : "call",
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites;
}

export const CLI_USAGE = "Usage: node scripts/analyze-core-import-graph.mjs [--summary] [--out <file>]";

// Flags are parsed before the multi-second compile, so a typo fails at once.
export function parseCliArgs(argv) {
  const options = { summary: false, out: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--summary") options.summary = true;
    else if (arg === "--out" || arg.startsWith("--out=")) {
      const value = arg === "--out" ? argv[++index] : arg.slice("--out=".length);
      if (!value || value.startsWith("-")) throw new Error(`--out needs a file path. ${CLI_USAGE}`);
      options.out = value;
    } else throw new Error(`Unknown argument: ${arg}. ${CLI_USAGE}`);
  }
  return options;
}

// Bounded view of a report: counts, SCC sizes and closure sizes per entry. Edge lists,
// SCC membership, closure module lists and per-candidate consumers stay in the full report.
export function summarizeReport(report) {
  const { sourceEdges, runtimeEdges, nonliteral, diagnostics, summaries, lowConnectivity, namedCalls, ...rest } = report;
  const tally = (items, key) => {
    const counts = {};
    for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };
  const summary = { ...rest, detail: "Summary. Run without --summary for edges, SCC membership, closure module lists and per-candidate consumers.",
    sourceEdges: sourceEdges.length, runtimeEdges: runtimeEdges.length,
    diagnosticCount: diagnostics.length, nonliteralCount: nonliteral.length,
    unresolvedRelativeRuntimeEdges: runtimeEdges.filter((edge) => edge.resolution === "unresolved-relative").length,
    graphs: Object.fromEntries(Object.entries(summaries).map(([name, graph]) => [name, {
      internalEdges: graph.internalEdges,
      cyclicComponentSizes: graph.cyclicComponents.map((members) => members.length).sort((a, b) => b - a),
      entries: Object.fromEntries(Object.entries(graph.entries).map(([entry, { moduleCountIncludingEntry, sourceBytes }]) =>
        [entry, { moduleCountIncludingEntry, sourceBytes }]))
    }])),
    lowConnectivity: { candidates: lowConnectivity.length, emittedRoleCounts: tally(lowConnectivity, (item) => item.emittedRole),
      zeroStaticIncoming: lowConnectivity.filter((item) => item.incoming.length === 0).map(({ file, emittedRole }) => ({ file, emittedRole })) } };
  if (namedCalls) summary.namedCallCounts = Object.fromEntries([...new Set(namedCalls.map((site) => site.name))].sort()
    .map((name) => [name, tally(namedCalls.filter((site) => site.name === name), (site) => site.category)]));
  return summary;
}

export function writeReport(report, { out = null, write = (text) => process.stdout.write(text) } = {}) {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (!out) return write(text);
  const file = resolve(out);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

if (isMainModule(import.meta.url)) {
  let cli;
  try { cli = parseCliArgs(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const configPath = resolve(repoRoot, "packages/core/tsconfig.json");
  const entries = ["access.ts", "seat-templates.ts", "members.ts", "encryption.ts", "types/context.ts", "harness.ts", "fixtures.ts"]
    .map((file) => `packages/core/src/${file}`);
  const report = analyzeProject(configPath, { repoRoot, entries });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  const sourceChanges = execFileSync("git", ["status", "--porcelain", "--", "packages/core/src", "packages/core/tsconfig.json", "tsconfig.base.json"], { cwd: repoRoot, encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z", "apps", "packages"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0").filter((file) => /\.[cm]?tsx?$/.test(file) && !file.endsWith(".d.ts"));
  const namedCalls = tracked.flatMap((file) => namedCallSites(readFileSync(resolve(repoRoot, file), "utf8"), file,
    ["createDemoDataset", "InMemoryHubStore", "SupabaseHubStore"]).map((site) => ({ file,
      category: /(?:^|\/)(?:test|tests|__tests__|fixtures)(?:\/|\.)|\.(?:test|spec)\./.test(file)
        ? "test-or-fixture" : "other", ...site })));
  const packageJson = JSON.parse(readFileSync(resolve(repoRoot, "packages/core/package.json"), "utf8"));
  const exportPaths = JSON.stringify(packageJson.exports).match(/\.\/dist\/[^" ]+\.js/g) ?? [];
  const publicEntrypoints = new Set(exportPaths.map((path) => path.replace("./dist/", "packages/core/src/").replace(/\.js$/, ".ts")));
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const options = ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(configPath, "..")).options;
  const candidates = new Set(report.lowConnectivity.map((item) => item.file));
  const consumers = new Map([...candidates].map((file) => [file, []]));
  for (const file of tracked.filter((file) => !file.startsWith("packages/core/src/"))) {
    for (const reference of moduleReferences(readFileSync(resolve(repoRoot, file), "utf8"), file).references) {
      const resolved = ts.resolveModuleName(reference.specifier, resolve(repoRoot, file), options, ts.sys).resolvedModule;
      const target = resolved && posix(relative(repoRoot, resolved.resolvedFileName));
      if (candidates.has(target)) consumers.get(target).push({ from: file, kind: reference.kind,
        explicitTypeOnly: reference.explicitTypeOnly, line: reference.line });
    }
  }
  const lowConnectivity = report.lowConnectivity.map((item) => ({ ...item,
    publicPackageEntrypoint: publicEntrypoints.has(item.file), externalSourceConsumers: consumers.get(item.file) }));
  const full = { revision, sourceChanges, ...report, lowConnectivity,
    lowConnectivityDefinition: "Core modules with at most one distinct internal static-runtime incoming neighbor and one outgoing neighbor. Not historical Graphify communities. Source/lazy neighbors and direct tracked apps/packages consumers are evidence, not liveness proof. External consumers use core resolver options, so app-specific aliases may be missed.",
    namedCallSemantics: "Unaliased identifier/property call and new sites in tracked apps/packages TypeScript. Other includes production, bench and utilities; not proof of execution, symbol identity or exhaustive alias-aware usage.",
    namedCalls };
  writeReport(cli.summary ? summarizeReport(full) : full, { out: cli.out });
}
