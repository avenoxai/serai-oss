import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "./lib/portable-spawn.mjs";
import { globToRegExp, readVitestIncludeGlobs } from "./check-test-registration.mjs";
import { localPathExpressions } from "./local-fast-paths.mjs";

const require = createRequire(import.meta.url);
const slash = value => value.replaceAll("\\", "/");
const isModule = file => /\.(?:[cm]?[jt]sx?)$/u.test(file);
const isTest = file => /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/u.test(file);
const ignored = file => file.split("/").some(part => ["node_modules", "dist", ".next"].includes(part) || part.startsWith(".env"));
const fixtureModule = file => file.split("/").some(part => ["fixtures", "fixture", "checker-fixtures"].includes(part));
const ownerOf = (file, packages) => packages.find(pkg => file.startsWith(`${pkg.path}/`));
const sharedConfiguration = file => /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json)$/u.test(file) || file.startsWith(".github/");
const packageConfiguration = (file, pkg) => file === `${pkg.path}/package.json`
  || (file.startsWith(`${pkg.path}/`) && /^tsconfig[^/]*\.json$/u.test(file.slice(pkg.path.length + 1)));

function packageClosure(names, packages, reverse = false) {
  const selected = new Set(names);
  for (let count = -1; count !== selected.size;) {
    count = selected.size;
    for (const pkg of packages) {
      if (reverse && pkg.dependencies.some(name => selected.has(name))) selected.add(pkg.name);
      if (!reverse && selected.has(pkg.name)) for (const name of pkg.dependencies) selected.add(name);
    }
  }
  return packages.filter(pkg => selected.has(pkg.name));
}

// Reuse only for multiple read-only queries of this exact in-memory snapshot. The public
// planner always builds a fresh graph; no stale on-disk dependency cache exists.
export function buildLocalDependencyGraph(packages, { root, files = [] }) {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024
  });
  if (result.status !== 0 || result.error) throw result.error ?? new Error("local FAST cannot inventory this checkout");
  const paths = new Set([...result.stdout.split("\0"), ...files].filter(Boolean).map(slash));
  const directories = new Set([...paths].flatMap(file => {
    const parts = file.split("/");
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
  }));
  const modules = [...paths].filter(file => isModule(file) && !ignored(file)
    && (/^(?:scripts|fleets)\//u.test(file) || ownerOf(file, packages))).sort();
  const moduleSet = new Set(modules);
  const ts = require("typescript");
  const consumers = new Map(), prefixes = new Map(), uncertainties = [], uncertaintyKeys = new Set(), existing = new Set();
  const manifests = new Map(), aliases = new Map(), inventory = [], deferred = [], configurationModules = new Set();
  const edge = (dependency, file, kind, prefix = false) => {
    const map = prefix ? prefixes : consumers;
    if (!map.has(dependency)) map.set(dependency, new Map());
    map.get(dependency).set(`${file}:${kind}`, { file, kind });
  };
  const uncertainty = (file, kind, target) => {
    const key = `${file}:${kind}:${target ?? ""}`;
    if (!uncertaintyKeys.has(key)) { uncertaintyKeys.add(key); uncertainties.push({ file, kind, ...(target ? { target } : {}) }); }
  };
  for (const pkg of packages) {
    configurationModules.add(`${pkg.path}/vitest.config.ts`);
    configurationModules.add(`${pkg.path}/test/setup-env.ts`);
    try { manifests.set(pkg.name, JSON.parse(readFileSync(resolve(root, pkg.path, "package.json"), "utf8"))); }
    catch { manifests.set(pkg.name, {}); uncertainty(`${pkg.path}/package.json`, "package-manifest-unavailable"); }
    const ownAliases = [];
    for (const name of ["tsconfig.json", "tsconfig.source.json", "tsconfig.test.json"]) {
      const path = resolve(root, pkg.path, name);
      if (!existsSync(path)) continue;
      const config = ts.readConfigFile(path, ts.sys.readFile);
      if (config.error) { uncertainty(`${pkg.path}/${name}`, "unreadable-tsconfig"); continue; }
      // We need compiler options and extends resolution, not a second filesystem test inventory.
      const parsed = ts.parseJsonConfigFileContent(config.config, { ...ts.sys, readDirectory: () => [] }, dirname(path));
      if (parsed.errors.some(error => error.code !== 18003)) uncertainty(`${pkg.path}/${name}`, "unreadable-tsconfig");
      for (const [pattern, targets] of Object.entries(parsed.options.paths ?? {})) {
        for (const target of targets) ownAliases.push({ pattern, target: resolve(parsed.options.baseUrl ?? parsed.options.pathsBasePath ?? dirname(path), target) });
      }
    }
    aliases.set(pkg.name, ownAliases);
  }
  const pathTargets = candidate => {
    const stem = candidate.replace(/(?:\.d)?\.(?:[cm]?[jt]sx?)$/u, "");
    return [...new Set([candidate, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].flatMap(ext => [`${stem}${ext}`, `${candidate}/index${ext}`])])].filter(path => paths.has(path));
  };
  const localPath = value => {
    try { if (value.startsWith("file:")) value = fileURLToPath(value); } catch { return undefined; }
    if (!isAbsolute(value)) return undefined;
    const path = slash(relative(root, value));
    return path === ".." || path.startsWith("../") || isAbsolute(path) ? undefined : path;
  };
  const targetPath = (candidate, file, kind) => {
    const builtPackage = packages.find(pkg => candidate.startsWith(`${pkg.path}/dist/`) || candidate.startsWith(`${pkg.path}/.next/`));
    if (builtPackage) {
      const twins = pathTargets(candidate.replace(/\/dist\//u, "/src/"));
      if (twins.length) for (const twin of twins) edge(twin, file, "built-source-twin");
      // Bundles/assets without a source twin need the declared package build closures. A test
      // selected because it READS a source file is not itself a changed build input (see walk).
      else for (const pkg of packageClosure([builtPackage.name], packages)) edge(`${pkg.path}/`, file, "built-artifact", true);
      uncertainty(file, "built-artifact", candidate);
    }
    const candidates = pathTargets(candidate);
    for (const dependency of candidates) edge(dependency, file, kind);
    if (!builtPackage) for (const dependency of candidates) if (isModule(dependency) && !moduleSet.has(dependency)) uncertainty(file, "unparsed-module-boundary", dependency);
    const directory = directories.has(candidate);
    if (paths.has(candidate)) edge(candidate, file, kind);
    else if (directory) edge(`${candidate}/`, file, kind, true);
    return Boolean(builtPackage || candidates.length || paths.has(candidate) || directory);
  };
  const allStrings = value => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(allStrings) : [];
  const matchPattern = (pattern, specifier) => {
    const [before, after] = pattern.split("*");
    if (!pattern.includes("*")) return pattern === specifier ? "" : undefined;
    return specifier.startsWith(before) && specifier.endsWith(after) ? specifier.slice(before.length, after ? -after.length : undefined) : undefined;
  };
  const importTarget = (specifier, file, kind) => {
    if (specifier.startsWith("node:")) return;
    if (specifier.startsWith(".") || isAbsolute(specifier) || specifier.startsWith("file:")) {
      const candidate = specifier.startsWith(".") ? slash(relative(root, resolve(root, dirname(file), specifier))) : localPath(specifier);
      if (candidate !== undefined && !targetPath(candidate, file, kind)) uncertainty(file, "unresolved-import", specifier);
      return;
    }
    const owner = ownerOf(file, packages);
    const matches = (aliases.get(owner?.name) ?? []).flatMap(alias => {
      const wildcard = matchPattern(alias.pattern, specifier);
      return wildcard === undefined ? [] : [localPath(alias.target.replaceAll("*", wildcard))];
    });
    if (specifier.startsWith("@/") && owner?.name === "@serai/web" && !matches.length) matches.push(`apps/web/${specifier.slice(2)}`);
    if (matches.length) {
      if (!matches.filter(Boolean).map(candidate => targetPath(candidate, file, "source-alias")).some(Boolean)) uncertainty(file, "unresolved-alias", specifier);
      return;
    }
    const pkg = packages.find(pkg => specifier === pkg.name || specifier.startsWith(`${pkg.name}/`));
    if (!pkg) { if (specifier.startsWith("#")) uncertainty(file, "unresolved-alias", specifier); return; }
    const manifest = manifests.get(pkg.name), subpath = specifier === pkg.name ? "." : `.${specifier.slice(pkg.name.length)}`;
    const exports = manifest.exports, exported = [];
    if (typeof exports === "string" || exports && !Object.keys(exports).some(key => key.startsWith("."))) {
      if (subpath === ".") exported.push(...allStrings(exports));
    } else for (const [pattern, entry] of Object.entries(exports ?? {})) {
      const wildcard = matchPattern(pattern, subpath);
      if (wildcard !== undefined) exported.push(...allStrings(entry).map(target => target.replaceAll("*", wildcard)));
    }
    if (!exported.length && !exports) exported.push(...(subpath === "." ? [manifest.main, manifest.types, "./src/index.ts"] : [`./src/${subpath.slice(2)}.ts`]).filter(Boolean));
    let found = false;
    for (const exportedPath of exported) {
      const candidate = slash(join(pkg.path, exportedPath)).replace(/\/dist\//u, "/src/");
      found = targetPath(candidate, file, "workspace-export") || found;
    }
    if (!found) {
      edge(`${pkg.path}/`, file, "unresolved-workspace-export", true);
      uncertainty(file, "unresolved-workspace-export", specifier);
    }
  };
  for (const file of modules) {
    let text;
    try {
      if (!lstatSync(resolve(root, file)).isFile()) { uncertainty(file, "non-regular-module"); continue; }
      text = readFileSync(resolve(root, file), "utf8"); existing.add(file);
    } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    const source = ts.createSourceFile(resolve(root, file), text, ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) uncertainty(file, "syntax-unresolved");
    const reader = localPathExpressions(ts, source);
    const addImport = (expression, kind = "import") => {
      const values = reader.values(expression);
      if (!values) { uncertainty(file, "computed-module-load"); return; }
      for (const value of values) importTarget(value, file, kind);
    };
    const visit = node => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) addImport(node.moduleSpecifier);
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) addImport(node.moduleReference.expression);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) addImport(node.argument.literal, "type-import");
      else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword || reader.requireCall(node.expression)) addImport(node.arguments[0]);
        const operation = reader.builtin(node.expression);
        if (!operation) for (const possible of reader.possibleBuiltins(node.expression)) {
          if (/^fs(?:\/promises)?:/u.test(possible)) uncertainty(file, "computed-filesystem-read");
          if (possible.startsWith("child_process:")) uncertainty(file, "subprocess-dispatch");
        }
        if (/^fs(?:\/promises)?:\*$/u.test(operation ?? "")) uncertainty(file, "computed-filesystem-read");
        if (/^fs(?:\/promises)?:(?:createReadStream|readFile|readdir|readlink|stat|lstat|access|exists|open|watch|glob)(?:Sync)?$/u.test(operation ?? "")) {
          const values = reader.values(node.arguments[0]);
          if (!values || values.some(value => !isAbsolute(value) && !value.startsWith("file:"))) uncertainty(file, "computed-filesystem-read");
          else for (const value of values) {
            const candidate = localPath(value);
            if (candidate !== undefined && !targetPath(candidate, file, "filesystem-read")) edge(candidate, file, "filesystem-read");
          }
        }
        if (/^child_process:(?:spawn|exec|execFile|fork)(?:Sync)?$/u.test(operation ?? "")) {
          // Runtime flags, cwd, generated inputs and the child import graph are not proven by
          // a literal executable. Keep its consumers and name the unresolved boundary.
          uncertainty(file, "subprocess-dispatch");
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const kind of reader.closureIssues()) uncertainty(file, kind);
  }
  for (const pkg of packages) {
    let includes;
    try { includes = readVitestIncludeGlobs(pkg.path, { root }); }
    catch { uncertainty(`${pkg.path}/vitest.config.ts`, "test-config-unresolved"); }
    const tests = modules.filter(file => existing.has(file) && !fixtureModule(file) && file.startsWith(`${pkg.path}/`) && isTest(file) && (includes
      ? includes.some(glob => globToRegExp(glob).test(file.slice(pkg.path.length + 1))) : file.startsWith(`${pkg.path}/test/`) && file.includes(".test.")));
    inventory.push(...tests);
    for (const file of tests) {
      edge(`${pkg.path}/vitest.config.ts`, file, "test-configuration");
      edge(`${pkg.path}/test/setup-env.ts`, file, "test-setup");
    }
    if (existing.has(`${pkg.path}/vitest.config.ts`)) {
      const source = ts.createSourceFile(`${pkg.path}/vitest.config.ts`, readFileSync(resolve(root, pkg.path, "vitest.config.ts"), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = node => {
        if (ts.isPropertyAssignment(node) && node.name.getText(source).replaceAll(/["']/gu, "") === "setupFiles") {
          const names = ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer];
          for (const name of names) {
            if (ts.isStringLiteralLike(name)) {
              const target = slash(join(pkg.path, name.text));
              configurationModules.add(target);
              for (const file of tests) targetPath(target, file, "test-setup");
            }
            else uncertainty(`${pkg.path}/vitest.config.ts`, "computed-test-setup");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  inventory.push(...modules.filter(file => existing.has(file) && !fixtureModule(file) && /^(?:scripts|fleets)\//u.test(file) && isTest(file)));
  const selectedInventory = new Set(inventory);
  for (const file of [...paths].sort()) if (!ignored(file) && !fixtureModule(file) && (isTest(file) || /(?:_test|\/test_[^/]*)\.py$/u.test(file)) && !selectedInventory.has(file)) deferred.push(file);
  for (let count = -1; count !== configurationModules.size;) {
    count = configurationModules.size;
    for (const [dependency, users] of consumers) if ([...users.values()].some(user => configurationModules.has(user.file))) configurationModules.add(dependency);
  }
  return { root, paths, modules, consumers, prefixes, uncertainties, configurationModules, inventory: [...selectedInventory].sort(), deferred, existing };
}

export function analyzeLocalFastSelection(files, packages, { root, graph = buildLocalDependencyGraph(packages, { root, files }) }) {
  const witnesses = new Map(), queue = [], escalations = [], deferredEdges = [];
  const add = (file, via) => { if (!witnesses.has(file)) { witnesses.set(file, via); queue.push(file); } };
  for (const file of files) add(file, [{ kind: "changed", file }]);
  const traverse = () => {
    for (let index = 0; index < queue.length; index++) {
      const dependency = queue[index];
      const next = [...(graph.consumers.get(dependency)?.values() ?? [])];
      for (const [prefix, consumers] of graph.prefixes) if (dependency.startsWith(prefix)) {
        for (const consumer of consumers.values()) {
          if (consumer.kind === "built-artifact" && (/\/(?:test|e2e)\//u.test(dependency) || /\/vitest\.config\./u.test(dependency))) continue;
          next.push(consumer);
        }
      }
      for (const { file, kind } of next) add(file, [...witnesses.get(dependency), { kind, file }]);
    }
  };
  traverse();
  const provenChanges = new Set(graph.inventory.flatMap(test => witnesses.get(test)?.map(step => step.file) ?? []));
  const runtimeFiles = files.filter(file => isModule(file) ? !isTest(file) : Boolean(ownerOf(file, packages) || sharedConfiguration(file)));
  const changedOwners = packageClosure(runtimeFiles.map(file => ownerOf(file, packages)?.name).filter(Boolean), packages, true);
  const applicableOwner = file => !ownerOf(file, packages) || changedOwners.some(pkg => pkg.name === ownerOf(file, packages)?.name);
  // Files under script/fleet trees are runtime inputs even when they are data rather than
  // importable modules. An unresolved filesystem reader can consume those files directly,
  // so changing JSON or another non-module input must still activate mandatory retention.
  const runtimeChange = runtimeFiles.length > 0 || files.some(file => /^(?:scripts|fleets)\//u.test(file));
  const widen = (cause, targets) => {
    escalations.push(cause);
    for (const file of targets) add(file, [{ kind: cause.kind, file: cause.file }]);
  };
  for (const file of files) {
    if (sharedConfiguration(file)) widen({ file, kind: "shared-configuration", scope: "all-local-tests" }, graph.inventory);
    const pkg = ownerOf(file, packages);
    if (pkg && packageConfiguration(file, pkg)) {
      const consumers = packageClosure([pkg.name], packages, true);
      widen({ file, kind: "package-configuration", scope: consumers.map(pkg => pkg.name) }, graph.inventory.filter(test => consumers.some(pkg => test.startsWith(`${pkg.path}/`))));
    }
    if (!pkg && !file.startsWith("scripts/") && !file.startsWith("fleets/") && !/\.(?:md|txt|svg|png|jpg)$/u.test(file) && !sharedConfiguration(file)) {
      widen({ file, kind: "unclassified-change", scope: "all-local-tests" }, graph.inventory);
    }
  }
  for (const item of graph.uncertainties) {
    if (!runtimeChange) continue;
    const testSupport = isTest(item.file) || /\/test\//u.test(item.file);
    const failClosed = ["unresolved-filesystem-access", "unresolved-code-loader", "subprocess-dispatch"].includes(item.kind);
    // Authority-bearing readers/loaders are mandatory consumers until their closure is
    // proven. Retain them before workspace filtering and follow their reverse imports to
    // runnable tests; package ownership cannot prove that an external path is irrelevant.
    if (!failClosed && !applicableOwner(item.file)) continue;
    if (!failClosed && (!testSupport || fixtureModule(item.file) || graph.configurationModules.has(item.file) || item.kind === "built-artifact") && !witnesses.has(item.file)) {
      // Opaque product modules are not injected into every leaf's reverse closure: that would
      // make almost every core edit run the entire repository. Their missing dependency proof
      // is explicit and cannot grant completeness. The mandatory FULL runner owns this gap.
      deferredEdges.push({ ...item, reason: "runtime dependency is not bounded by the affected static graph; FULL required" });
      continue;
    }
    if (["package-manifest-unavailable", "unreadable-tsconfig", "syntax-unresolved", "test-config-unresolved", "computed-test-setup", "non-regular-module"].includes(item.kind)) {
      const pkg = ownerOf(item.file, packages);
      widen({ ...item, scope: pkg?.name ?? "all-local-tests" }, graph.inventory.filter(file => !pkg || file.startsWith(`${pkg.path}/`)));
    } else {
      // An unclassifiable load is a potential consumer, not proof of independence. Include
      // that module's test consumers while leaving cross-scope runtime behavior to FULL.
      widen({ ...item, scope: "consumer-tests; FULL required" }, [item.file]);
    }
  }
  traverse();
  for (const file of files.filter(file => isModule(file) && !isTest(file) && !provenChanges.has(file))) {
    const pkg = ownerOf(file, packages), scope = pkg ? packageClosure([pkg.name], packages, true) : packages;
    widen({ file, kind: "no-proven-test-consumer", scope: pkg ? scope.map(pkg => pkg.name) : "all-local-tests" }, graph.inventory.filter(test => !pkg || scope.some(pkg => test.startsWith(`${pkg.path}/`))));
  }
  const tests = graph.inventory.filter(file => witnesses.has(file));
  return {
    schema: "serai.local-test-selection.v1", fullRequired: true, complete: false,
    changed: [...new Set(files)].sort(), moduleCount: graph.modules.length,
    inventory: graph.inventory, deferred: graph.deferred, tests,
    selected: tests.map(file => ({ file, via: witnesses.get(file) })),
    escalations: [...new Map(escalations.map(item => [JSON.stringify(item), item])).values()], deferredEdges,
    limits: ["Static scope follows declared workspace dependencies; unknown cross-scope runtime loads require FULL.",
      "Source selection does not prove subprocess, generated-artifact or model/runtime behavior."]
  };
}

export function localAffectedTests(files, packages, options) {
  return analyzeLocalFastSelection(files, packages, options).tests;
}

export function planLocalFastGate(files, packages, { root }) {
  const selection = analyzeLocalFastSelection(files, packages, { root });
  const tests = selection.tests;
  const selected = packages.filter(pkg => files.some(file => file.startsWith(`${pkg.path}/`))
    || tests.some(file => file.startsWith(`${pkg.path}/`)));
  const standalone = tests.filter(file => /^(?:scripts|fleets)\//u.test(file));
  const commands = [{ program: "node", args: ["scripts/quality-fast.mjs"] }];
  // Local web tests use source aliases; the full Next build belongs on the FULL runner.
  const builds = selected.filter(pkg => pkg.name !== "@serai/web").map(pkg => pkg.name);
  if (selected.some(pkg => pkg.name === "@serai/web") || standalone.length) builds.push("@serai/core");
  if (builds.length) commands.push({ program: "pnpm", args: ["-r", ...[...new Set(builds)].flatMap(name => ["--filter", `${name}...`]), "--workspace-concurrency=1", "build"] });
  for (const pkg of selected) {
    commands.push({ program: "pnpm", args: ["--filter", pkg.name, "typecheck"] });
    const targets = tests.filter(file => file.startsWith(`${pkg.path}/`)).map(file => file.slice(pkg.path.length + 1));
    if (targets.length) commands.push({ program: "pnpm", args: ["--filter", pkg.name, "exec", "vitest", "run", ...targets, "--maxWorkers=2", "--passWithNoTests=false"], fixtureHome: pkg.name === "@serai/cli" });
  }
  if (standalone.length) commands.push({ program: "node", args: ["--import", "tsx", "--test", ...standalone] });
  const counts = new Map();
  for (const item of selection.escalations) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return { tier: "fast", localOnly: true, fullRequired: true, tests, selection, packages: selected.map(pkg => pkg.name), commands,
    reasons: [
      "local affected-test feedback only; FULL ready must pass for the exact land/* candidate SHA. No FULL pass stamp is read or written.",
      `local inventory: ${tests.length}/${selection.inventory.length} JS/TS tests selected; ${selection.deferred.length} tests belong to other runners or unavailable inventory.`,
      ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) => `local selection widened: ${kind} (${count} sites); FULL still required.`),
      ...(selection.deferredEdges.length ? [`local dependency proof incomplete: ${selection.deferredEdges.length} unresolved runtime edges deferred to FULL.`] : [])
    ] };
}
