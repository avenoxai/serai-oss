import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import ts from "typescript";

export interface RuntimeImportEdge {
  file: string;
  specifier: string;
  resolved?: string;
  dynamic: boolean;
}

export interface RuntimeImportGraph {
  modules: string[];
  external: string[];
  deferred: RuntimeImportEdge[];
  edges: RuntimeImportEdge[];
}

/** Resolve emitted .js specifiers against a source tree without executing its modules. */
function resolveLocalModule(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".") && !isAbsolute(specifier)) return undefined;
  const path = resolve(dirname(file), specifier);
  const candidates = /\.js$/.test(path)
    ? [path.replace(/\.js$/, ".ts"), path]
    : /\.mjs$/.test(path)
      ? [path.replace(/\.mjs$/, ".mts"), path]
      : [path, `${path}.ts`, `${path}.js`, resolve(path, "index.ts")];
  const resolved = candidates.find((candidate) => existsSync(candidate));
  if (!resolved) throw new Error(`Unresolved runtime import ${specifier} from ${file}`);
  return resolved;
}

/**
 * Follow every static value import/re-export. Type-only edges are erased at runtime;
 * literal dynamic imports and require calls are recorded, never counted as eager.
 * Computed loaders remain visible as <computed>, so a passive contract cannot hide one.
 */
export function walkRuntimeImports(entryPath: string): RuntimeImportGraph {
  const visited = new Set<string>();
  const external = new Set<string>();
  const edges: RuntimeImportEdge[] = [];
  const visit = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const add = (specifier: string, dynamic: boolean): void => {
      const resolved = specifier === "<computed>" ? undefined : resolveLocalModule(file, specifier);
      edges.push({ file, specifier, resolved, dynamic });
      if (!dynamic) {
        if (resolved) visit(resolved);
        else external.add(specifier);
      }
    };
    const inspect = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const onlyNamedTypes = !clause?.name && bindings && ts.isNamedImports(bindings)
          && bindings.elements.length > 0 && bindings.elements.every((item) => item.isTypeOnly);
        if (!clause?.isTypeOnly && !onlyNamedTypes) add(node.moduleSpecifier.text, false);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const onlyNamedTypes = node.exportClause && ts.isNamedExports(node.exportClause)
          && node.exportClause.elements.length > 0 && node.exportClause.elements.every((item) => item.isTypeOnly);
        if (!node.isTypeOnly && !onlyNamedTypes) add(node.moduleSpecifier.text, false);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
        const argument = node.arguments[0];
        add(argument && ts.isStringLiteralLike(argument) ? argument.text : "<computed>", true);
      } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly
          && ts.isExternalModuleReference(node.moduleReference)) {
        const expression = node.moduleReference.expression;
        if (expression && ts.isStringLiteral(expression)) add(expression.text, false);
      }
      ts.forEachChild(node, inspect);
    };
    inspect(source);
  };
  visit(resolve(entryPath));
  return {
    modules: [...visited].sort(),
    external: [...external].sort(),
    deferred: edges.filter((edge) => edge.dynamic),
    edges
  };
}
