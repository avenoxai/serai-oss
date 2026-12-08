// Execute the browser's real callback initializers with explicit doubles. This seam works
// before and after extraction without copying the old implementation into a fixture.
import { readFileSync } from "node:fs";
import * as React from "react";
import { FileText, FolderClosed, Star } from "lucide-react";
import ts from "typescript";
import { cn } from "../lib/utils";
import type { DocumentDetail } from "../lib/dao/documents";

const source = readFileSync(new URL("../app/app/documents/documents-browser.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("documents-browser.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function initializer(name: string) {
  let found: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!found) throw new Error(`Missing browser callback: ${name}`);
  return found.getText(ast);
}

export function browserCallback<T>(name: string, bindings: Record<string, unknown>): T {
  const code = ts.transpileModule(`const callable = (${initializer(name)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
  }).outputText;
  const context = { useCallback: (callback: unknown) => callback, ...bindings };
  return new Function(...Object.keys(context), `${code}\nreturn callable;`)(...Object.values(context)) as T;
}

export function browserSelectionEffect(bindings: Record<string, unknown>) {
  return browserEffect("[selectedId, reloadKey, loadDetail]", bindings);
}

export function browserEffect(dependencies: string, bindings: Record<string, unknown>) {
  let found: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect"
      && node.arguments[1]?.getText(ast) === dependencies) found = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!found) throw new Error(`Missing browser effect: ${dependencies}`);
  const code = ts.transpileModule(`const effect = (${found.getText(ast)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  return new Function(...Object.keys(bindings), `${code}\nreturn effect;`)(...Object.values(bindings)) as () => (() => void) | undefined;
}

export async function browserBindings(cache: Map<string, unknown> = new Map()) {
  const detailModule = "../app/app/documents/document-detail-controller";
  const writeModule = "../app/app/documents/document-write-controller";
  const detailController = source.includes('from "./document-detail-controller"')
    ? (await import(detailModule)).createDocumentDetailController({ cache: cache as Map<string, DocumentDetail> })
    : undefined;
  const writeController = source.includes('from "./document-write-controller"')
    ? (await import(writeModule)).createDocumentWriteController()
    : undefined;
  return { detailCacheRef: { current: cache }, DETAIL_CACHE_MAX: 50, detailController, writeController };
}

type BrowserTree = React.MemoExoticComponent<(props: {
  nodes: import("@serai/core").DocumentTreeNode[]; selectedId?: string;
  pinned: ReadonlySet<string>; onSelect: (id: string) => void;
}) => React.ReactElement>;

export async function browserTree(): Promise<BrowserTree> {
  if (source.includes('from "./document-tree-view"')) {
    const treeModule = "../app/app/documents/document-tree-view";
    return (await import(treeModule)).DocumentTreeView as BrowserTree;
  }
  const code = ts.transpileModule(`const TreeNodes = (${initializer("TreeNodes")});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React }
  }).outputText;
  return new Function("React", "memo", "FileText", "FolderClosed", "Star", "cn", `${code}\nreturn TreeNodes;`)(
    React, React.memo, FileText, FolderClosed, Star, cn
  ) as BrowserTree;
}
