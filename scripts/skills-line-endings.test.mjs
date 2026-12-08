// The tracked agent skills are LF in the repository and are checked out LF on every platform
// (.gitattributes: `.agents/skills/** text=auto eol=lf`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checkoutRoot = fileURLToPath(new URL("..", import.meta.url));
const HOOK_LOCAL_GIT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_IMPLICIT_WORK_TREE"];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !HOOK_LOCAL_GIT.includes(key)));

function git(args, input) {
  const result = spawnSync("git", args, { cwd: checkoutRoot, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, `git ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}
const nul = text => text.split("\0").filter(Boolean);
const skillFiles = nul(git(["ls-files", "-z", "--", ".agents/skills"]));

// `git ls-files --eol` prints `i/<index> w/<worktree> attr/<attributes> \t<path>`.
function parseEol(text) {
  return nul(text).map(record => {
    const [info, path] = record.split("\t");
    const [index, worktree] = info.trim().split(/\s+/u);
    return { path, index: index.replace(/^i\//u, ""), worktree: worktree.replace(/^w\//u, "") };
  });
}

test("the eol parser reads git's record shape", () => {
  assert.deepEqual(parseEol("i/lf    w/lf    attr/text=auto eol=lf \t.agents/skills/a/SKILL.md\0i/crlf  w/mixed attr/                 \tb c.md\0"), [
    { path: ".agents/skills/a/SKILL.md", index: "lf", worktree: "lf" },
    { path: "b c.md", index: "crlf", worktree: "mixed" },
  ]);
  assert.deepEqual(parseEol(""), []);
});

test("every tracked skill file resolves to LF checkout, whatever rule comes later in .gitattributes", () => {
  assert.ok(skillFiles.length >= 20, `expected the tracked skills, found ${skillFiles.length} files`);
  assert.ok(skillFiles.some(file => file.endsWith("/SKILL.md")));
  const attributes = nul(git(["check-attr", "-z", "--stdin", "text", "eol"], skillFiles.join("\0") + "\0"));
  assert.equal(attributes.length, skillFiles.length * 2 * 3, "one path/attribute/value triple per file and attribute");
  const resolved = new Map(skillFiles.map(file => [file, {}]));
  for (let index = 0; index < attributes.length; index += 3) resolved.get(attributes[index])[attributes[index + 1]] = attributes[index + 2];
  for (const [file, attrs] of resolved) {
    assert.equal(attrs.eol, "lf", `${file} is not pinned to LF`);
    // `auto` (content detection) or `set`; `unset` would switch conversion off and `unspecified` leaves it to core.autocrlf.
    assert.ok(attrs.text === "auto" || attrs.text === "set", `${file} has text=${attrs.text}`);
  }
  // A path outside the skills tree is not swept up by the rule.
  const outside = nul(git(["check-attr", "-z", "eol", "--", ".agents/README.md", "docs/ARCHITECTURE.md"]));
  assert.deepEqual([outside[2], outside[5]], ["unspecified", "unspecified"]);
});

test("no tracked skill file carries a carriage return, in the repository or in this checkout", () => {
  const records = parseEol(git(["ls-files", "-z", "--eol", "--", ".agents/skills"]));
  assert.equal(records.length, skillFiles.length);
  for (const { path, index, worktree } of records) {
    // `none` is an empty file and `-text` a binary one; neither has line endings to convert.
    assert.ok(["lf", "none", "-text"].includes(index), `${path} is stored as ${index}`);
    assert.ok(["lf", "none", "-text"].includes(worktree), `${path} is checked out as ${worktree}`);
    if (index === "-text") continue;
    assert.ok(!readFileSync(join(checkoutRoot, path)).includes(0x0d), `${path} contains a carriage return`);
  }
});

test("the rule is stated once, with content detection so a binary skill asset is never rewritten", () => {
  const lines = readFileSync(join(checkoutRoot, ".gitattributes"), "utf8").split("\n").filter(line => line.startsWith(".agents/"));
  assert.deepEqual(lines, [".agents/skills/** text=auto eol=lf"]);
});

// #259: a hashbang module that a vitest suite imports must check out LF, or Vite 6's /^#!.*\n/
// misses the shebang on a CRLF checkout and the suite fails to collect (.gitattributes, Vite note).
test("every tracked hashbang module under apps/ and packages/ resolves to LF checkout", () => {
  const modules = nul(git(["ls-files", "-z", "--", "apps", "packages"]))
    .filter(file => /\.(?:mjs|cjs|js)$/u.test(file))
    .filter(file => readFileSync(join(checkoutRoot, file)).subarray(0, 2).toString("latin1") === "#!");
  assert.ok(modules.includes("apps/cli/bin/dev-hook.mjs"), `expected the dev launcher, found ${modules.join(", ")}`);
  const attributes = nul(git(["check-attr", "-z", "--stdin", "text", "eol"], modules.join("\0") + "\0"));
  assert.equal(attributes.length, modules.length * 2 * 3, "one path/attribute/value triple per file and attribute");
  const resolved = new Map(modules.map(file => [file, {}]));
  for (let index = 0; index < attributes.length; index += 3) resolved.get(attributes[index])[attributes[index + 1]] = attributes[index + 2];
  for (const [file, attrs] of resolved) {
    assert.equal(attrs.eol, "lf", `${file} is not pinned to LF`);
    assert.ok(attrs.text === "auto" || attrs.text === "set", `${file} has text=${attrs.text}`);
  }
});
