#!/usr/bin/env node
import { spawn, spawnSync } from "./lib/portable-spawn.mjs";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverWorkspaces } from "./check-test-registration.mjs";
import { ensurePinnedPnpm } from "./check-package-manager.mjs";
// One definition of the cap, shared with scripts/quality-lib.mjs. Re-exported so the names this
// module already published keep working for every existing importer.
import { fullTierForkCap, describeForkCap } from "./gate-fork-cap.mjs";
import { CLI_TEST_COST_SECONDS, partitionCliTests } from "./cli-test-partition.mjs";
import { GITIGNORE_DIFF_ARGS, gitignoreEditViolations } from "./check-data-only-change.mjs";
import { checkCommitEgress } from "./check-egress-ratchet.mjs";
import { pushedObjectIds, pushMatchesHead } from "./git-commit-snapshot.mjs";
import { parsePushUpdates, pushFullDeferral } from "./push-full-evidence.mjs";
import { planLocalFastGate } from "./local-fast-plan.mjs";
import { createGateEvidence, declaredGateTests, evidenceChildEnvironment, nodeTestReporterArgs, testReporterArgs } from "./gate-evidence.mjs";
export { fullTierForkCap, describeForkCap };
// The CLI cost hints and partition moved to a light module the package runner can load too.
export { CLI_TEST_COST_SECONDS, partitionCliTests };

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
let typescript;
const loadTypeScript = () => typescript ??= require("typescript");
// `env` is opt-in: the selection path below deliberately keeps Git's own hook variables, while
// the pass-stamp path must run with them stripped (see HOOK_LOCAL_GIT_ENV).
function git(root, args, optional = false, env = undefined) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (optional) return null;
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export function changedFiles(root = repoRoot, { env = process.env } = {}) {
  const commit = ref => git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], true)?.trim();
  const head = commit(env.SERAI_FAST_HEAD || "HEAD");
  if (!head) return { base: null, files: [], full: true };
  const emptyTree = () => git(root, ["hash-object", "-t", "tree", "/dev/null"]).trim();
  const event = env.GITHUB_EVENT_NAME;
  const requestedBase = env.SERAI_FAST_BASE;
  let base;
  if (requestedBase && !/^0+$/u.test(requestedBase)) {
    const resolvedBase = commit(requestedBase);
    // Missing CI objects are not an empty diff. A shallow/force-pushed range requires FULL.
    if (!resolvedBase) return { base: null, files: [], full: true };
    base = event === "pull_request"
      ? git(root, ["merge-base", resolvedBase, head], true)?.trim()
      : resolvedBase;
    if (!base) return { base: null, files: [], full: true };
  } else if (requestedBase || event === "push") {
    base = emptyTree(); // initial push (all-zero before), or a missing push comparison
  } else if (event === "workflow_dispatch") {
    base = commit(`${head}^`) || emptyTree();
  } else if (event === "pull_request") {
    return { base: null, files: [], full: true };
  } else {
    base = git(root, ["merge-base", "origin/main", head], true)?.trim() || emptyTree();
    // At a root commit origin/main can equal HEAD: that is still the entire initial tree.
    if (!commit(`${head}^`)) base = emptyTree();
  }
  const files = [
    // Two explicit endpoints also work with Git's empty tree, which has no merge base.
    git(root, ["diff", "--name-only", "--no-renames", "-z", base, head, "--"]),
    git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ].flatMap(value => value.split("\0").filter(Boolean));
  return { base, files: [...new Set(files)].sort(), full: false };
}

export function workspacePackages(root = repoRoot) {
  return discoverWorkspaces({ root }).map(path => {
    const manifest = JSON.parse(readFileSync(resolve(root, path, "package.json"), "utf8"));
    return { path, name: manifest.name, dependencies: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }) };
  });
}

// Reviewed subprocess ownership for opaque fixture argv/transport wrappers. Hashes
// make any suite edit require a fresh ownership review, rather than silently keeping
// a stale exclusion. Source-import edges still select these suites independently.
export const CLI_RUNTIME_OWNERS = {
  "test/cli-bundle.test.ts": {
    // Re-reviewed after moving rebuild/tamper cases into owned workspace copies.
    // Bundle/launcher argv still reach help, status and doctor; fixture paths and
    // explicit inspection roots do not change ownership. Further drift requires FULL.
    // Re-reviewed 2026-10-18: only the setup copy/commit and teardown became awaited
    // (FULL 10000000087 onTaskUpdate); no bundle or launcher argv changed.
    // Re-reviewed 2026-12-07: the Hermes attestation case gained a reviewed-history skip guard
    // (test context parameter + requireReviewedHermesHistory); no bundle or launcher argv changed.
    // Re-reviewed 2026-12-08 (public-export scrub): one comment's CI run number became a synthetic
    // value; no bundle or launcher argv changed.
    "sha256": "9837996af6fcfc408ebe87872b7b08c021ed72587f152573fa94606e3e616f26",
    "verbs": [
      "help",
      "status",
      "doctor"
    ]
  },
  "test/bundle-parity.test.ts": {
    "sha256": "7334b2547707cc1bbf96f7aef25530dd9d6c6e294a65fe58fc6f94a297d60a14",
    "verbs": [
      "hook-pretool",
      "hook-prompt",
      "hook-posttool",
      "hook-stop"
    ]
  },
  "test/hook-startup.perf.test.ts": {
    "sha256": "721b5bdae369a056590ac42b22ae49403b278207255cc92ebfd47de06b6ec3e6",
    "verbs": [
      "hook-pretool"
    ]
  },
  "test/fleet-supervisor.test.ts": {
    // Re-reviewed for B-SEC-LANE-LOGIN-SHELL: the provider-binary and lane-spawn cases now pin the
    // non-login lane shell (operator-HOME login PATH, lane-HOME profile ignored), and the
    // `--only --spawn` attestation case drives the in-process delegation handler. Spawns stay
    // in-process `spawnFleetLane` and `/bin/sh`; no hub CLI subprocess was added, no verbs owned.
    // Re-reviewed for FU-STATUS-DELEG-NITS: the lane brief now describes enforced claims and
    // creator-only widening. Only prose assertions changed; no hub CLI subprocess was added,
    // so the suite still owns no verbs.
    // Re-reviewed for B-SEC-NODE-SHIM-ENTRIES: the shim-prune case now expects a non-staging
    // entry to be removed (the shim dir holds only the pinned node). In-process
    // `ensureFleetNodeShim` only; no hub CLI subprocess was added, no verbs owned.
    // Re-reviewed for PR #233 (Windows loader URLs): the tsx loader is passed to `--import` as a
    // file URL. Two argument lines changed; no hub CLI subprocess was added, no verbs owned.
    // Re-reviewed for the fleet lane store mode fix: the "fleet lane store mode" block adds one
    // hub CLI subprocess, `node dist/index.js receipts --json`, run once with the parent env and
    // once with a compatibility lane env to prove the lane reads the parent's sqlite store. The
    // suite now owns `receipts`.
    // Re-reviewed for PR #811 (fan-out group id path segment): one in-process describe calls
    // `defaultFleetManifestPath` directly; it spawns nothing, so the owned verbs are unchanged.
    // Re-reviewed 2026-12-08 (public-export scrub): scratchpad ids in comments and the ps/memory
    // parser fixtures became synthetic values; no hub CLI subprocess was added, owned verbs unchanged.
    "sha256": "89ec1877edb65cd5c28f2a8b431f288414a7008fbecb76f18df1e30b8ed6d190",
    "verbs": [
      "receipts"
    ]
  },
  "test/fleet-host-selfsync.test.ts": {
    // Re-reviewed 2026-12-08: the suite gained a skip guard for trees without the private
    // host script; the spawned script and the owned verb are unchanged.
    "sha256": "064a5ce851f17dc25d91ac8fef736e57621365d2b2176309374ce7c8700bcae0",
    "verbs": [
      "update"
    ]
  },
  "test/operations-verbs.test.ts": {
    // Re-reviewed after routing child launches through cliNodeArgs: source and
    // built entrypoints receive the same argv, so the owned verbs are unchanged.
    // Re-reviewed 2026-12-08 (public-export scrub): the playbook skill slug test value changed;
    // the spawned verbs and argv shape are unchanged.
    "sha256": "23ab389846580d87f16d34310687e0f1549b44d160b1fcead3b232a7f341ced7",
    "verbs": [
      "approval",
      "dataset",
      "dataset:*",
      "datasets",
      "operation",
      "operation:*",
      "operations",
      "schedules",
      "schedules:*"
    ]
  }
};

export const CLI_CANARIES = ["test/contract-drift.test.ts", "test/hook-parity.test.ts", "test/cli-subprocess-onboard-sharing.test.ts"];

// Runtime import closure is the minimum selection: importing any value executes
// the entire module. Declaration references and dispatch verbs add coverage for
// subprocess consumers that do not import their entrypoint into Vitest.
export function selectCliTests(files, { root = repoRoot, base, head = "HEAD" } = {}) {
  const changed = files.filter(file => file.startsWith("apps/cli/"));
  const full = reason => ({ full: true, reason, tests: [] });
  if (changed.some(file => !/^apps\/cli\/(?:src\/.*\.ts|test\/.*\.test\.ts)$/u.test(file) || file === "apps/cli/src/index.ts")) return full("CLI entrypoint, configuration, asset, or test helper changed");
  const ts = loadTypeScript();
  const paths = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "apps/cli"])
    .split("\0").filter(file => /\.(?:ts|[cm]?js)$/u.test(file));
  const pathSet = new Set(paths);
  for (const [file, ownership] of Object.entries(CLI_RUNTIME_OWNERS)) {
    if (!pathSet.has(`apps/cli/${file}`)) continue;
    const digest = createHash("sha256").update(readFileSync(resolve(root, "apps/cli", file))).digest("hex");
    if (digest !== ownership.sha256) return full(`CLI subprocess ownership drift: ${file}`);
  }
  const configPath = resolve(root, "apps/cli/tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const configOptions = config.error ? {} : ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)).options;
  const program = ts.createProgram(paths.map(file => resolve(root, file)), {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, ...configOptions, skipLibCheck: true, allowJs: true,
  });
  const checker = program.getTypeChecker();
  const resolutionCache = ts.createModuleResolutionCache(root, name => name, program.getCompilerOptions());
  const resolveModule = (specifier, file) => ts.resolveModuleName(specifier, file, program.getCompilerOptions(), ts.sys, resolutionCache).resolvedModule;
  const nodes = new Map();
  const moduleNodes = new Map();
  for (const source of program.getSourceFiles()) {
    const file = relative(root, source.fileName);
    if (!pathSet.has(file)) continue;
    const own = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) continue;
      nodes.set(statement, file); own.push(statement);
      if (ts.isClassDeclaration(statement)) for (const method of statement.members) {
        if (ts.isMethodDeclaration(method) || ts.isPropertyDeclaration(method)) { nodes.set(method, file); own.push(method); }
      }
    }
    moduleNodes.set(file, own);
  }
  const owner = declaration => {
    while (declaration && !nodes.has(declaration)) declaration = declaration.parent;
    return declaration;
  };
  const staticString = (node, seen = new Set()) => {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return staticString(node.expression, seen);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticString(node.left, new Set(seen)), right = staticString(node.right, new Set(seen));
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) return staticString(declaration.initializer, seen);
    }
    return undefined;
  };
  // Interpret a small, side-effect-free expression grammar. Unknown branches never
  // disappear: they make the whole specifier unknown. Builtins are identified by
  // their imports, so a user function called resolve() cannot prove an external edge.
  const symbolDeclaration = node => {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration;
  };
  const builtin = (node, module, name) => {
    const declarations = checker.getSymbolAtLocation(node)?.declarations ?? [];
    if (declarations.some(declaration => ts.isImportSpecifier(declaration)
      && (declaration.propertyName ?? declaration.name).text === name
      && [module, module.replace(/^node:/u, "")].includes(declaration.parent.parent.parent.moduleSpecifier?.text))) return true;
    return ts.isPropertyAccessExpression(node) && node.name.text === name
      && (checker.getSymbolAtLocation(node.expression)?.declarations ?? []).some(declaration => ts.isNamespaceImport(declaration)
        && [module, module.replace(/^node:/u, "")].includes(declaration.parent.parent.moduleSpecifier?.text));
  };
  const globalName = (node, name) => ts.isIdentifier(node) && node.text === name
    && (checker.getSymbolAtLocation(node)?.declarations ?? []).every(declaration => declaration.getSourceFile().isDeclarationFile);
  const requireCall = node => {
    if (globalName(node, "require")) return true;
    const declaration = symbolDeclaration(node);
    return declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
      && (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer && ts.isCallExpression(declaration.initializer)
      && builtin(declaration.initializer.expression, "node:module", "createRequire");
  };
  const values = (node, seen = new Set()) => {
    if (!node || seen.has(node) || seen.size > 40) return undefined;
    seen.add(node);
    const text = staticString(node);
    if (text !== undefined) return [{ value: text }];
    const recur = expression => values(expression, new Set(seen));
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return recur(node.expression);
    if (ts.isConditionalExpression(node)) {
      const yes = recur(node.whenTrue), no = recur(node.whenFalse);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (ts.isIdentifier(node)) {
      if (globalName(node, "__dirname")) return [{ value: dirname(node.getSourceFile().fileName) }];
      if (globalName(node, "__filename")) return [{ value: node.getSourceFile().fileName }];
      const declaration = symbolDeclaration(node);
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
        && (declaration.parent.flags & ts.NodeFlags.Const)) return recur(declaration.initializer);
    }
    if (ts.isTemplateExpression(node)) {
      let paths = [{ value: node.head.text }];
      for (const span of node.templateSpans) {
        const parts = recur(span.expression);
        if (!parts || parts.some(part => part.prefix)) {
          // Only an unresolved hole needs a directory expansion. Known segments
          // (including parent segments) remain part of the path being resolved.
          const prefixes = paths.map(path => path.value.slice(0, path.value.lastIndexOf("/") + 1));
          return prefixes.every(prefix => prefix.startsWith(".") || prefix.startsWith("/"))
            ? prefixes.map(value => ({ value, prefix: true })) : undefined;
        }
        if (paths.length * parts.length > 64) return undefined;
        paths = paths.flatMap(path => parts.map(part => ({ value: path.value + part.value + span.literal.text })));
      }
      return paths;
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.getText(node.getSourceFile()) === "import.meta.url") return [{ value: pathToFileURL(node.getSourceFile().fileName).href }];
      if (node.name.text === "href") return recur(node.expression);
    }
    if (ts.isNewExpression(node) && globalName(node.expression, "URL") && node.arguments?.length === 2) {
      const paths = recur(node.arguments[0]), bases = recur(node.arguments[1]);
      if (!paths || !bases || bases.some(base => base.prefix)) return undefined;
      try { return paths.flatMap(path => bases.map(base => ({ ...path, value: new URL(path.value, base.value).href }))); }
      catch { return undefined; }
    }
    if (!ts.isCallExpression(node)) return undefined;
    const call = node.expression;
    if (call.getText(node.getSourceFile()) === "import.meta.resolve"
      || (ts.isPropertyAccessExpression(call) && call.name.text === "resolve" && requireCall(call.expression))) {
      const specifiers = recur(node.arguments[0]);
      // Resolve bare aliases through TypeScript below before declaring them external.
      return specifiers?.every(item => !item.prefix && !/^(?:[./]|file:)/u.test(item.value)) ? specifiers : undefined;
    }
    for (const name of ["pathToFileURL", "fileURLToPath"]) if (builtin(call, "node:url", name)) {
      const paths = recur(node.arguments[0]);
      if (name === "pathToFileURL" && !paths?.every(path => isAbsolute(path.value))) return undefined;
      try { return paths?.map(path => ({ ...path, value: name === "pathToFileURL" ? pathToFileURL(path.value).href : fileURLToPath(path.value) })); }
      catch { return undefined; }
    }
    if (builtin(call, "node:path", "dirname")) {
      const paths = recur(node.arguments[0]);
      return paths?.every(path => !path.prefix) ? paths.map(path => ({ value: dirname(path.value) })) : undefined;
    }
    if (builtin(call, "node:path", "resolve") || builtin(call, "node:path", "join")) {
      const resetsAtAbsolute = builtin(call, "node:path", "resolve");
      let paths = [{ value: "" }];
      for (const argument of node.arguments) {
        const parts = recur(argument);
        if (!parts) return paths.every(path => path.value.startsWith("/")) ? paths.map(path => ({ value: `${path.value}/`, prefix: true })) : undefined;
        if (parts.some(part => part.prefix)) return undefined;
        paths = paths.flatMap(path => parts.map(part => ({ value: resetsAtAbsolute && isAbsolute(part.value)
          ? resolve(part.value) : join(path.value, part.value) })));
      }
      // Relative resolve/join inputs depend on the runtime cwd, not the gate cwd.
      return paths.every(path => isAbsolute(path.value)) ? paths : undefined;
    }
    const declaration = symbolDeclaration(call);
    // Repo-root helpers such as defaultRepoRoot(): local consts followed by one
    // return. No parameter substitution or arbitrary function execution.
    if (!node.arguments.length && declaration && ts.isFunctionDeclaration(declaration) && !declaration.parameters.length) {
      const statements = declaration.body?.statements ?? [];
      if (statements.length && ts.isReturnStatement(statements.at(-1)) && statements.slice(0, -1).every(statement => ts.isVariableStatement(statement)
        && (statement.declarationList.flags & ts.NodeFlags.Const))) return recur(statements.at(-1).expression);
    }
    return undefined;
  };
  // Build a separate module graph; symbol references cannot represent module-load
  // effects in unchanged importers (including side-effect imports and re-exports).
  const importConsumers = new Map();
  const unknownConsumers = new Map();
  const importClassifications = [];
  const edge = (target, consumer) => {
    if (!importConsumers.has(target)) importConsumers.set(target, new Set());
    importConsumers.get(target).add(consumer);
  };
  const addImport = (source, expression) => {
    const file = relative(root, source.fileName);
    const classify = (kind, target) => importClassifications.push({ file, line: source.getLineAndCharacterOfPosition(expression.getStart(source)).line + 1,
      expression: expression.getText(source), kind, ...(target ? { target } : {}) });
    const unknown = () => {
      classify("unknown");
      if (!unknownConsumers.has(file)) unknownConsumers.set(file, []);
      unknownConsumers.get(file).push(`CLI runtime import potential consumer: ${file} -> ${expression.getText(source)} (unclassifiable target)`);
    };
    const targets = values(expression);
    if (!targets) return unknown();
    for (const item of targets) {
      let specifier = item.value;
      if (specifier.startsWith("node:")) { classify("external", specifier); continue; }
      if (specifier.startsWith("file:")) {
        try { specifier = fileURLToPath(specifier); } catch { unknown(); continue; }
      }
      let target;
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        target = relative(root, resolve(dirname(source.fileName), specifier));
      } else {
        const resolved = resolveModule(specifier, source.fileName);
        if (resolved) target = relative(root, resolved.resolvedFileName);
        else {
          const aliases = Object.keys(program.getCompilerOptions().paths ?? {});
          const matchesAlias = aliases.some(alias => alias.includes("*") ? specifier.startsWith(alias.split("*")[0]) && specifier.endsWith(alias.split("*")[1]) : alias === specifier);
          // An unresolved alias may be a hidden CLI consumer. Ordinary bare package
          // names are external; their installation/type errors belong to the gates.
          if (matchesAlias || specifier.startsWith("#")) { unknown(); continue; }
          classify("external", specifier); continue;
        }
      }
      if (!target.startsWith("apps/cli/")) { classify("external", target); continue; }
      if (item.prefix) {
        const prefix = `${target.replace(/\/$/u, "")}/`;
        if (!prefix.startsWith("apps/cli/src/")) { unknown(); continue; }
        for (const candidate of paths) if (candidate.startsWith(prefix) && candidate.endsWith(".ts")) edge(candidate, file);
        classify("prefix", prefix);
        continue;
      }
      const resolved = resolveModule(specifier, source.fileName);
      if (resolved && pathSet.has(relative(root, resolved.resolvedFileName))) target = relative(root, resolved.resolvedFileName);
      if (pathSet.has(target)) { edge(target, file); classify("resolved", target); }
      else if (!/\.(?:[cm]?js|[cm]?ts)$/u.test(target)) classify("asset", target);
      else unknown();
    }
  };
  for (const file of paths) {
    const source = program.getSourceFile(resolve(root, file));
    if (!source) return full(`unresolved CLI source: ${file}`);
    const walk = node => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (clause?.isTypeOnly) return;
        const bindings = clause?.namedBindings;
        if (clause && !clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length && bindings.elements.every(element => element.isTypeOnly)) return;
        addImport(source, node.moduleSpecifier);
        return;
      }
      if (ts.isExportDeclaration(node)) {
        if (node.isTypeOnly || !node.moduleSpecifier) return;
        if (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length && node.exportClause.elements.every(element => element.isTypeOnly)) return;
        addImport(source, node.moduleSpecifier);
        return;
      }
      if (ts.isTypeNode(node)) return;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || requireCall(node.expression))) addImport(source, node.arguments[0]);
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  const runtimeConsumers = new Set(changed.filter(file => file.startsWith("apps/cli/src/")));
  const reasons = runtimeConsumers.size ? [...unknownConsumers.values()].flat() : [];
  if (runtimeConsumers.size) for (const file of unknownConsumers.keys()) runtimeConsumers.add(file);
  for (const file of runtimeConsumers) {
    for (const consumer of importConsumers.get(file) ?? []) runtimeConsumers.add(consumer);
  }
  const entryRegions = new Set();
  const references = (node, skipEntryRegions = false, commandFilter) => {
    const matchesCommand = expression => commandFilter && ts.isIdentifier(expression) && checker.getSymbolAtLocation(expression) === commandFilter.symbol;
    const condition = expression => {
      if (ts.isParenthesizedExpression(expression)) return condition(expression.expression);
      if (ts.isBinaryExpression(expression)) {
        if (matchesCommand(expression.left) && ts.isStringLiteral(expression.right) && expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return commandFilter.value === expression.right.text;
        const left = condition(expression.left), right = condition(expression.right);
        if (expression.operatorToken.kind === ts.SyntaxKind.BarBarToken) return left === true || right === true ? true : left === false && right === false ? false : undefined;
        if (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return left === false || right === false ? false : left === true && right === true ? true : undefined;
      }
      return undefined;
    };
    const terminates = statement => statement && (ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || ts.isBreakStatement(statement) || (ts.isBlock(statement) && terminates(statement.statements.at(-1))));
    const result = new Set();
    const walk = current => {
      if (skipEntryRegions && entryRegions.has(current)) return;
      if (commandFilter && ts.isIfStatement(current)) {
        const value = condition(current.expression);
        walk(current.expression);
        if (value !== false) walk(current.thenStatement);
        if (value !== true && current.elseStatement) walk(current.elseStatement);
        return;
      }
      if (commandFilter && ts.isSwitchStatement(current) && matchesCommand(current.expression)) {
        const clauses = current.caseBlock.clauses;
        if (clauses.some(clause => ts.isCaseClause(clause) && !ts.isStringLiteral(clause.expression))) { ts.forEachChild(current, walk); return; }
        let start = clauses.findIndex(clause => ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression) && clause.expression.text === commandFilter.value);
        if (start < 0) start = clauses.findIndex(ts.isDefaultClause);
        for (let index = start; index >= 0 && index < clauses.length; index++) {
          for (const statement of clauses[index].statements) walk(statement);
          if (terminates(clauses[index].statements.at(-1))) break;
        }
        return;
      }
      if (ts.isTypeNode(current) || ts.isImportDeclaration(current)) return;
      if (ts.isIdentifier(current) || ts.isStringLiteral(current)) {
        if (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current && (checker.getSymbolAtLocation(current)?.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) && checker.getSymbolAtLocation(current.parent.name)) {
          // The member symbol below identifies the declaration, without importing
          // unrelated members through the namespace/class container.
          ts.forEachChild(current, walk);
          return;
        }
        let symbol = checker.getSymbolAtLocation(current);
        if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        for (const declaration of symbol?.declarations ?? []) {
          const dependency = owner(declaration);
          // A local/parameter belongs to its enclosing function, not to every caller
          // of that function. In particular, case-local flags do not taint all verbs.
          let ancestor = node;
          while (ancestor && ancestor !== dependency) ancestor = ancestor.parent;
          if (dependency && !ancestor) result.add(dependency);
        }
      }
      if (ts.isCallExpression(current) && current.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = staticString(current.arguments[0]);
        if (specifier?.startsWith(".")) {
          const target = relative(root, resolve(dirname(current.getSourceFile().fileName), specifier.replace(/\.js$/u, ".ts")));
          for (const dependency of moduleNodes.get(target) ?? []) result.add(dependency);
        }
      }
      ts.forEachChild(current, walk);
    };
    walk(node);
    return result;
  };
  const edges = new Map([...nodes.keys()].map(node => [node, references(node)]));
  const seeds = new Set();
  const declarationChanges = (file, before, after, historical = false) => {
    const parse = text => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const oldSource = parse(before), newSource = parse(after);
    const declarations = source => new Map(source.statements.filter(statement => !ts.isImportDeclaration(statement)).map((statement, index) => [
      statement.name?.getText(source) ?? (ts.isVariableStatement(statement) ? `variables:${statement.declarationList.declarations.map(declaration => declaration.name.getText(source)).join(",")}` : `unsupported:${statement.kind}:${index}`), statement,
    ]));
    const oldDeclarations = declarations(oldSource), newDeclarations = declarations(newSource);
    const seedHistorical = (name, seen = new Set()) => {
      if (seen.has(name)) return;
      seen.add(name);
      const current = moduleNodes.get(file)?.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      if (current) { seeds.add(current); return; }
      const prior = newDeclarations.get(name) ?? oldDeclarations.get(name);
      const wholeModule = () => {
        for (const node of moduleNodes.get(file) ?? []) seeds.add(node);
        reasons.push(`CLI historical declaration retired: ${file} -> ${name}; whole-module coverage`);
      };
      // Private helpers can only escape through their same-file consumers. Follow
      // those historical references to surviving current declarations. Exports or
      // module-level consumers retain the conservative whole-module fallback.
      if (!prior || !ts.isFunctionDeclaration(prior) || prior.modifiers?.some(modifier =>
        modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword)) return wholeModule();
      reasons.push(`CLI historical declaration retired: ${file} -> ${name}; surviving callers and runtime import closure`);
      for (const [caller, statement] of [...oldDeclarations, ...newDeclarations]) {
        let referencesName = false;
        const walk = node => {
          if (ts.isTypeNode(node)) return;
          if (ts.isIdentifier(node) && node.text === name && node !== statement.name) referencesName = true;
          ts.forEachChild(node, walk);
        };
        walk(statement);
        if (!referencesName) continue;
        if (!ts.isFunctionDeclaration(statement) || !statement.name) wholeModule();
        else seedHistorical(caller, seen);
      }
    };
    for (const name of new Set([...oldDeclarations.keys(), ...newDeclarations.keys()])) {
      const oldNode = oldDeclarations.get(name), newNode = newDeclarations.get(name);
      if (oldNode?.getText(oldSource) === newNode?.getText(newSource)) continue;
      // Top-level initializers, exports, removed declarations and module side effects
      // cannot be narrowed safely. Types are covered by the retained typecheck.
      if (newNode && (ts.isInterfaceDeclaration(newNode) || ts.isTypeAliasDeclaration(newNode))) continue;
      if (!newNode || !ts.isFunctionDeclaration(newNode) || !newNode.name) return false;
      const current = moduleNodes.get(file)?.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      if (!current) {
        if (!historical) return false;
        seedHistorical(name);
      } else seeds.add(current);
    }
    const imports = source => source.statements.filter(ts.isImportDeclaration)
      .filter(statement => !statement.importClause?.isTypeOnly && !(ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith("node:")))
      .map(statement => statement.getText(source));
    // New external imports can execute arbitrary module initialization.
    return JSON.stringify(imports(oldSource)) === JSON.stringify(imports(newSource));
  };
  for (const file of changed.filter(file => file.startsWith("apps/cli/src/"))) {
    if (!moduleNodes.has(file)) return full("deleted or missing CLI source");
    if (!base) for (const node of moduleNodes.get(file)) seeds.add(node);
    else {
      const before = git(root, ["show", `${base}:${file}`], true);
      const after = git(root, ["show", `${head}:${file}`], true);
      const committed = git(root, ["show", `HEAD:${file}`], true);
      if (before === null || after === null || committed === null) return full("new/deleted CLI source");
      if (!declarationChanges(file, before, after, true) || !declarationChanges(file, committed, readFileSync(resolve(root, file), "utf8"))) return full("CLI module initialization or unresolved declaration changed");
    }
  }
  const affected = new Set(seeds);
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const [node, dependencies] of edges) if ([...dependencies].some(dependency => affected.has(dependency))) affected.add(node);
  }
  const selected = new Set(changed.filter(file => file.endsWith(".test.ts") && pathSet.has(file)));
  for (const file of runtimeConsumers) if (file.endsWith(".test.ts")) selected.add(file);
  for (const node of affected) if (nodes.get(node).endsWith(".test.ts")) selected.add(nodes.get(node));

  // Subprocesses do not import their entrypoint into Vitest. Derive the verb edges
  // from the actual switch, including fall-through aliases and dynamic handler imports.
  const entry = program.getSourceFile(resolve(root, "apps/cli/src/index.ts"));
  const verbs = new Map();
  const handlerCommands = new Map();
  const unfilteredHandlers = new Set();
  const captureHandler = node => {
    if (ts.isCallExpression(node) && node.arguments.some(argument => ts.isObjectLiteralExpression(argument) && argument.properties.some(property => property.name?.getText(node.getSourceFile()) === "command"))) {
      let symbol = checker.getSymbolAtLocation(node.expression);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      for (const declaration of symbol?.declarations ?? []) {
        if (!ts.isFunctionDeclaration(declaration) || !nodes.get(declaration)?.startsWith("apps/cli/src/handlers/")) continue;
        if (node.arguments.some(argument => ts.isObjectLiteralExpression(argument) && argument.properties.some(property => property.name?.getText(node.getSourceFile()) === "command" && !ts.isShorthandPropertyAssignment(property)))) unfilteredHandlers.add(declaration);
        for (const statement of declaration.body?.statements ?? []) if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
          for (const binding of statement.declarationList.declarations) if (ts.isObjectBindingPattern(binding.name) && binding.initializer?.getText(declaration.getSourceFile()) === "input") {
            const command = binding.name.elements.find(element => ts.isIdentifier(element.name) && element.name.text === "command");
            if (command) handlerCommands.set(declaration, checker.getSymbolAtLocation(command.name));
          }
        }
      }
    }
    ts.forEachChild(node, captureHandler);
  };
  const walkEntry = node => {
    if (ts.isSwitchStatement(node) && node.expression.getText(entry) === "command") {
      entryRegions.add(node);
      let names = [];
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) names.push(clause.expression.text);
        if (clause.statements.length) {
          for (const name of names) verbs.set(name, references(clause));
          names = [];
        }
      }
    }
    ts.forEachChild(node, walkEntry);
  };
  if (!entry) return full("missing CLI dispatch entrypoint");
  walkEntry(entry);
  captureHandler(entry);
  const guardNames = (expression, seen = new Set()) => {
    if (!expression || seen.has(expression)) return [];
    seen.add(expression);
    if (ts.isParenthesizedExpression(expression)) return guardNames(expression.expression, seen);
    if (ts.isBinaryExpression(expression)) {
      if (expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && /^(?:command|commandVariant|args\.command)$/u.test(expression.left.getText(entry)) && ts.isStringLiteral(expression.right)) return [expression.right.text];
      if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(expression.operatorToken.kind)) {
        const left = guardNames(expression.left, new Set(seen)), right = guardNames(expression.right, new Set(seen));
        return expression.operatorToken.kind === ts.SyntaxKind.BarBarToken && (!left.length || !right.length) ? [] : [...left, ...right];
      }
    }
    if (ts.isCallExpression(expression) && expression.expression.getText(expression.getSourceFile()) === "Object.prototype.hasOwnProperty.call" && expression.arguments.length === 2 && /^(?:command|commandVariant)$/u.test(expression.arguments[1].getText(expression.getSourceFile()))) {
      let symbol = checker.getSymbolAtLocation(expression.arguments[0]);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)) {
        const properties = declaration.initializer.properties;
        if (properties.every(property => ts.isPropertyAssignment(property) && (ts.isStringLiteral(property.name) || ts.isIdentifier(property.name)))) return properties.map(property => property.name.text);
      }
    }
    if (ts.isCallExpression(expression) && expression.arguments.some(argument => /^(?:command|commandVariant|args\.command)$/u.test(argument.getText(entry)))) {
      let symbol = checker.getSymbolAtLocation(expression.expression);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body?.statements.length === 1 && ts.isReturnStatement(declaration.body.statements[0])) {
        return guardNames(declaration.body.statements[0].expression, seen);
      }
    }
    return [];
  };
  const guards = node => {
    if (ts.isIfStatement(node)) {
      const names = guardNames(node.expression);
      if (names.length) {
        entryRegions.add(node.thenStatement);
        for (const name of names) verbs.set(name, new Set([...(verbs.get(name) ?? []), ...references(node.thenStatement)]));
      }
    }
    ts.forEachChild(node, guards);
  };
  guards(entry);
  const reachesChange = (node, verb, visited = new Set()) => {
    if (seeds.has(node)) return true;
    if (!affected.has(node) || visited.has(node)) return false;
    visited.add(node);
    const commandSymbol = unfilteredHandlers.has(node) ? undefined : handlerCommands.get(node);
    const dependencies = commandSymbol ? references(node, false, { symbol: commandSymbol, value: verb }) : edges.get(node) ?? [];
    return [...dependencies].some(dependency => reachesChange(dependency, verb, visited));
  };
  const affectedVerbs = new Set([...verbs].filter(([verb, dependencies]) => [...dependencies].some(dependency => reachesChange(dependency, verb))).map(([verb]) => verb));
  // Any affected initialization/normalization outside recognized command branches
  // is shared by subprocess callers. Guarded methods are accounted for above.
  const sharedDepends = (node, visited = new Set()) => {
    if (visited.has(node)) return false;
    visited.add(node);
    if (nodes.get(node) !== "apps/cli/src/index.ts") return affected.has(node);
    if (ts.isClassDeclaration(node)) return false;
    return [...references(node.body ?? node, true)].some(dependency => sharedDepends(dependency, visited));
  };
  const entryNodes = moduleNodes.get("apps/cli/src/index.ts") ?? [];
  const sharedRoots = entryNodes.filter(node => ts.isMethodDeclaration(node) ? node.name.getText(entry) === "run" : !ts.isClassDeclaration(node) && !ts.isFunctionDeclaration(node));
  if (!entryNodes.some(ts.isClassDeclaration)) sharedRoots.push(...entryNodes.filter(ts.isFunctionDeclaration));
  const sharedEntry = sharedRoots.some(node => sharedDepends(node));
  const heads = (expression, seen = new Set()) => {
    if (!expression || seen.has(expression)) return ["*"];
    seen.add(expression);
    if (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression) || ts.isSatisfiesExpression(expression)) return heads(expression.expression, seen);
    if (ts.isArrayLiteralExpression(expression)) {
      const first = expression.elements[0];
      if (first && ts.isSpreadElement(first)) return heads(first.expression, seen);
      if (!first || !ts.isStringLiteral(first)) return ["*"];
      const second = expression.elements[1];
      return [first.text, ...(second && ts.isStringLiteral(second) ? [`${first.text}:${second.text}`] : [])];
    }
    if (ts.isIdentifier(expression)) {
      const symbol = checker.getSymbolAtLocation(expression);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
        // Narrow only an unmodified local const argv. Computed/parameter/loop argv
        // remains wildcard coverage, so it cannot silently omit a reached verb.
        let mutable = false;
        const inspect = node => {
          if (ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === symbol) {
            const parent = node.parent;
            // An alias or unknown consumer can mutate the array before runHub.
            // A spread copies it; only the recognized subprocess helpers consume
            // the original argv directly without introducing an opaque alias.
            const directRuntimeArgument = ts.isCallExpression(parent) && parent.arguments.includes(node)
              && /^(?:runHub|runEntry|runBoth|runCli)$/u.test(parent.expression.getText(parent.getSourceFile()));
            if (node !== declaration.name && !ts.isSpreadElement(parent) && !directRuntimeArgument) mutable = true;
          }
          ts.forEachChild(node, inspect);
        };
        inspect(declaration.getSourceFile());
        if (!mutable) return heads(declaration.initializer, seen);
      }
    }
    return ["*"];
  };
  for (const file of paths.filter(file => file.endsWith(".test.ts"))) {
    const source = program.getSourceFile(resolve(root, file));
    const ownership = CLI_RUNTIME_OWNERS[file.slice("apps/cli/".length)];
    if (ownership) {
      if (sharedEntry || ownership.verbs.some(pattern => [...affectedVerbs].some(verb => pattern.endsWith(":*") ? verb.startsWith(pattern.slice(0, -1)) : verb === pattern))) selected.add(file);
      continue;
    }
    const commands = new Set();
    let hasRuntimeCall = false;
    const visited = new Set();
    const walk = node => {
      if (ts.isCallExpression(node)) {
        let symbol = checker.getSymbolAtLocation(node.expression);
        if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        if (symbol?.getName() === "runHub" || node.expression.getText(node.getSourceFile()) === "runHub") {
          hasRuntimeCall = true;
          for (const command of heads(node.arguments[0])) commands.add(command);
        } else if (/^(?:runEntry|runBoth|runCli)$/u.test(symbol?.getName() ?? node.expression.getText(node.getSourceFile()))) {
          hasRuntimeCall = true;
          const declaration = symbol?.valueDeclaration;
          const argvIndex = declaration?.parameters?.findIndex(parameter => /^(?:args|argv)$/u.test(parameter.name.getText(declaration.getSourceFile()))) ?? -1;
          for (const command of heads(node.arguments[argvIndex >= 0 ? argvIndex : 0])) commands.add(command);
        } else if (/^(?:runNode|spawn|spawnSync|execFile|execFileSync)$/u.test(node.expression.getText(node.getSourceFile()))) {
          // Literal non-CLI executables (git, fixture utilities) have no CLI edge.
          const executable = node.arguments[0];
          if (!executable || !ts.isStringLiteral(executable) || !["git", "true", "mkfifo"].includes(executable.text)) {
            hasRuntimeCall = true;
            commands.add("*");
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    const visit = node => {
      if (visited.has(node)) return;
      visited.add(node);
      // runHub's transport itself takes dynamic argv; its callers supply the verb.
      if (ts.isFunctionDeclaration(node) && /^(?:runHub|runEntry|runBoth|runCli|runNode)$/u.test(node.name?.text ?? "")) return;
      walk(node);
      for (const dependency of edges.get(node) ?? []) if (nodes.get(dependency)?.startsWith("apps/cli/test/")) visit(dependency);
    };
    for (const node of moduleNodes.get(file) ?? []) visit(node);
    if (!hasRuntimeCall) continue;
    if (sharedEntry || (commands.has("*") && affectedVerbs.size) || [...commands].some(command => affectedVerbs.has(command))) selected.add(file);
  }
  if (!selected.size && changed.some(file => file.startsWith("apps/cli/src/"))) return full("empty CLI affected-test selection");
  for (const canary of CLI_CANARIES) {
    if (!pathSet.has(`apps/cli/${canary}`)) return full("missing CLI canary");
    selected.add(`apps/cli/${canary}`);
  }
  return { full: false, reasons, importClassifications, tests: [...selected].map(file => file.slice("apps/cli/".length)).sort(), verbs: [...affectedVerbs].sort() };
}

// DATA-ONLY lane (PRLAND-0923-F17). These exact tracked paths are data, not code: no workspace
// imports, compiles or type-checks them (the web build only hashes .gitignore as a provenance
// input, apps/web/scripts/build-observation.cjs). A diff made ONLY of them (plus documentation) used to take
// FULL because they are unowned non-doc paths, and a ~34-minute pre-push gate outlived the push
// connection (exit 141). CLAUDE.md's closeout rule — commit `reports/backlog.md` alone as
// `chore(backlog): sync` — made that the common case. Such a diff now runs the guardrails,
// scripts/check-data-only-change.mjs (per-file checks) and the existing test files that READ the
// file, listed here as its consumers. Exact paths, never prefixes: a nested .gitignore, a rename
// away, or any other path is outside the lane, and a diff mixing anything outside it with a data
// file keeps taking FULL exactly as before. A data file that is deleted or not a regular file, on
// disk OR in the HEAD commit a push ships, and a missing comparison base take FULL too, as does
// a .gitignore edit that is not purely additive (a removed or edited rule, or an added `!` line).
// scripts/verify-fast.test.mjs discovers every test reading the committed .gitignore and fails
// when one is missing from its consumer list.
export const DATA_ONLY_FILES = Object.freeze({
  "reports/backlog.md": Object.freeze([]),
  ".gitignore": Object.freeze([
    Object.freeze({ program: "node", args: Object.freeze(["--test", "scripts/fleet-assets.test.mjs"]) }),
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/web", "exec", "vitest", "run", "test/gitignore-lane-home.test.ts", "--passWithNoTests=false"]) }),
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/cli", "exec", "vitest", "run", "test/fleet-program-host.test.ts", "--maxWorkers=1", "--passWithNoTests=false"]), fixtureHome: true }),
  ]),
});

// Documentation can be executable contract input too. Keep this list exact: ordinary prose still
// takes the cheap guardrail-only lane, while a document consumed by a suite runs that suite. Only
// these two documents are mapped; every other document's readers still run in FULL only.
// scripts/verify-fast.test.mjs discovers the tests that read each mapped document and fails when
// one is missing from, or stale in, its list. The suites run without a build, like the data lane's.
export const DOC_CONTENT_CONSUMERS = Object.freeze({
  "README.md": Object.freeze([
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/core", "exec", "vitest", "run", "test/db-doc-status.test.ts", "test/docs-first-run.test.ts", "test/native-tool-seed.test.ts", "--passWithNoTests=false"]) }),
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/cli", "exec", "vitest", "run", "test/cli-reference-ratchet.test.ts", "test/onboarding-doc-required-flags.test.ts", "--maxWorkers=1", "--passWithNoTests=false"]), fixtureHome: true }),
  ]),
  "docs/CLI_REFERENCE.md": Object.freeze([
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/core", "exec", "vitest", "run", "test/skill-system-prose.test.ts", "--passWithNoTests=false"]) }),
    Object.freeze({ program: "pnpm", args: Object.freeze(["--filter", "@serai/cli", "exec", "vitest", "run", "test/cli-contract-drift.test.ts", "test/cli-reference-ratchet.test.ts", "test/cli-registry-side-effects.test.ts", "test/host-command.test.ts", "--maxWorkers=1", "--passWithNoTests=false"]), fixtureHome: true }),
  ]),
});

const isDataOnlyFile = file => Object.hasOwn(DATA_ONLY_FILES, file);
const isDocContentFile = file => Object.hasOwn(DOC_CONTENT_CONSUMERS, file);
// Each distinct command once, as a fresh mutable copy of the frozen declaration.
const uniqueCommands = commands => [...new Map(commands
  .map(command => [JSON.stringify(command), { ...command, args: [...command.args] }])).values()];

export function planFastGate(files, packages, forceFull = false, options = {}) {
  const push = options.push;
  const root = options.root ?? repoRoot;
  const env = gateChildEnvironment(options.env ?? process.env);
  const commits = push ? pushedObjectIds(push.updates) : null;
  const checkoutPush = push ? pushMatchesHead(root, push.updates, env) : true;
  // Only pushed objects that differ from HEAD escalate. A deletion-only push ships no bytes:
  // it keeps the checkout plan's tier, scans no egress commit and still earns no stamp.
  const foreignObjects = Boolean(push) && commits.length > 0 && !checkoutPush;
  const plan = planFastGateUnchecked(files, packages, forceFull || foreignObjects, options);
  if (!push) return plan;
  return {
    ...plan, pushedCommits: commits, checkoutPush,
    commands: plan.commands.map(command => command.program === "node" && command.args[0] === "scripts/quality-fast.mjs"
      ? { ...command, args: [...command.args, "--committed", ...commits.flatMap(commit => ["--commit", commit])] }
      : command),
  };
}

function planFastGateUnchecked(files, packages, forceFull = false, options = {}) {
  const guardrails = { program: "node", args: ["scripts/quality-fast.mjs"] };
  if (options.push) {
    const root = options.root ?? repoRoot;
    const env = options.env ?? process.env;
    const deferral = pushFullDeferral({ root, env: gateChildEnvironment(env), push: options.push, treeState: verifyStampTreeState(root, env) });
    if (deferral) return { tier: "full-deferred", ciBacked: true, pushFullEvidence: deferral.evidence,
      packages: packages.map(pkg => pkg.name), commands: [guardrails], reason: deferral.reason };
  }
  const shared = file => /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json|scripts\/|\.github\/)/u.test(file) || /(?:^|\/)tsconfig[^/]*\.json$/u.test(file);
  const docs = file => /^(?:docs\/.*\.md|[^/]+\.md)$/u.test(file);
  const owner = file => packages.find(pkg => file.startsWith(`${pkg.path}/`));
  const dataFiles = files.filter(isDataOnlyFile);
  if (!forceFull && dataFiles.length && files.every(file => isDataOnlyFile(file) || docs(file))) {
    const escalate = reason => ({ ...planFastGateUnchecked(files, packages, true, options), reason });
    const root = options.root ?? repoRoot;
    const head = options.head || "HEAD";
    // A push ships HEAD while the checks read the working tree too; both must hold a regular file.
    const committedMode = file => git(root, ["ls-tree", "-z", head, "--", file], true)
      ?.split("\0").find(entry => entry.endsWith(`\t${file}`))?.split(" ")[0] ?? null;
    const irregular = dataFiles.find(file => {
      try { if (!lstatSync(resolve(root, file)).isFile()) return true; } catch { return true; }
      return committedMode(file) !== "100644";
    });
    if (irregular) return escalate(`data-only file ${irregular} is deleted or not a regular file (on disk or at ${head})`);
    if (typeof options.base !== "string" || !options.base) return escalate("the data-only lane needs a comparison base");
    // A .gitignore edit stays cheap only while it can ignore MORE and never less: added rules,
    // comments and blank lines. A removed or edited rule, or an added `!` negation, takes FULL.
    if (dataFiles.includes(".gitignore")) {
      const diffs = [
        git(root, [...GITIGNORE_DIFF_ARGS, options.base, head, "--", ".gitignore"], true),
        git(root, [...GITIGNORE_DIFF_ARGS, head, "--", ".gitignore"], true),
      ];
      if (diffs.includes(null)) return escalate("the .gitignore diff could not be computed");
      const violations = diffs.flatMap(gitignoreEditViolations);
      if (violations.length) return escalate(`.gitignore change is not purely additive (${violations.join("; ")})`);
    }
    // A contract document riding along with a data file keeps its own readers: adding
    // reports/backlog.md to a README edit must not be a way around them.
    const docFiles = files.filter(isDocContentFile);
    const consumers = uniqueCommands([...dataFiles.flatMap(file => DATA_ONLY_FILES[file]), ...docFiles.flatMap(file => DOC_CONTENT_CONSUMERS[file])]);
    return {
      tier: "fast", lane: "data", packages: [], dataFiles, ...(docFiles.length ? { docFiles } : {}),
      reasons: [
        `data-only change (${dataFiles.join(", ")}): guardrails, data checks and the file's own consumer tests; no build, no workspace suite`,
        ...(docFiles.length ? [`contract document change (${docFiles.join(", ")}): the suites that read it run too`] : []),
      ],
      commands: [guardrails, { program: "node", args: ["scripts/check-data-only-change.mjs", "--base", options.base, "--head", head, "--", ...dataFiles] }, ...consumers],
    };
  }
  if (!forceFull && files.length > 0 && files.every(docs)) {
    const docFiles = files.filter(isDocContentFile);
    if (docFiles.length) return {
      tier: "fast", lane: "docs", packages: [], docFiles,
      reasons: [`contract document change (${docFiles.join(", ")}): guardrails and the suites that read it; no build, no workspace suite`],
      commands: [guardrails, ...uniqueCommands(docFiles.flatMap(file => DOC_CONTENT_CONSUMERS[file]))],
    };
  }
  if (forceFull || files.some(file => file.startsWith("packages/core/") || shared(file) || (!owner(file) && !docs(file)))) {
    // `verify:prepush` runs `verify:fast --defer-full && verify:full`, and verify:full already runs
    // typecheck, build and test (a strict superset of this FULL plan). There FULL keeps only the
    // guardrail inventories; tier "full-deferred" neither reads nor writes the FULL pass stamp.
    if (options.deferFull) return { tier: "full-deferred", packages: packages.map(p => p.name), commands: [guardrails] };
    const forkCap = fullTierForkCap(options.env ?? process.env, options.parallelism ?? availableParallelism(), "verify:fast");
    return {
      tier: "full", forkCap, packages: packages.map(p => p.name),
      // Keep the root test gate intact for direct callers. FULL has already paid for quality-fast,
      // so expand only that script's remaining steps here; verify-fast.test.mjs pins this list to
      // package.json so a future root-test step cannot be omitted silently.
      commands: [
        { ...guardrails, env: forkCap.env },
        ...["typecheck", "build"].map(command => ({ program: "pnpm", args: [command], env: forkCap.env })),
        { program: "node", args: ["scripts/check-package-manager.mjs"], env: forkCap.env },
        { program: "node", args: ["scripts/run-standalone-tests.mjs"], env: forkCap.env },
        { program: "pnpm", args: ["-r", "--workspace-concurrency=1", "test"], env: forkCap.env },
      ],
    };
  }
  const affected = new Set(files.map(owner).filter(Boolean).map(pkg => pkg.name));
  // Runtime consumers can break when an exported contract changes, even if their bytes don't.
  for (let previous = -1; previous !== affected.size;) {
    previous = affected.size;
    for (const pkg of packages) if (pkg.dependencies.some(name => affected.has(name))) affected.add(pkg.name);
  }
  const selected = packages.filter(pkg => affected.has(pkg.name));
  if (selected.some(pkg => pkg.name === "@serai/cli") && files.some(file => owner(file) && owner(file).name !== "@serai/cli")) return planFastGateUnchecked(files, packages, true, options);
  const cliSelection = selected.some(pkg => pkg.name === "@serai/cli") ? selectCliTests(files, options) : null;
  if (cliSelection?.full) return { ...planFastGateUnchecked(files, packages, true, options), reason: cliSelection.reason };
  const commands = [guardrails];
  // Build each selected dependency closure once. CLI built-entry tests and declaration
  // consumers require current artifacts; source-only typechecking cannot provision them.
  if (selected.length) commands.push({ program: "pnpm", args: ["-r", ...selected.flatMap(pkg => ["--filter", `${pkg.name}...`]), "--workspace-concurrency=1", "build"] });
  for (const pkg of selected) {
    const typecheck = { program: "pnpm", args: ["--filter", pkg.name, "exec", "tsc", "--noEmit"] };
    if (pkg.name === "@serai/cli") {
      const tests = cliSelection.tests.filter(file => file !== "test/cli-bundle.test.ts");
      if (tests.length !== cliSelection.tests.length) commands.push({ program: "pnpm", args: ["--filter", pkg.name, "exec", "vitest", "run", "test/cli-bundle.test.ts", "--passWithNoTests=false"], fixtureHome: true });
      commands.push({ parallel: [typecheck, ...partitionCliTests(tests).map(selection => ({
        program: "pnpm", args: ["--filter", pkg.name, "exec", "vitest", "run", ...selection, "--maxWorkers=1", "--passWithNoTests=false"], fixtureHome: true,
      }))] });
    } else {
      // Through the package runner for its silence watchdog; executePlan switches its host lock off.
      commands.push(typecheck, { program: "pnpm", args: ["--filter", pkg.name, "test", "--", "test/", "--maxWorkers=4", "--passWithNoTests=false"] });
    }
  }
  return { tier: "fast", packages: selected.map(pkg => pkg.name), commands, ...(cliSelection ? { reasons: cliSelection.reasons } : {}) };
}

// Git exports its repository-local variables into hooks, and GIT_DIR is ABSOLUTE when the push comes
// from a linked worktree. A test fixture that runs `git init` with them inherited re-initialises the
// REAL repository: `core.bare = true` lands in the shared config and every worktree stops working
// (2026-09-18, a pre-push FULL gate run from a worktree). No gate child needs them — each one runs
// with its cwd inside the checkout and discovers the repository from there.
export const HOOK_LOCAL_GIT_ENV = Object.freeze([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_IMPLICIT_WORK_TREE"
]);

export function gateChildEnvironment(env = process.env, overrides = {}) {
  const clean = { ...env, ...overrides };
  for (const key of HOOK_LOCAL_GIT_ENV) delete clean[key];
  return clean;
}

// ---------------------------------------------------------------------------
// FULL-tier pass stamp
//
// A FULL run costs ~46 minutes. The integrator runs it, then `git push` runs the identical gate
// on the identical tree inside the SSH connection's lifetime and the push dies at exit 141 with
// nothing landed — so every real push used --no-verify. The stamp records "this exact tree
// already passed FULL on this runtime" so the hook becomes a no-op for the second run.
//
// This is a CONVENIENCE with exactly the trust level of the --no-verify flag everyone already
// has; it removes the reason to reach for that flag. It is NOT a security boundary: anyone who
// can write the stamp file can already skip the hook outright.
// ---------------------------------------------------------------------------
export const VERIFY_STAMP_DIRECTORY_NAME = "serai-verify-stamps";
export const VERIFY_STAMP_DEFAULT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
// Anything here changes what a FULL run would actually execute, so a change invalidates the stamp.
export const VERIFY_STAMP_INPUTS = Object.freeze([
  "scripts/verify-fast.mjs",
  "scripts/quality-fast.mjs",
  "scripts/gate-evidence.mjs",
  "scripts/check-egress-ratchet.mjs",
  "scripts/git-commit-snapshot.mjs",
  "package.json",
  "pnpm-lock.yaml",
]);

export function verifyStampSettings(env = process.env) {
  const enabled = String(env?.SERAI_VERIFY_STAMP ?? "").trim().toLowerCase() !== "off";
  const raw = String(env?.SERAI_VERIFY_STAMP_MAX_AGE_MS ?? "").trim();
  const parsed = raw === "" ? Number.NaN : Number(raw);
  const usable = Number.isFinite(parsed) && parsed > 0;
  return { enabled, maxAgeMs: usable ? parsed : VERIFY_STAMP_DEFAULT_MAX_AGE_MS, invalidMaxAge: raw !== "" && !usable };
}

export function verifyStampFingerprint(root = repoRoot) {
  const hash = createHash("sha256");
  for (const file of VERIFY_STAMP_INPUTS) {
    let content = null;
    try { content = readFileSync(resolve(root, file)); } catch { content = null; }
    hash.update(file).update("\0").update(content ?? Buffer.from("<missing>")).update("\0");
  }
  return hash.digest("hex");
}

// Switches that REMOVE a step from what a FULL run executes. `SERAI_SKIP_PERF` makes
// apps/cli/test/bench-hook-latency-json.test.ts skip itself; a stamp written with it set would
// otherwise certify a later run that would have executed that suite. `SERAI_FAST_BASE`/
// `SERAI_FAST_HEAD` only move the comparison range (they cannot shrink the fixed FULL plan), and
// the two SERAI_VERIFY_STAMP_* switches govern the stamp itself, so neither class belongs here.
export const VERIFY_STAMP_ENV_KEYS = Object.freeze(["SERAI_SKIP_PERF"]);

export function verifyStampEnvSwitches(env = process.env) {
  return Object.fromEntries(VERIFY_STAMP_ENV_KEYS.map(key => {
    const raw = env?.[key];
    return [key, raw === undefined || raw === null || String(raw).trim() === "" ? null : String(raw).trim()];
  }));
}

export function verifyStampExpectation(tree, { root = repoRoot, nodeVersion = process.version, platform = process.platform, arch = process.arch, env = process.env } = {}) {
  return { tree, nodeVersion, platform, arch, fingerprint: verifyStampFingerprint(root), envSwitches: verifyStampEnvSwitches(env) };
}

// `git status` reads the USER's configuration, and a stamp that trusts it is not a gate.
// `status.showUntrackedFiles=no` is a real, perf-motivated setting: with it, an untracked
// test file is simply not reported, the tree reads clean, and a stamp is written AND reused
// for a tree the suites never saw. Pin every relevant knob on the command line instead of
// inheriting it: the untracked mode (twice — config and flag), the untracked cache (which can
// be stale), and submodule ignoring (`submodule.<name>.ignore` hides submodule drift).
//
// `core.fsmonitor` is the same kind of setting: with it git asks a daemon or hook which paths
// changed and does not look at the rest, so a monitor that answers late or wrongly hides a
// modified tracked file from `git status` (and a new one, through the untracked cache it
// feeds). Every git call that decides the stamp's tree state turns both off and makes git
// examine the worktree itself; the command line outranks every configuration file.
export const STAMP_GIT_CONFIG_ARGS = Object.freeze([
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
]);
export const STATUS_CONFIG_ARGS = Object.freeze([
  "-c", "status.showUntrackedFiles=normal",
  ...STAMP_GIT_CONFIG_ARGS,
]);
export const STATUS_ARGS = Object.freeze([
  "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none",
]);

// `assume-unchanged` and `skip-worktree` cannot be forced off from the command line: they are
// index bits, and git deliberately does not look at the worktree for those paths at all. A
// modified tracked file under either bit is invisible to `git status` no matter how it is
// configured, so the ONLY sound answer is to refuse to stamp a tree carrying them. `git
// ls-files -v` prints one `<tag> <path>` per entry: a LOWER-CASE tag means assume-unchanged,
// `S` means skip-worktree (which is also how `git sparse-checkout` marks paths).
export function hiddenIndexPaths(lsFilesOutput) {
  const entries = (lsFilesOutput ?? "").split("\0").filter(Boolean);
  const hidden = [];
  for (const entry of entries) {
    const tag = entry[0];
    const path = entry.slice(2);
    if (!tag || entry[1] !== " " || !path) continue;
    if (tag === "S") hidden.push({ tag, path, reason: "skip-worktree" });
    else if (tag >= "a" && tag <= "z") hidden.push({ tag, path, reason: "assume-unchanged" });
  }
  return hidden;
}

// A stamp is keyed by the COMMITTED tree, so "clean" has to cover the worktree too: an
// uncommitted edit or an untracked (non-ignored) source/test file changes what the suites see
// while `HEAD^{tree}` stays identical.
export function verifyStampTreeState(root = repoRoot, env = process.env) {
  const clean = gateChildEnvironment(env);
  const head = git(root, [...STAMP_GIT_CONFIG_ARGS, "rev-parse", "--verify", "--end-of-options", "HEAD"], true, clean)?.trim();
  // Bind the tree to the captured OID, never a second mutable HEAD sample.
  const tree = head && git(root, [...STAMP_GIT_CONFIG_ARGS, "rev-parse", "--verify", "--end-of-options", `${head}^{tree}`], true, clean)?.trim();
  if (!tree || !head) return { tree: null, head: null, clean: false, dirty: "no HEAD commit" };
  const listed = git(root, [...STAMP_GIT_CONFIG_ARGS, "ls-files", "-v", "-z", "--full-name"], true, clean);
  if (listed === null) return { tree, head, clean: false, dirty: "git ls-files unavailable" };
  const hidden = hiddenIndexPaths(listed);
  if (hidden.length) {
    return { tree, head, clean: false, dirty: `${hidden.length} path(s) hidden from git status by ${hidden[0].reason}, first: ${hidden[0].path}` };
  }
  const status = git(root, [...STATUS_CONFIG_ARGS, ...STATUS_ARGS], true, clean);
  if (status === null) return { tree, head, clean: false, dirty: "git status unavailable" };
  const lines = status.split("\n").filter(Boolean);
  const untracked = lines.filter(line => line.startsWith("??"));
  const tracked = lines.length - untracked.length;
  if (tracked) return { tree, head, clean: false, dirty: `${tracked} uncommitted tracked change(s)` };
  if (untracked.length) return { tree, head, clean: false, dirty: `${untracked.length} untracked non-ignored file(s)` };
  const afterHead = git(root, [...STAMP_GIT_CONFIG_ARGS, "rev-parse", "--verify", "--end-of-options", "HEAD"], true, clean)?.trim();
  if (afterHead !== head) return { tree, head, clean: false, dirty: "HEAD changed while sampling tree state" };
  return { tree, head, clean: true, dirty: null };
}

// The common dir, so every linked worktree of one repository shares one set of stamps — and so
// the stamps live inside .git and can never be committed. Resolved with the hook-local git
// variables stripped: an inherited GIT_DIR would name ANOTHER repository's directory.
export function verifyStampDirectory(root = repoRoot, env = process.env) {
  const common = git(root, ["rev-parse", "--git-common-dir"], true, gateChildEnvironment(env))?.trim();
  if (!common) return null;
  return resolve(root, common, VERIFY_STAMP_DIRECTORY_NAME);
}

export function readVerifyStamp(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export function verifyStampReusable(stamp, expected, { now = Date.now(), maxAgeMs = VERIFY_STAMP_DEFAULT_MAX_AGE_MS } = {}) {
  if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return { reusable: false, reason: "no readable stamp" };
  if (stamp.tier !== "full") return { reusable: false, reason: "stamp does not record a FULL tier pass" };
  for (const key of ["tree", "nodeVersion", "platform", "arch", "fingerprint"]) {
    if (typeof stamp[key] !== "string" || !stamp[key]) return { reusable: false, reason: `stamp is missing ${key}` };
    if (stamp[key] !== expected[key]) return { reusable: false, reason: `stamp ${key} differs` };
  }
  if (!stamp.envSwitches || typeof stamp.envSwitches !== "object" || Array.isArray(stamp.envSwitches)) {
    return { reusable: false, reason: "stamp is missing envSwitches" };
  }
  for (const key of VERIFY_STAMP_ENV_KEYS) {
    if ((stamp.envSwitches[key] ?? null) !== (expected.envSwitches?.[key] ?? null)) {
      return { reusable: false, reason: `stamp ${key} differs` };
    }
  }
  const at = Date.parse(typeof stamp.at === "string" ? stamp.at : "");
  if (!Number.isFinite(at)) return { reusable: false, reason: "stamp has no usable timestamp" };
  if (now - at < 0) return { reusable: false, reason: "stamp is dated in the future" };
  if (now - at > maxAgeMs) return { reusable: false, reason: "stamp is older than the maximum age" };
  return { reusable: true, reason: "tree, runtime and gate inputs match" };
}

export function writeVerifyStamp(directory, stamp) {
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, `${stamp.tree}.json`);
  writeFileSync(path, `${JSON.stringify(stamp, null, 2)}\n`);
  return path;
}

export function pruneVerifyStamps(directory, { now = Date.now(), maxAgeMs = VERIFY_STAMP_DEFAULT_MAX_AGE_MS, keep } = {}) {
  let entries;
  try { entries = readdirSync(directory); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const path = resolve(directory, name);
    if (keep && path === keep) continue;
    const at = Date.parse(readVerifyStamp(path)?.at ?? "");
    if (Number.isFinite(at) && now - at <= maxAgeMs && now - at >= 0) continue;
    try { rmSync(path, { force: true }); removed += 1; } catch { /* a concurrent gate already pruned it */ }
  }
  return removed;
}

// Decide once, before the plan runs: reuse, write after a pass, or neither (with the reason).
export function prepareVerifyStamp(plan, { root = repoRoot, env = process.env, clock = () => Date.now() } = {}) {
  if (plan?.tier !== "full") return null;
  if (plan.checkoutPush === false) return { state: "disabled", notes: ["verify:fast: pushed commits differ from HEAD or contain no commit — no checkout FULL stamp read or written"] };
  const settings = verifyStampSettings(env);
  const notes = settings.invalidMaxAge
    ? [`verify:fast: ignoring SERAI_VERIFY_STAMP_MAX_AGE_MS=${String(env?.SERAI_VERIFY_STAMP_MAX_AGE_MS).trim()} (not a positive number of milliseconds)`]
    : [];
  if (!settings.enabled) return { state: "disabled", settings, notes: [...notes, "verify:fast: FULL pass stamp disabled (SERAI_VERIFY_STAMP=off) — neither read nor written"] };
  let directory = null;
  let tree = { tree: null, head: null, clean: false, dirty: "git unavailable" };
  try {
    directory = verifyStampDirectory(root, env);
    tree = verifyStampTreeState(root, env);
  } catch (error) {
    return { state: "unavailable", settings, notes: [...notes, `verify:fast: FULL pass stamp unavailable (${error.message})`] };
  }
  if (plan.pushedCommits && (plan.pushedCommits.length !== 1 || plan.pushedCommits[0] !== tree.head)) {
    return { state: "disabled", notes: ["verify:fast: HEAD no longer matches the pushed commit — no checkout FULL stamp read or written"] };
  }
  if (!directory || !tree.tree) return { state: "unavailable", settings, notes: [...notes, `verify:fast: FULL pass stamp unavailable (${directory ? tree.dirty : "no git common directory"})`] };
  const expected = verifyStampExpectation(tree.tree, { root, env });
  const path = resolve(directory, `${tree.tree}.json`);
  if (!tree.clean) {
    return { state: "dirty", settings, directory, path, tree: tree.tree, head: tree.head, expected, notes: [...notes, `verify:fast: dirty tree (${tree.dirty}) — the FULL pass stamp is neither read nor written`] };
  }
  const stamp = readVerifyStamp(path);
  const verdict = verifyStampReusable(stamp, expected, { now: clock(), maxAgeMs: settings.maxAgeMs });
  return {
    state: verdict.reusable ? "reuse" : "write",
    settings, directory, path, tree: tree.tree, head: tree.head, expected, stamp, reason: verdict.reason,
    notes: verdict.reusable || !stamp ? notes : [...notes, `verify:fast: existing FULL pass stamp not reused (${verdict.reason})`],
  };
}

export function recordVerifyStamp(prepared, { durationMs, forkCap = null, clock = () => Date.now() } = {}) {
  const at = new Date(clock()).toISOString();
  const path = writeVerifyStamp(prepared.directory, {
    tree: prepared.tree, head: prepared.head, tier: "full", at,
    durationMs: Number.isFinite(durationMs) ? Math.round(durationMs) : null,
    nodeVersion: prepared.expected.nodeVersion, platform: prepared.expected.platform, arch: prepared.expected.arch,
    fingerprint: prepared.expected.fingerprint, envSwitches: prepared.expected.envSwitches, forkCap,
  });
  pruneVerifyStamps(prepared.directory, { now: clock(), maxAgeMs: prepared.settings.maxAgeMs, keep: path });
  return path;
}

// Each child owns a log and (for CLI tests) a disposable HOME.
function runCommand(command, { root, timeout }) {
  const directory = mkdtempSync(resolve(tmpdir(), "serai-fast-child-"));
  const log = resolve(directory, "output.log");
  const fd = openSync(log, "w");
  // Shim tests distinguish persistent paths from OS temp paths. The HOME is still
  // an empty, disposable fixture; it must not itself classify as an ephemeral repo.
  const homeParent = resolve(homedir(), ".cache", "serai-fast-fixtures");
  if (command.fixtureHome) mkdirSync(homeParent, { recursive: true });
  const home = command.fixtureHome ? mkdtempSync(resolve(homeParent, "home-")) : undefined;
  console.log(`  log: ${log}`);
  return new Promise((resolveResult, reject) => {
    const child = spawn(command.program, command.args, {
      cwd: root, detached: process.platform !== "win32",
      env: gateCommandEnvironment(evidenceChildEnvironment(process.env, command.env ?? {}), command.fixtureHome ? { HOME: home, USERPROFILE: home } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = chunk => { writeSync(fd, chunk); process.stdout.write(chunk); };
    child.stdout.on("data", output);
    child.stderr.on("data", output);
    const kill = () => {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    const interrupted = () => kill();
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    let expired = false;
    const timer = timeout === undefined ? undefined : setTimeout(() => { expired = true; kill(); }, timeout);
    child.once("error", reject);
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      process.removeListener("SIGINT", interrupted);
      process.removeListener("SIGTERM", interrupted);
      closeSync(fd);
      if (command.fixtureHome) rmSync(home, { recursive: true, force: true });
      resolveResult(expired ? { error: new Error(`FAST deadline exceeded; child log: ${log}`) } : { status, signal });
    });
  });
}

// A sibling worktree's full package suite can hold the host-wide package-test lock
// (scripts/run-package-tests.mjs) for 30+ minutes, far past the FAST budget. Every FAST and
// data-only child therefore runs with the lock switched off; only FULL waits for it.
export const FAST_CHILD_ENV = Object.freeze({ SERAI_TEST_LOCK: "0" });

// The FAST deadline. 300 seconds is the contract for the pre-push hook and the repository's own
// runners. A slower CI runner can raise it with SERAI_FAST_BUDGET_SECONDS (POOL-CI does: on its
// runner the web closure's Next build alone takes about two minutes) so the same FAST plan
// finishes instead of failing on time; the plan, and therefore what runs, is unchanged. The
// override counts only inside GitHub Actions, so a variable left exported in a shell cannot relax
// the local or pre-push deadline.
export const FAST_DEFAULT_BUDGET_MS = 300_000;

export function fastBudgetMs(env = process.env) {
  if (env?.GITHUB_ACTIONS !== "true") return FAST_DEFAULT_BUDGET_MS;
  const raw = String(env?.SERAI_FAST_BUDGET_SECONDS ?? "").trim();
  const seconds = Number(raw);
  return raw !== "" && Number.isInteger(seconds) && seconds > 0 ? seconds * 1000 : FAST_DEFAULT_BUDGET_MS;
}

export const PUSH_EGRESS_SCOPE = "Pushed objects are verified for egress only; remaining guardrails, typecheck, build and package tests measure the checkout. Exact-candidate FULL remains required.";

export async function executePlan(plan, { root = repoRoot, run = runCommand, now = () => performance.now(), startedAt = now(), budgetMs = FAST_DEFAULT_BUDGET_MS, env = process.env, clock = () => Date.now(), log = console.log, evidence } = {}) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new Error("invalid FAST budget");
  const cheap = plan.tier === "fast" || plan.ciBacked === true;
  const deadline = cheap ? startedAt + budgetMs : Infinity;
  const remaining = () => {
    const value = deadline - now();
    if (value <= 0) throw new Error(`FAST budget exceeded (${Math.round(budgetMs / 1000)} seconds)`);
    return Number.isFinite(value) ? value : undefined;
  };
  if (plan.pushedCommits) log(`verify:fast: ${PUSH_EGRESS_SCOPE}`);
  // Run before stamp reuse: the egress claim belongs to each pushed object's own bytes
  // and baseline, even when another agent has edited the checkout or index.
  for (const commit of plan.pushedCommits ?? []) {
    const result = checkCommitEgress(root, commit, { env: gateChildEnvironment(env), timeoutMs: remaining() });
    remaining();
    log(`verify:fast: committed egress passed for ${result.commit}`);
  }
  const stamp = prepareVerifyStamp(plan, { root, env, clock });
  for (const note of stamp?.notes ?? []) log(note);
  if (stamp?.state === "reuse") {
    log(`verify:fast: FULL already passed on tree ${stamp.tree.slice(0, 12)} at ${stamp.stamp.at} (stamp) — reusing`);
    evidence?.reuse({ tree: stamp.tree, head: stamp.stamp.head, at: stamp.stamp.at, fingerprint: stamp.stamp.fingerprint });
    return { reused: true, stamp: stamp.path };
  }
  if (stamp?.state === "write") {
    log("verify:fast: no reusable FULL pass stamp for this tree. A long pre-push gate may outlive the SSH connection: if git push exits 141 after 'passed', re-run git push to reuse the stamp. To avoid that first push, run pnpm verify:fast before pushing.");
  }
  const execute = async command => {
    console.log(`> ${command.program} ${command.args.join(" ")}`);
    const stepId = `command-${plan.commands.flatMap(entry => entry.parallel ?? [entry]).indexOf(command) + 1}`;
    const evidenceEnv = evidence?.start(stepId) ?? {};
    let child = cheap ? { ...command, env: { ...(command.env ?? {}), ...FAST_CHILD_ENV } } : command;
    if (evidence) child = { ...child, env: { ...(child.env ?? {}), ...evidenceEnv } };
    if (evidence && child.args.some((arg, index) => arg === "vitest" && child.args[index - 1] === "exec" && child.args[index + 1] === "run")) {
      child = { ...child, args: testReporterArgs(child.args, evidenceEnv) };
    } else if (evidence && child.program === "node" && child.args.includes("--test")) {
      const index = child.args.indexOf("--test") + 1;
      child = { ...child, args: [...child.args.slice(0, index), ...nodeTestReporterArgs(evidenceEnv), ...child.args.slice(index)] };
    }
    let result;
    try { result = await run(child, { root, timeout: remaining(), plannedCommand: command }); }
    catch (error) { evidence?.finish(stepId, { error }); throw error; }
    evidence?.finish(stepId, result);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command.program} ${command.args.join(" ")} failed (exit ${result.status ?? result.signal ?? "unknown"})`);
    remaining();
  };
  for (const command of plan.commands) {
    if (command.parallel) {
      if (!command.parallel.length) throw new Error("empty FAST shard selection");
      const results = await Promise.allSettled(command.parallel.map(execute));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    } else await execute(command);
  }
  // Only a completed, green FULL run on a clean tree earns a stamp; every throw above skips this.
  let recorded = null;
  if (stamp?.state === "write") {
    // The state above was sampled BEFORE a run that takes ~46 minutes, during which the operator
    // or a concurrent agent can edit the tree. Verifying an edited tree and then stamping the
    // PRE-edit hash is a false pass: revert the edit and the hook skips FULL for a tree that was
    // never tested end to end. scripts/deploy.sh:480-483 already re-asserts exactly this for its
    // in-place gate; mirror it. The gate's verdict is unaffected — a pass stays a pass, it just
    // leaves no stamp.
    const after = verifyStampTreeState(root, env);
    if (after.tree !== stamp.tree) {
      log(`verify:fast: tree changed while the gate ran (${stamp.tree.slice(0, 12)} → ${after.tree ? after.tree.slice(0, 12) : "unavailable"}) — no FULL pass stamp recorded`);
    } else if (plan.pushedCommits && (plan.pushedCommits.length !== 1 || plan.pushedCommits[0] !== after.head)) {
      log("verify:fast: HEAD no longer matches the pushed commit — no FULL pass stamp recorded");
    } else if (!after.clean) {
      log(`verify:fast: tree became dirty while the gate ran (${after.dirty}) — no FULL pass stamp recorded`);
    } else {
      try {
        // `after.head`, not the pre-run head: the tree is identical by the check above, but HEAD
        // may legitimately have moved onto it (an amend, an empty commit, a branch switch).
        const path = recordVerifyStamp({ ...stamp, head: after.head }, { durationMs: now() - startedAt, forkCap: plan.forkCap?.maxForks ?? null, clock });
        recorded = path;
        log(`verify:fast: recorded the FULL pass stamp for tree ${stamp.tree.slice(0, 12)} (${path})`);
      } catch (error) {
        // A stamp is a convenience. Failing to write one never fails a gate that actually passed.
        log(`verify:fast: could not record the FULL pass stamp (${error.message})`);
      }
    }
  }
  return { reused: false, stamp: recorded };
}

export function planGateEvidence(plan, { root = repoRoot, env = process.env } = {}) {
  const declared = declaredGateTests(root, ["standalone", "package", "fast"]);
  if (plan.tier !== "full") {
    // Partial plans explicitly retain their selection. The reader never promotes them to FULL.
    const selected = new Set(plan.tests ?? []);
    declared.files = declared.files.filter(row => row.gate === "fast" || selected.has(row.file));
  }
  return createGateEvidence({ root, env, lane: "verify:fast", declared,
    metadata: { tier: plan.tier, localOnly: Boolean(plan.localOnly), fullRequired: true,
      ...(plan.pushedCommits ? { pushedEgressCommits: plan.pushedCommits, verificationScope: PUSH_EGRESS_SCOPE } : {}),
      reasons: plan.reasons ?? [], selectionCoverage: plan.selection ?? null },
    steps: plan.commands.flatMap(entry => entry.parallel ?? [entry]).map((command, index) => ({
      id: `command-${index + 1}`, required: true, program: command.program, args: command.args,
    })) });
}

// ---------------------------------------------------------------------------
// Job summary ($GITHUB_STEP_SUMMARY)
//
// Written only when the workflow opts in with SERAI_GATE_SUMMARY=1 (POOL-CI does, for the steps
// where this gate is the whole job). Without the opt-in a composite step such as verify:prepush
// (`verify:fast --defer-full && verify:full`) would publish this gate's result as the job's. Once
// opted in it is written before the run, after every step that exits 0, and with the result,
// so a cancelled or timed-out job still shows what finished. A step reads
// "passed" only when its command exited 0 (a parallel group only when every member did); the first
// other step reads "failed", or "did not finish" while the run is in progress, cancelled or timed
// out; every later step reads "not run". A full-deferred plan says in plain words that FULL
// coverage is deferred to the FULL workflow on serai-ci and that nothing beyond the guardrails ran.
// ---------------------------------------------------------------------------
export const gateCommandKey = command => JSON.stringify([command.program, ...command.args]);

export function gateSummaryPath(env = process.env) {
  return String(env?.SERAI_GATE_SUMMARY ?? "").trim() === "1" && env?.GITHUB_STEP_SUMMARY ? env.GITHUB_STEP_SUMMARY : null;
}

// The summary belongs to this gate: a child (a suite that itself runs verify:fast, for one) must
// never write it, so the gate's children run without the summary file and the opt-in.
export const GATE_SUMMARY_ENV = Object.freeze(["GITHUB_STEP_SUMMARY", "SERAI_GATE_SUMMARY"]);

export function gateCommandEnvironment(env = process.env, overrides = {}) {
  const clean = gateChildEnvironment(env, overrides);
  for (const key of GATE_SUMMARY_ENV) delete clean[key];
  return clean;
}

const SUMMARY_PATH_LIMIT = 200;
const markdownCode = value => `\`${String(value).replaceAll("`", "'")}\``;
const isTestArgument = arg => /\.test\.(?:[cm]?[jt]s|tsx)$/u.test(arg);

// Where a deferred FULL goes. The summary opt-in marks a gate that is a CI job of its own
// (POOL-CI), which leaves FULL to the FULL workflow; otherwise (verify:prepush) verify:full runs it
// next in the same command. Inside GitHub Actions a deferral is also a notice in the checks list.
export function fullDeferralLines(env = process.env, plan) {
  if (plan?.ciBacked) return [
    `verify:fast: ${plan.reason}`,
    ...(plan.pushFullEvidence !== "validated" && env?.GITHUB_ACTIONS === "true"
      ? ["::notice title=FULL deferred::FULL coverage is pending in CI on this exact SHA; this gate runs only the guardrails."] : []),
  ];
  const target = String(env?.SERAI_GATE_SUMMARY ?? "").trim() === "1" ? "the FULL workflow on serai-ci" : "verify:full";
  return [
    `verify:fast: FULL deferred to ${target} (--defer-full); guardrails only`,
    ...(env?.GITHUB_ACTIONS === "true" ? [`::notice title=FULL deferred::FULL coverage is deferred to ${target}; this gate ran only the guardrails.`] : []),
  ];
}

function gateStepLabel(command) {
  if (command.parallel) {
    // CLI FAST runs its typecheck alongside the test shards; name it rather than count it as a shard.
    const shards = command.parallel.filter(member => member.args.some(isTestArgument));
    const others = command.parallel.filter(member => !shards.includes(member));
    const text = `${shards.length} parallel test shard(s), ${shards.reduce((sum, member) => sum + member.args.filter(isTestArgument).length, 0)} test file(s)`;
    return others.length ? `${others.map(member => markdownCode([member.program, ...member.args].join(" "))).join(", ")} alongside ${text}` : text;
  }
  const tests = command.args.filter(isTestArgument).length;
  const text = tests > 3
    ? `${[command.program, ...command.args.filter(arg => !isTestArgument(arg))].join(" ")} (${tests} test files)`
    : [command.program, ...command.args].join(" ");
  return markdownCode(text.length > 160 ? `${text.slice(0, 157)}...` : text);
}

export function renderGateSummary(plan, { changed = { base: null, files: [], full: false }, outcome = null, completed = null, failed = false, reused = false } = {}) {
  const lines = ["## verify:fast gate", ""];
  if (plan.pushedCommits) lines.push(PUSH_EGRESS_SCOPE, "");
  if (plan.ciBacked && plan.pushFullEvidence === "validated") {
    lines.push(`**FULL evidence checked for this push.** ${plan.reason}. This gate runs only the guardrails; it does not run typecheck, build or package tests locally. The exact-SHA pre-push evidence planner supplied this decision.`);
  } else if (plan.ciBacked) {
    lines.push(`**FULL coverage is pending in CI.** ${plan.reason}. This gate runs only the guardrails; it does not run typecheck, build or package tests locally. No FULL evidence was queried for this candidate push. The exact SHA still requires successful FULL before landing.`);
  } else if (plan.tier === "full-deferred") {
    lines.push(`**FULL coverage is deferred to the FULL workflow on serai-ci.** This diff takes verify:fast's FULL tier (${changed.full
      ? "the comparison history is unavailable"
      : "a change under `packages/core/`, `scripts/` or `.github/`, shared configuration, an unowned path, or the CLI together with another workspace"}), and \`--defer-full\` runs only the guardrails: no typecheck, build or package test ran in this gate. \`FULL ready\` on serai-ci is the landing check.`);
  } else if (plan.tier === "full") {
    lines.push(reused ? (plan.pushedCommits ? "**FULL**: checkout pass stamp reused; pushed egress was independently checked again." : "**FULL**: this tree already passed FULL on this runtime (pass stamp reused); nothing was re-run.") : "**FULL**: the complete gate (guardrails, typecheck, build and every suite) runs in this gate.");
  } else if (plan.lane === "data") {
    lines.push(`**FAST, data-only lane**: guardrails, data checks and the data file's own consumer tests; no build and no workspace suite.${plan.docFiles?.length ? ` The suites that read ${plan.docFiles.map(markdownCode).join(", ")} ran too.` : ""}`);
  } else if (plan.lane === "docs") {
    lines.push(`**FAST, contract documents**: guardrails and the suites that read ${(plan.docFiles ?? []).map(markdownCode).join(", ")}; no build and no workspace suite. Suites that read other documentation (system-map checks, for example) run in FULL on serai-ci.`);
  } else if (plan.packages.length) {
    lines.push(`**FAST**: verify:fast selected ${plan.packages.map(markdownCode).join(", ")} (the changed packages and their dependents). Other packages are not built, typechecked or tested by this gate; FULL on serai-ci runs everything before landing.`);
  } else {
    lines.push("**FAST, documentation only**: verify:fast selects no suite for documentation, so only the guardrails ran. Suites that read documentation (onboarding, README and system-map checks, for example) run in FULL on serai-ci.");
  }
  lines.push("", `Comparison base ${changed.base ? markdownCode(String(changed.base).slice(0, 12)) : "unavailable"}, ${changed.files.length} changed path(s).`, "");
  if (outcome) lines.push(`**Result:** ${outcome}`, "");
  lines.push("### Steps", "", "| Step | Status |", "| --- | --- |");
  let stopped = false;
  for (const command of plan.commands) {
    let status = "planned";
    if (reused) status = "not run (pass stamp reused)";
    else if (completed) {
      const done = (command.parallel ?? [command]).every(member => completed.has(gateCommandKey(member)));
      if (done && !stopped) status = "passed";
      else if (!stopped) { status = failed ? "**failed**" : "did not finish (running, cancelled or timed out)"; stopped = true; }
      else status = "not run";
    }
    lines.push(`| ${gateStepLabel(command)} | ${status} |`);
  }
  for (const reason of [...(plan.reasons ?? []), ...(plan.reason ? [`FULL reason: ${plan.reason}`] : [])]) lines.push("", reason);
  lines.push("", "<details><summary>Changed paths</summary>", "", ...changed.files.slice(0, SUMMARY_PATH_LIMIT).map(file => `- ${markdownCode(file)}`));
  if (changed.files.length > SUMMARY_PATH_LIMIT) lines.push(`- ... and ${changed.files.length - SUMMARY_PATH_LIMIT} more`);
  lines.push("", "</details>");
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensurePinnedPnpm();
    const start = performance.now();
    const changed = changedFiles();
    const args = process.argv.slice(2);
    const hookIndex = args.indexOf("--pre-push");
    const push = hookIndex < 0 ? undefined : {
      remoteName: args[hookIndex + 1], remoteUrl: args[hookIndex + 2],
      updates: parsePushUpdates(readFileSync(0, "utf8")),
    };
    if (hookIndex >= 0 && (!push.remoteName || !push.remoteUrl)) throw new Error("--pre-push requires the remote name and URL from Git");
    // Explicit manual deferral remains separate from the hook's own exact-SHA verification.
    const deferFull = process.argv.slice(2).includes("--defer-full");
    const local = process.argv.slice(2).includes("--local");
    if (local && push) throw new Error("--local feedback cannot be used as a pre-push gate");
    if (local && (!process.env.SERAI_FAST_BASE || changed.full)) throw new Error("local FAST requires an explicit, available SERAI_FAST_BASE before selecting affected tests");
    const plan = local ? planLocalFastGate(changed.files, workspacePackages(), { root: repoRoot })
      : planFastGate(changed.files, workspacePackages(), changed.full, { base: changed.base, head: process.env.SERAI_FAST_HEAD || "HEAD", push, deferFull });
    if (plan.localOnly) console.log("verify:fast: LOCAL feedback only — the exact candidate still requires FULL ready on the runner");
    console.log(`verify:fast: ${plan.tier.toUpperCase()} (${changed.files.length} changed paths; base ${changed.base ?? "unavailable"}); packages: ${plan.packages.join(", ") || "none"}`);
    if (plan.tier === "full-deferred") for (const line of fullDeferralLines(process.env, plan)) console.log(line);
    if (plan.forkCap) {
      for (const warning of plan.forkCap.warnings) console.log(warning);
      console.log(describeForkCap(plan.forkCap, "verify:fast"));
    }
    for (const reason of plan.reasons ?? []) console.log(`verify:fast: ${reason}`);
    if (plan.reason) console.log(`verify:fast: FULL reason: ${plan.reason}`);
    const budgetMs = fastBudgetMs();
    if (plan.tier === "fast" && budgetMs !== FAST_DEFAULT_BUDGET_MS) console.log(`verify:fast: FAST deadline ${budgetMs / 1000}s (SERAI_FAST_BUDGET_SECONDS)`);
    const completed = new Set();
    const running = "running (if this line remains, the job was cancelled or timed out before finishing)";
    const summaryPath = gateSummaryPath();
    const summary = (outcome, extra = {}) => {
      if (!summaryPath) return;
      try { writeFileSync(summaryPath, renderGateSummary(plan, { changed, outcome, completed, ...extra })); }
      catch (error) { console.log(`verify:fast: could not write the job summary (${error.message})`); }
    };
    const run = async (command, options) => {
      const result = await runCommand(command, options);
      if (!result.error && result.status === 0) { completed.add(gateCommandKey(options.plannedCommand ?? command)); summary(running); }
      return result;
    };
    summary(running);
    const evidence = planGateEvidence(plan);
    console.log(`Gate evidence: ${evidence.path}`);
    let outcome;
    try {
      outcome = await executePlan(plan, { startedAt: start, budgetMs, run, evidence });
    } catch (error) {
      summary(`failed after ${((performance.now() - start) / 1000).toFixed(0)}s: ${error instanceof Error ? error.message : String(error)}`, { failed: true });
      throw error;
    } finally {
      const result = evidence.complete();
      console.log(JSON.stringify({ name: "gate-evidence", path: evidence.path, status: result.status,
        exactCandidateComplete: result.exactCandidateComplete, landingReady: false }));
    }
    summary(`passed in ${((performance.now() - start) / 1000).toFixed(0)}s`, { reused: Boolean(outcome?.reused) });
    console.log(`verify:fast: passed in ${((performance.now() - start) / 1000).toFixed(2)}s${outcome?.reused ? " (reused FULL pass stamp)" : ""}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
