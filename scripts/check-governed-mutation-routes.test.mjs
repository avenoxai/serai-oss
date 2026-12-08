import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, test } from "node:test";
import { repoRelativePath } from "./quality-inventory-lib.mjs";

function inventory(t, source) {
  const root = mkdtempSync(join(tmpdir(), "serai-governance-getter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "apps/cli/src", "apps/mcp-server/src", "apps/web/app/api", "apps/web/lib"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of ["check-governed-mutation-routes.mjs", "quality-inventory-lib.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), join(root, "scripts", file));
  }
  writeFileSync(join(root, "apps/mcp-server/src/server-context.ts"), source);
  return JSON.parse(execFileSync(process.execPath, [
    join(root, "scripts/check-governed-mutation-routes.mjs"), "--json", "--no-check"
  ], { cwd: root, encoding: "utf8" }));
}

test("counts getter-shaped runtime store mutations with their source location", (t) => {
  const result = inventory(t, "// fixture\ngetRuntimeStore().appendBenchTraces(records);\n");
  assert.equal(result.summary.total, 1);
  assert.equal(result.summary.byClassification["mcp-server-context-primitive"], 1);
  assert.equal(result.summary.unknown, 0);
  assert.equal(result.items[0].method, "appendBenchTraces");
  assert.equal(result.items[0].file, "apps/mcp-server/src/server-context.ts");
  assert.equal(result.items[0].line, 2);
});

test("counts sibling extras accessors and whitespace without counting getter reads", (t) => {
  const result = inventory(t, [
    "getRuntimeStoreExtras().appendExample(records);",
    "getRuntimeStore ( ).setExample(value);",
    "getRuntimeStore().snapshot();",
    "getRuntimeStoreExtras().getContext(scope);",
    "unrelatedGetter().appendExample(records);"
  ].join("\n"));
  assert.equal(result.summary.total, 2);
  assert.deepEqual(result.items.map((item) => item.method), ["appendExample", "setExample"]);
});

test("preserves legacy receiver inventory without double counting auth.store", (t) => {
  const result = inventory(t, [
    "store.appendExample(records);",
    "runtimeStore.setExample(value);",
    "auth.store.createExample(input);",
    "store.snapshot();"
  ].join("\n"));
  assert.equal(result.summary.total, 3);
  assert.deepEqual(result.items.map((item) => item.method), ["appendExample", "setExample", "createExample"]);
});


describe("repoRelativePath", () => {
  for (const [name, pathApi, root, file] of [
    ["Windows drive", win32, String.raw`C:\Serai Project`, String.raw`C:\Serai Project\apps\cli\src\index.ts`],
    ["Windows UNC", win32, String.raw`\\host\share\serai`, String.raw`\\host\share\serai\apps\cli\src\index.ts`],
    ["POSIX", posix, "/repo/Serai Project", "/repo/Serai Project/apps/cli/src/index.ts"]
  ]) {
    test(`${name} paths retain the governance classifier's repository identity`, () => {
      assert.equal(repoRelativePath(root, file, pathApi), "apps/cli/src/index.ts");
      assert.equal(repoRelativePath(root, root, pathApi), "");
    });
  }
  test("POSIX filenames containing a backslash are preserved", () => {
    assert.equal(repoRelativePath("/repo", String.raw`/repo/a\b.ts`, posix), String.raw`a\b.ts`);
  });
});
