import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// A small expression grammar, never an evaluator of repository code. A name is usable only
// when this file declares it once. Shadowing and computed branches lose precision instead of
// supplying false dependency evidence. In particular, an unknown template hole can contain
// parent segments, so its literal prefix never proves a bounded directory dependency.
export function localPathExpressions(ts, source) {
  const declarations = new Map();
  const add = (name, node) => {
    if (!name || !ts.isIdentifier(name)) return;
    if (!declarations.has(name.text)) declarations.set(name.text, []);
    declarations.get(name.text).push(node);
  };
  const collect = node => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) || ts.isImportEqualsDeclaration(node) || ts.isBindingElement(node)) add(node.name, node);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const declaration = name => declarations.get(name)?.length === 1 ? declarations.get(name)[0] : undefined;
  const memberName = node => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : "*";
  const transparentExpression = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node);
  const moduleOf = (node, seen = new Set()) => {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (transparentExpression(node)) return moduleOf(node.expression, seen);
    if (ts.isIdentifier(node)) {
      const own = declaration(node.text);
      if (own && (ts.isNamespaceImport(own) || ts.isImportClause(own))) {
        const module = ts.isNamespaceImport(own) ? own.parent.parent.moduleSpecifier : own.parent.moduleSpecifier;
        return module.text.replace(/^node:/u, "");
      }
      if (own && ts.isImportEqualsDeclaration(own) && ts.isExternalModuleReference(own.moduleReference)
        && ts.isStringLiteralLike(own.moduleReference.expression)) return own.moduleReference.expression.text.replace(/^node:/u, "");
      // fs.promises is a module namespace whether imported, accessed or destructured.
      // Preserve that identity through aliases so readFile is classified like fs/promises.
      if (own && ts.isImportSpecifier(own) && (own.propertyName ?? own.name).text === "promises"
        && own.parent.parent.parent.moduleSpecifier.text.replace(/^node:/u, "") === "fs") return "fs/promises";
      if (own && ts.isBindingElement(own) && (own.propertyName ?? own.name).text === "promises"
        && ts.isVariableDeclaration(own.parent.parent) && ts.isVariableDeclarationList(own.parent.parent.parent)
        && (own.parent.parent.parent.flags & ts.NodeFlags.Const)
        && moduleOf(own.parent.parent.initializer, seen) === "fs") return "fs/promises";
      return moduleOf(constant(node), seen);
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && memberName(node) === "promises" && moduleOf(node.expression, seen) === "fs") return "fs/promises";
    if (ts.isCallExpression(node) && requireCall(node.expression) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      let loader = node.expression;
      while (transparentExpression(loader)) loader = loader.expression;
      if (ts.isIdentifier(loader) && (declarations.get(loader.text)?.length ?? 0) > 1) return undefined;
      return node.arguments[0].text.replace(/^node:/u, "");
    }
    return undefined;
  };
  const builtin = (node, seen = new Set()) => {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (transparentExpression(node)) return builtin(node.expression, seen);
    if (ts.isIdentifier(node)) {
      const own = declaration(node.text);
      if (own && ts.isImportSpecifier(own)) return `${own.parent.parent.parent.moduleSpecifier.text.replace(/^node:/u, "")}:${(own.propertyName ?? own.name).text}`;
      if (own && ts.isBindingElement(own) && ts.isVariableDeclaration(own.parent.parent)
        && ts.isVariableDeclarationList(own.parent.parent.parent) && (own.parent.parent.parent.flags & ts.NodeFlags.Const)) {
        const module = moduleOf(own.parent.parent.initializer);
        if (module) return `${module}:${(own.propertyName ?? own.name).text ?? "*"}`;
      }
      const value = constant(node);
      if (value && (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))) return builtin(value, seen);
      if (own && ts.isVariableDeclaration(own) && own.initializer && ts.isCallExpression(own.initializer)
        && builtin(own.initializer.expression, new Set(seen)) === "util:promisify") return builtin(own.initializer.arguments[0], seen);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const module = moduleOf(node.expression);
      if (module) return `${module}:${memberName(node)}`;
    }
    return undefined;
  };
  const constant = node => {
    const own = ts.isIdentifier(node) ? declaration(node.text) : undefined;
    return own && ts.isVariableDeclaration(own) && ts.isVariableDeclarationList(own.parent)
      && (own.parent.flags & ts.NodeFlags.Const) ? own.initializer : undefined;
  };
  const mutablePath = (node, seen = new Set()) => {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return mutablePath(node.expression, seen);
    if (ts.isIdentifier(node)) return mutablePath(constant(node), seen);
    if (ts.isConditionalExpression(node)) return mutablePath(node.whenTrue, new Set(seen)) || mutablePath(node.whenFalse, seen);
    return ts.isNewExpression(node) || ts.isCallExpression(node) && builtin(node.expression) === "url:pathToFileURL";
  };
  const values = (node, seen = new Set()) => {
    if (!node || seen.has(node) || seen.size > 32) return undefined;
    seen.add(node);
    const recur = value => values(value, new Set(seen));
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)) return recur(node.expression);
    if (ts.isIdentifier(node)) {
      if (!declarations.has(node.text) && node.text === "__dirname") return [dirname(source.fileName)];
      if (!declarations.has(node.text) && node.text === "__filename") return [source.fileName];
      const value = constant(node);
      // const binds an object identity, not its pathname. Any alias can mutate a URL between
      // initialization and use. Inline URLs and string snapshots are the supported grammar.
      return mutablePath(value) ? undefined : recur(value);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.getText(source) === "import.meta.url") return [pathToFileURL(source.fileName).href];
      if (node.name.text === "href") return recur(node.expression);
    }
    if (ts.isConditionalExpression(node)) {
      const yes = recur(node.whenTrue), no = recur(node.whenFalse);
      return yes && no ? [...new Set([...yes, ...no])] : undefined;
    }
    const combine = (left, right, operation) => left && right && left.length * right.length <= 64
      ? left.flatMap(a => right.map(b => operation(a, b))) : undefined;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return combine(recur(node.left), recur(node.right), (a, b) => a + b);
    if (ts.isTemplateExpression(node)) {
      let result = [node.head.text];
      for (const span of node.templateSpans) result = combine(result, recur(span.expression), (a, b) => a + b + span.literal.text);
      return result;
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL"
      && !declarations.has("URL") && node.arguments?.length === 2) {
      try { return combine(recur(node.arguments[0]), recur(node.arguments[1]), (value, base) => new URL(value, base).href); } catch { return undefined; }
    }
    if (!ts.isCallExpression(node)) return undefined;
    const operation = builtin(node.expression);
    try {
      if (operation === "url:fileURLToPath") return recur(node.arguments[0])?.map(value => fileURLToPath(value));
      if (operation === "url:pathToFileURL") {
        const paths = recur(node.arguments[0]);
        return paths?.every(isAbsolute) ? paths.map(value => pathToFileURL(value).href) : undefined;
      }
      if (operation === "path:dirname") return recur(node.arguments[0])?.map(dirname);
      if (operation === "path:join" || operation === "path:resolve") {
        let parts = [[]];
        for (const argument of node.arguments) {
          const next = recur(argument);
          if (!next || parts.length * next.length > 64) return undefined;
          parts = parts.flatMap(prefix => next.map(value => [...prefix, value]));
        }
        // Never interpret resolve("relative") against the selector process's cwd.
        if (!parts.every(items => items.some(isAbsolute))) return undefined;
        return parts.map(items => operation === "path:join" ? join(...items) : resolve(...items));
      }
    } catch { return undefined; }
    return undefined;
  };
  const requireCall = node => {
    if (transparentExpression(node)) return requireCall(node.expression);
    if (!ts.isIdentifier(node)) return false;
    if (node.text === "require" && !declarations.has("require")) return true;
    // A parameter may shadow a createRequire loader at a call site. We cannot resolve
    // which binding executes without evaluating the program, but dropping the possible
    // loader would also drop its filesystem consumer. Treat every matching declaration
    // as a potential loader; the ambiguous call is reported as computed evidence below.
    return (declarations.get(node.text) ?? []).some(own => ts.isVariableDeclaration(own)
      && own.initializer && ts.isCallExpression(own.initializer)
      && builtin(own.initializer.expression) === "module:createRequire");
  };
  const possibleBuiltins = (node, seen = new Set()) => {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    if (transparentExpression(node)) return possibleBuiltins(node.expression, seen);
    if (ts.isIdentifier(node)) {
      if (node.text === "process" && !declarations.has("process")) return ["process:*"];
      return (declarations.get(node.text) ?? []).flatMap(own => {
        if (ts.isImportSpecifier(own)) return [`${own.parent.parent.parent.moduleSpecifier.text.replace(/^node:/u, "")}:${(own.propertyName ?? own.name).text}`];
        if (ts.isNamespaceImport(own) || ts.isImportClause(own)) {
          const module = ts.isNamespaceImport(own) ? own.parent.parent.moduleSpecifier : own.parent.moduleSpecifier;
          return [`${module.text.replace(/^node:/u, "")}:*`];
        }
        if (ts.isVariableDeclaration(own) && own.initializer) return possibleBuiltins(own.initializer, new Set(seen));
        if (ts.isBindingElement(own) && ts.isVariableDeclaration(own.parent.parent)) {
          const member = (own.propertyName ?? own.name).text;
          return possibleBuiltins(own.parent.parent.initializer, new Set(seen)).map(operation => {
            const [module] = operation.split(":");
            return module === "fs" && member === "promises" ? "fs/promises:*" : `${module}:${member}`;
          });
        }
        return [];
      });
    }
    if (ts.isCallExpression(node) && requireCall(node.expression) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      return [`${node.arguments[0].text.replace(/^node:/u, "")}:*`];
    }
    if (ts.isCallExpression(node)
      && possibleBuiltins(node.expression, new Set(seen)).includes("util:promisify")
      && node.arguments[0]) return possibleBuiltins(node.arguments[0], new Set(seen));
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const globalProcess = ts.isIdentifier(node.expression) && node.expression.text === "globalThis"
        && !declarations.has("globalThis") && memberName(node) === "process" ? ["process:*"] : [];
      const direct = ts.isIdentifier(node.expression) ? (declarations.get(node.expression.text) ?? [])
        .filter(own => ts.isNamespaceImport(own) || ts.isImportClause(own))
        .map(own => `${(ts.isNamespaceImport(own) ? own.parent.parent.moduleSpecifier : own.parent.moduleSpecifier).text.replace(/^node:/u, "")}:${memberName(node)}`) : [];
      // A shadowed fs or named promises import cannot provide a precise dependency, but
      // its nested read must still surface as uncertainty rather than disappearing.
      return [...globalProcess, ...direct, ...possibleBuiltins(node.expression, new Set(seen)).flatMap(operation => {
        const [module] = operation.split(":");
        if (module === "fs" && memberName(node) === "promises") return ["fs/promises:*"];
        return module === "fs/promises" ? [`fs/promises:${memberName(node)}`] : [`${module}:${memberName(node)}`];
      })];
    }
    return [];
  };
  // Completeness is deliberately a separate, fail-closed question from the precise
  // resolver above. The resolver may prove useful edges, but a construct with runtime
  // loading/filesystem authority is not safe to omit merely because one call happened
  // to be understood. Keeping this inventory syntax-based makes additions conservative:
  // an unfamiliar spelling widens selection instead of silently losing a consumer.
  const closureIssues = () => {
    const issues = new Set();
    const sensitiveModule = specifier => {
      const name = specifier.replace(/^node:/u, "");
      if (name === "fs" || name === "fs/promises") issues.add("unresolved-filesystem-access");
      else if (name === "module") issues.add("unresolved-code-loader");
      else if (name === "child_process") issues.add("subprocess-dispatch");
    };
    const walk = node => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
        && ts.isStringLiteralLike(node.moduleSpecifier)) sensitiveModule(node.moduleSpecifier.text);
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
        && ts.isStringLiteralLike(node.moduleReference.expression)) sensitiveModule(node.moduleReference.expression.text);
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          if (node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) sensitiveModule(node.arguments[0].text);
          else issues.add("unresolved-code-loader");
        }
        const processOperations = possibleBuiltins(node.expression);
        if (processOperations.some(operation => operation === "process:binding" || operation === "process:getBuiltinModule")) {
          // Both APIs can mint filesystem authority from runtime input. A non-literal
          // argument loses module precision, not the obligation to retain the reader.
          issues.add("unresolved-filesystem-access");
          if (node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) sensitiveModule(node.arguments[0].text);
        }
        if (readerLikeRequire(node.expression) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) sensitiveModule(node.arguments[0].text);
      }
      if (ts.isIdentifier(node) && node.text === "require") {
        const parent = node.parent;
        const directLiteralCall = ts.isCallExpression(parent) && parent.expression === node && parent.arguments[0] && ts.isStringLiteralLike(parent.arguments[0]);
        if (!directLiteralCall) issues.add("unresolved-code-loader");
      }
      if (ts.isIdentifier(node) && node.text === "createRequire") issues.add("unresolved-code-loader");
      if (ts.isIdentifier(node) && node.text === "fs") issues.add("unresolved-filesystem-access");
      ts.forEachChild(node, walk);
    };
    const readerLikeRequire = node => {
      while (transparentExpression(node)) node = node.expression;
      return ts.isIdentifier(node) && (node.text === "require" || requireCall(node));
    };
    walk(source);
    return [...issues];
  };
  return { values, builtin, possibleBuiltins, requireCall, constant, closureIssues };
}
