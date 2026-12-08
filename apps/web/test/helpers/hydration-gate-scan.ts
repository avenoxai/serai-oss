import { dirname, join, normalize } from "node:path";
import ts from "typescript";

// Static proof for the web pre-hydration invariant (security finding WEB-1, 2026-08-07 audit).
//
// The web runtime store runs with the Supabase service-role key, which bypasses RLS. Hydrating it
// is a privileged tenant read, so a workspace-free session gate (the private-beta wall inside
// requireWebScope / resolveWebScope / authorizeWebSession, or the owner-PAT check) must run BEFORE
// any hydration. authorizeWebViewer cannot be that gate: it needs a hydrated dataset.
//
// The older check in access-gate-public-api.test.ts compares literal strings inside one route file,
// so it could not see a route that hydrates through a DAO. This scanner follows calls across files:
//   * a function whose body calls a hydrating function with no gate call earlier in the same body
//     is itself hydrating (so a DAO's local `loadStore` wrapper, and any exported DAO entry point
//     that calls it before its gate, both propagate to their callers);
//   * a function whose body calls a gate, and does not hydrate before it, is itself a gate (so a
//     DAO's local `resolveScope` wrapper around resolveWebScope counts as the gate it is).
// A route handler that ends up hydrating is an offender. Ordering is lexical within one function
// body (nested callbacks included), which is how every DAO in this tree is written. The same pass
// also lists every handler that never reaches a gate at all, for the public-route allowlist.
//
// A call that names a re-export is followed to the function behind it: `export { load } from "./impl"`
// and `export { impl as load }` in any scanned module make `module#load` an alias, so a DAO split
// behind a re-export surface keeps its gates and its loads visible to every caller of that surface.
// `export * from` is not followed; the route walk rejects it and no DAO surface in this tree uses it.
//
// Handlers are seen however they are exported: `export async function GET`, `export const GET =
// wrap(...)`, `export const GET = handler`, `export { handler as GET }` and `export { GET } from "m"`.
// access-gate-public-api.test.ts cross-checks that set against a plain-regex enumeration.
//
// Deliberate limits (review F9). The scan is lexical, so it counts a gate CALL, not a gate that
// held: a gate whose throw is swallowed (`try { await authorizeWebSession(db) } catch {}`), a gate
// in a branch that never runs, or a gate inside a closure that is defined but not called before the
// load all count. A non-throwing gate wrapper (`workspaceSessionError`) counts even when its result
// is ignored. Loads it cannot name are invisible when a gate follows them: `getRuntimeStore().refresh`,
// a dynamic `import()` of runtime-store, an object/class method, or a loader passed as a value.
// Treat an empty offender list as "no ordering bug the scanner can see", and keep the non-vacuity
// assertions.

export type ScanSourceFile = {
  /** Path relative to the web package root, with forward slashes (e.g. `lib/dao/triggers.ts`). */
  path: string;
  source: string;
};

export type HydrationScanSeeds = {
  /** `module#export` keys of the primitive hydrating loaders. Module is the extension-less path. */
  loaders: readonly string[];
  /** `module#export` keys of the primitive pre-hydration gates. */
  gates: readonly string[];
};

export type HydrationOffender = {
  route: string;
  handler: string;
  line: number;
  /** Call chain from the handler down to the primitive loader, as `module#name` keys. */
  chain: string[];
};

export type HydrationScanResult = {
  offenders: HydrationOffender[];
  /** Route handlers that hydrate the runtime store behind a gate (non-vacuity evidence). */
  gatedHydratingHandlers: string[];
  /** Route handlers (`path#METHOD`) that never reach a gate at all, hydrating or not. */
  handlersWithoutGate: string[];
  /** Every route handler the scan saw (`path#METHOD`), however it was exported. */
  handlers: string[];
  hydratingKeys: Set<string>;
  gateKeys: Set<string>;
};

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type FunctionUnit = {
  key: string | undefined;
  name: string | undefined;
  exported: boolean;
  body: ts.Node;
  line: number;
};

type ParsedModule = {
  path: string;
  moduleKey: string;
  sourceFile: ts.SourceFile;
  localFunctions: Map<string, string>;
  imports: Map<string, string>;
  namespaces: Map<string, string>;
  units: FunctionUnit[];
  /** Exports that name another function: `export { a as GET }`, `export const GET = a`, `export { GET } from "m"`. */
  exportAliases: Array<{ name: string; target: string; line: number }>;
};

function stripExtension(path: string): string {
  return path.replace(/\.(?:d\.)?tsx?$/, "").replace(/\/index$/, "");
}

function resolveSpecifier(fromPath: string, specifier: string): string {
  let base: string | undefined;
  if (specifier.startsWith("@/")) base = specifier.slice(2);
  else if (specifier.startsWith("./") || specifier.startsWith("../")) base = join(dirname(fromPath), specifier);
  if (base === undefined) return `pkg:${specifier}`;
  return stripExtension(normalize(base).split("\\").join("/"));
}

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    ? (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    : false;
}

function parseModule(file: ScanSourceFile): ParsedModule {
  const scriptKind = file.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file.path, file.source, ts.ScriptTarget.Latest, true, scriptKind);
  const moduleKey = stripExtension(file.path);
  const localFunctions = new Map<string, string>();
  const imports = new Map<string, string>();
  const namespaces = new Map<string, string>();
  const units: FunctionUnit[] = [];
  const pendingAliases: Array<{ name: string; local?: string; target?: string; line: number }> = [];
  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const target = resolveSpecifier(file.path, statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) imports.set(clause.name.text, `${target}#default`);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, target);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        imports.set(element.name.text, `${target}#${(element.propertyName ?? element.name).text}`);
      }
    }
  }

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause)) continue;
    const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      ? resolveSpecifier(file.path, statement.moduleSpecifier.text)
      : undefined;
    for (const element of clause.elements) {
      const source = (element.propertyName ?? element.name).text;
      pendingAliases.push(from
        ? { name: element.name.text, target: `${from}#${source}`, line: lineOf(element) }
        : { name: element.name.text, local: source, line: lineOf(element) });
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.body) {
      const name = node.name?.text;
      if (name) localFunctions.set(name, `${moduleKey}#${name}`);
      units.push({ key: name ? `${moduleKey}#${name}` : undefined, name, exported: isExported(node), body: node.body, line: lineOf(node) });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      const statement = node.parent?.parent;
      const exported = statement !== undefined && ts.isVariableStatement(statement) && isExported(statement);
      // Named function values, plus exported call-initialised handlers (`export const GET = wrap(async () => …)`).
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || (exported && ts.isCallExpression(init))) {
        const name = node.name.text;
        localFunctions.set(name, `${moduleKey}#${name}`);
        units.push({ key: `${moduleKey}#${name}`, name, exported, body: init, line: lineOf(node) });
      } else if (exported && ts.isIdentifier(init)) {
        // `export const GET = handler`: the export is the named function, not a new body.
        pendingAliases.push({ name: node.name.text, local: init.text, line: lineOf(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  // Resolve local aliases once every local function is known. An alias to something the scan cannot
  // follow still becomes a handler keyed on the name, so it surfaces as ungated instead of vanishing.
  const exportAliases = pendingAliases.map((alias) => ({
    name: alias.name,
    target: alias.target ??
      localFunctions.get(alias.local!) ??
      imports.get(alias.local!) ??
      `${moduleKey}#${alias.local!}`,
    line: alias.line
  }));
  return { path: file.path, moduleKey, sourceFile, localFunctions, imports, namespaces, units, exportAliases };
}

/** Follows a `module#export` key through re-exports to the function that defines it. */
type ExportResolver = (key: string) => string;

// Only a name that crosses a module boundary can be a re-export. A local function keeps its own
// key even when the module also exports something else under the same name.
function calleeKeys(module: ParsedModule, expression: ts.Expression, resolveExport: ExportResolver): string[] {
  if (ts.isIdentifier(expression)) {
    const local = module.localFunctions.get(expression.text);
    if (local) return [local];
    const imported = module.imports.get(expression.text);
    return imported ? [resolveExport(imported)] : [];
  }
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    const namespace = module.namespaces.get(expression.expression.text);
    return namespace ? [resolveExport(`${namespace}#${expression.name.text}`)] : [];
  }
  if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression) || ts.isNonNullExpression(expression)) {
    return calleeKeys(module, expression.expression, resolveExport);
  }
  if (ts.isBinaryExpression(expression)) {
    return [...calleeKeys(module, expression.left, resolveExport), ...calleeKeys(module, expression.right, resolveExport)];
  }
  if (ts.isConditionalExpression(expression)) {
    return [...calleeKeys(module, expression.whenTrue, resolveExport), ...calleeKeys(module, expression.whenFalse, resolveExport)];
  }
  return [];
}

// `module#name` -> the key it re-exports, for every scanned module. Seeds are never aliased away:
// a seed names the primitive itself. A cycle of re-exports resolves to the key where it closes,
// which no function defines, so the call stays unknown instead of looping.
function exportResolver(modules: readonly ParsedModule[], seeds: ReadonlySet<string>): ExportResolver {
  const reexports = new Map<string, string>();
  for (const module of modules) {
    for (const alias of module.exportAliases) {
      const key = `${module.moduleKey}#${alias.name}`;
      if (alias.target !== key && !seeds.has(key)) reexports.set(key, alias.target);
    }
  }
  return (key) => {
    const seen = new Set<string>();
    let cursor = key;
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const next = reexports.get(cursor);
      if (next === undefined) break;
      cursor = next;
    }
    return cursor;
  };
}

type CallSite = { key: string; position: number };

function callSites(module: ParsedModule, body: ts.Node, resolveExport: ExportResolver): CallSite[] {
  const sites: CallSite[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      for (const key of calleeKeys(module, node.expression, resolveExport)) {
        sites.push({ key, position: node.getStart(module.sourceFile) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return sites;
}

export function scanHydrationGates(files: readonly ScanSourceFile[], seeds: HydrationScanSeeds): HydrationScanResult {
  const modules = files.map((file) => parseModule(file));
  const seedLoaders = new Set(seeds.loaders);
  const seedGates = new Set(seeds.gates);
  // `touches`: reaches a loader at all (gated or not). `hydrating`: reaches one with no gate first.
  let touches = new Set<string>(seeds.loaders);
  let hydrating = new Set<string>(seeds.loaders);
  const gates = new Set<string>(seeds.gates);
  let reason = new Map<string, string>();
  const resolveExport = exportResolver(modules, new Set([...seeds.loaders, ...seeds.gates]));
  const unitSites = new Map<FunctionUnit, CallSite[]>();
  for (const module of modules) {
    for (const unit of module.units) unitSites.set(unit, callSites(module, unit.body, resolveExport));
  }

  // One pass is monotone in `hydrating` and `touches`. A derived gate is withdrawn if its unit later
  // turns out to hydrate before its own gate (a function that loads first and checks second is no gate).
  //
  // `hydrating` never shrinks inside a pass, so a caller visited before the module that defines its
  // gate wrapper (a DAO module calling a `resolveScope` kept in a sibling file) would be marked
  // hydrating for good, and the answer would depend on the order the files were listed in. The pass
  // therefore repeats from a clean `hydrating`, keeping the gates the previous pass derived, until a
  // pass starts and ends with the same gates. A kept gate is still withdrawn the moment its own body
  // hydrates first, and it only survives while a gate call inside it does, so nothing is trusted
  // that a single pass in the best file order would not have derived.
  const MAX_PASSES = 50;
  for (let pass = 1; ; pass += 1) {
    if (pass > MAX_PASSES) throw new Error(`hydration gate scan did not settle after ${MAX_PASSES} passes`);
    const gatesAtStart = new Set(gates);
    touches = new Set<string>(seeds.loaders);
    hydrating = new Set<string>(seeds.loaders);
    reason = new Map<string, string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const module of modules) {
        for (const unit of module.units) {
          if (!unit.key || seedLoaders.has(unit.key)) continue;
          const sites = unitSites.get(unit) ?? [];
          if (!touches.has(unit.key) && sites.some((site) => touches.has(site.key))) {
            touches.add(unit.key);
            changed = true;
          }
          const isGateSite = (site: CallSite) => gates.has(site.key) && !hydrating.has(site.key);
          const gatePositions = sites.filter(isGateSite).map((site) => site.position);
          const firstGate = gatePositions.length > 0 ? Math.min(...gatePositions) : Number.POSITIVE_INFINITY;
          const ungated = sites.find((site) => hydrating.has(site.key) && site.position < firstGate);
          if (ungated) {
            if (!hydrating.has(unit.key)) {
              hydrating.add(unit.key);
              reason.set(unit.key, ungated.key);
              changed = true;
            }
            if (gates.has(unit.key) && !seedGates.has(unit.key)) {
              gates.delete(unit.key);
              changed = true;
            }
          } else if (gatePositions.length > 0 && !gates.has(unit.key)) {
            gates.add(unit.key);
            changed = true;
          }
        }
      }
    }
    if (gates.size === gatesAtStart.size && [...gates].every((key) => gatesAtStart.has(key))) break;
  }

  const offenders: HydrationOffender[] = [];
  const gatedHydratingHandlers: string[] = [];
  const handlersWithoutGate: string[] = [];
  const handlers: string[] = [];
  for (const module of modules) {
    if (!/^app\/api\/.+\/route\.tsx?$/.test(module.path)) continue;
    // A handler is either an exported function unit named for a method (its own key), or an export
    // alias naming another function (the chain then starts at the export and continues at the target).
    const entries = [
      ...module.units
        .filter((unit) => unit.key && unit.name && unit.exported && HTTP_METHODS.has(unit.name))
        .map((unit) => ({ name: unit.name!, key: unit.key!, line: unit.line, viaAlias: false })),
      ...module.exportAliases
        .filter((alias) => HTTP_METHODS.has(alias.name))
        .map((alias) => ({ name: alias.name, key: resolveExport(alias.target), line: alias.line, viaAlias: true }))
    ];
    for (const entry of entries) {
      const id = `${module.path}#${entry.name}`;
      handlers.push(id);
      if (!gates.has(entry.key)) handlersWithoutGate.push(id);
      if (hydrating.has(entry.key)) {
        const chain = entry.viaAlias ? [`${module.moduleKey}#${entry.name}`, entry.key] : [entry.key];
        let cursor = reason.get(entry.key);
        while (cursor && !chain.includes(cursor)) {
          chain.push(cursor);
          cursor = reason.get(cursor);
        }
        offenders.push({ route: module.path, handler: entry.name, line: entry.line, chain });
      } else if (touches.has(entry.key)) {
        gatedHydratingHandlers.push(id);
      }
    }
  }
  offenders.sort((a, b) => `${a.route}#${a.handler}`.localeCompare(`${b.route}#${b.handler}`));
  gatedHydratingHandlers.sort();
  handlersWithoutGate.sort();
  handlers.sort();
  return { offenders, gatedHydratingHandlers, handlersWithoutGate, handlers, hydratingKeys: hydrating, gateKeys: gates };
}
