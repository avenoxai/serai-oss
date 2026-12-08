import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AUTHORITIES,
  CLASSIFICATIONS,
  DEFAULT_OUT,
  REPO_ROOT,
  buildIndex,
  classifyPath,
  collectEntries,
  escapeCell,
  extensionOf,
  formatBytes,
  groupOf,
  parseArgs,
  renderCommand,
  renderMarkdown,
  summarize,
  truncate
} from "./reports-index.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "reports-index.mjs");

/** Files written into every fixture tree, with their expected classification. */
const FIXTURE = [
  ["backlog.md", "# Backlog\n\n- item\n", "authority"],
  ["reviews.md", "# Reviews\n", "authority"],
  ["feature-tracker.xlsx", "not-really-xlsx", "authority"],
  ["COMPACT_REPORTS.md", "# Compact reports\n", "report"],
  ["plain-report-2026-01-01.md", "# Plain report\n\nbody\n", "report"],
  ["raw-precompact-2026-07-05.sha256", "abc  file\n", "evidence"],
  ["bench.json", '{"a":1}\n', "evidence"],
  ["notes.txt", "captured output\n", "evidence"],
  ["stray.png", "PNG-not-really", "unknown"],
  ["campaign-x/summary.md", "# Campaign X summary\n", "campaign"],
  ["campaign-x/evidence/run.jsonl", '{"event":1}\n', "evidence"],
  ["campaign-x/screenshot.png", "png-bytes", "unknown"],
  ["preserved-2026-01-01-thing/kept.md", "# Kept\n", "preserved"],
  ["preserved-2026-01-01-thing/blob.json", "{}\n", "preserved"]
];

/** Written but never indexed. */
const SKIPPED = [
  ["node_modules/ignored.md", "# ignored\n"],
  [".git/config", "[core]\n"],
  ["__pycache__/thing.pyc", "bytecode"]
];

const EXPECTED_TOTAL = FIXTURE.length;
const EXPECTED_BYTES = FIXTURE.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0);

const cleanups = [];

function makeFixture({ withSkipped = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "reports-index-fixture-"));
  cleanups.push(root);
  const files = withSkipped ? [...FIXTURE.map(([p, c]) => [p, c]), ...SKIPPED] : FIXTURE.map(([p, c]) => [p, c]);
  for (const [relPath, content] of files) {
    const absolute = join(root, relPath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

function makeEmptyFixture() {
  const root = mkdtempSync(join(tmpdir(), "reports-index-empty-"));
  cleanups.push(root);
  return root;
}

function listFilesRecursive(root) {
  const found = [];
  const walk = (dir, prefix) => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const next = join(dir, dirent.name);
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) walk(next, rel);
      else found.push(rel);
    }
  };
  walk(root, "");
  return found.sort();
}

function runCli(args) {
  // The real local corpus can exceed Node's 1 MiB default after evidence capture.
  // Keep a bounded allowance and surface subprocess failures separately from CLI exits.
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30_000
  });
  assert.ifError(result.error);
  return result;
}

function stripGeneratedLine(markdown) {
  return markdown
    .split("\n")
    .filter((line) => !line.startsWith("Generated: "))
    .join("\n");
}

process.on("exit", () => {
  for (const root of cleanups) {
    try {
      chmodSync(join(root, "locked"), 0o755);
    } catch {
      // only some fixtures create a locked directory
    }
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- classifyPath

const CLASSIFY_CASES = [
  ["backlog.md", "authority"],
  ["reviews.md", "authority"],
  ["serai-codebase-inventory-2026-07-26.md", "authority"],
  ["serai-codebase-cleanup-refactor-prd-2026-07-26.md", "authority"],
  ["feature-tracker.xlsx", "authority"],
  ["nested/feature-tracker.xlsx", "unknown"],
  ["preserved-2026-07-26-consolidation/anything.md", "preserved"],
  ["preserved-2026-07-26-consolidation/raw.json", "preserved"],
  ["preserved-2026-07-26-consolidation/db-doc-status.test.ts.derived-variant", "preserved"],
  ["raw-precompact-2026-07-05.tar.gz", "evidence"],
  ["raw-precompact-2026-07-05.sha256", "evidence"],
  ["bench-l2-baseline.json", "evidence"],
  ["fleet-logs-example/lane.log", "evidence"],
  ["fleet-logs-example/events.jsonl", "evidence"],
  ["fleet-recon-example/units.txt", "evidence"],
  ["recovery-example/RECOVERED_vs_committed.diff", "evidence"],
  ["recon-sol-v1/finding.md", "campaign"],
  ["fleet-logs-example/wave2-0724/notes/lane.md", "campaign"],
  ["product-readiness-v1/readiness-map.html", "campaign"],
  ["48h-audit-2026-07-13-web.md", "report"],
  ["recent-work-72h-2026-07-08.html", "report"],
  ["COMPACT_REPORTS.md", "report"],
  ["brand/serai-avatar-dark.png", "unknown"],
  ["recovery-example/video-frame.tsx", "unknown"],
  ["recovery-example/bench-hook-latency.mjs", "unknown"],
  ["no-extension-file", "unknown"]
];

for (const [path, expected] of CLASSIFY_CASES) {
  test(`classifyPath: ${path} -> ${expected}`, () => {
    assert.equal(classifyPath(path), expected);
  });
}

test("classifyPath only ever returns a declared classification", () => {
  for (const [path] of CLASSIFY_CASES) {
    assert.ok(CLASSIFICATIONS.includes(classifyPath(path)), `${path} produced an undeclared classification`);
  }
});

test("every protected authority is classified authority and carries a purpose", () => {
  const names = Object.keys(AUTHORITIES);
  assert.equal(names.length, 4, "the four named protected authorities must be pinned");
  for (const name of names) {
    assert.equal(classifyPath(name), "authority");
    assert.ok(AUTHORITIES[name].length > 0, `${name} must carry a one-line purpose`);
  }
  for (const required of ["backlog.md", "reviews.md"]) {
    assert.ok(names.includes(required), `${required} must be protected`);
  }
  // A tracker workbook is protected by shape (any root .xlsx), so no workbook name is pinned here.
  assert.equal(classifyPath("feature-tracker.xlsx"), "authority");
});

test("an authority name nested under a directory is NOT treated as an authority", () => {
  assert.equal(classifyPath("some-campaign/backlog.md"), "campaign");
});

// -------------------------------------------------------------- path helpers

test("groupOf splits root files from directory units", () => {
  assert.equal(groupOf("backlog.md"), "<root>");
  assert.equal(groupOf("recon-sol-v1/a.md"), "recon-sol-v1");
  assert.equal(groupOf("a/b/c.md"), "a");
});

test("extensionOf is lowercase and ignores dotfiles without an extension", () => {
  assert.equal(extensionOf("a/b/C.MD"), ".md");
  assert.equal(extensionOf("a/b/archive.tar.gz"), ".gz");
  assert.equal(extensionOf("a/b/.gitignore"), "");
  assert.equal(extensionOf("plain"), "");
});

test("truncate keeps short values and marks truncation", () => {
  assert.equal(truncate("short", 10), "short");
  assert.equal(truncate("abcdefghijk", 5), "abcd…");
});

test("escapeCell neutralizes pipes and newlines so the table cannot be broken", () => {
  assert.equal(escapeCell("a|b"), "a\\|b");
  assert.equal(escapeCell("a\nb"), "a b");
  assert.equal(escapeCell("a\r\nb"), "a b");
});

test("formatBytes is locale-independent and deterministic", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1234567), "1,234,567 B (1.2 MiB)");
  assert.equal(formatBytes(70220200), "70,220,200 B (67.0 MiB)");
  assert.equal(formatBytes(1234567), formatBytes(1234567));
});

// ------------------------------------------------------------------ collection

test("collectEntries indexes exactly the fixture files, skipping ignored directories", () => {
  const root = makeFixture();
  const entries = collectEntries(root);
  assert.equal(entries.length, EXPECTED_TOTAL);
  const paths = entries.map((entry) => entry.path);
  for (const [relPath] of FIXTURE) assert.ok(paths.includes(relPath), `${relPath} missing from the index`);
  for (const [relPath] of SKIPPED) assert.ok(!paths.includes(relPath), `${relPath} must be skipped`);
});

test("collectEntries assigns the expected classification to every fixture file", () => {
  const root = makeFixture();
  const byPath = new Map(collectEntries(root).map((entry) => [entry.path, entry]));
  for (const [relPath, , expected] of FIXTURE) {
    assert.equal(byPath.get(relPath)?.classification, expected, `${relPath} misclassified`);
  }
});

test("collectEntries output is sorted by path, duplicate-free, and hashed", () => {
  const root = makeFixture();
  const entries = collectEntries(root);
  const paths = entries.map((entry) => entry.path);
  assert.deepEqual(paths, [...paths].sort(), "entries must be emitted in codepoint path order");
  assert.equal(new Set(paths).size, paths.length, "no duplicate paths");
  for (const entry of entries) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${entry.path} must carry a sha256`);
    assert.match(entry.modified, /^\d{4}-\d{2}-\d{2}T.*Z$/, `${entry.path} must carry an ISO mtime`);
    assert.equal(typeof entry.bytes, "number");
  }
});

test("collectEntries hashes real content, not the path", () => {
  const root = makeFixture();
  const entry = collectEntries(root).find((candidate) => candidate.path === "bench.json");
  const expected = spawnSync(process.execPath, [
    "-e",
    `const {createHash}=require("node:crypto");const {readFileSync}=require("node:fs");process.stdout.write(createHash("sha256").update(readFileSync(${JSON.stringify(join(root, "bench.json"))})).digest("hex"))`
  ], { encoding: "utf8" }).stdout;
  assert.equal(entry.sha256, expected);
});

test("collectEntries honours an exclusion set (the index never indexes itself)", () => {
  const root = makeFixture();
  const entries = collectEntries(root, { exclude: new Set(["bench.json"]) });
  assert.equal(entries.length, EXPECTED_TOTAL - 1);
  assert.ok(!entries.some((entry) => entry.path === "bench.json"));
});

test("markdown headings become the fallback purpose, curated purposes win", () => {
  const root = makeFixture();
  const byPath = new Map(collectEntries(root).map((entry) => [entry.path, entry]));
  assert.equal(byPath.get("campaign-x/summary.md").title, "Campaign X summary");
  assert.equal(byPath.get("bench.json").title, "", "non-markdown files get no heading");
  assert.equal(byPath.get("backlog.md").purpose, AUTHORITIES["backlog.md"]);
  assert.equal(byPath.get("plain-report-2026-01-01.md").purpose, "", "no purpose is invented");
});

// -------------------------------------------------------------------- summary

test("summarize totals match the fixture count and byte sum", () => {
  const root = makeFixture();
  const summary = summarize(collectEntries(root));
  assert.equal(summary.total, EXPECTED_TOTAL);
  assert.equal(summary.bytes, EXPECTED_BYTES);
  assert.equal(summary.unreadable, 0);
});

test("summarize classification counts sum to the total and cover every declared name", () => {
  const root = makeFixture();
  const summary = summarize(collectEntries(root));
  const sum = Object.values(summary.byClassification).reduce((a, b) => a + b, 0);
  assert.equal(sum, summary.total);
  assert.deepEqual(Object.keys(summary.byClassification).sort(), [...CLASSIFICATIONS].sort());
});

test("summarize group counts sum to the total and byte totals reconcile", () => {
  const root = makeFixture();
  const entries = collectEntries(root);
  const summary = summarize(entries);
  const files = Object.values(summary.byGroup).reduce((a, group) => a + group.files, 0);
  const bytes = Object.values(summary.byGroup).reduce((a, group) => a + group.bytes, 0);
  assert.equal(files, summary.total);
  assert.equal(bytes, summary.bytes);
  assert.deepEqual(Object.keys(summary.byGroup), [...Object.keys(summary.byGroup)].sort());
});

test("summarize handles the empty corpus without dividing by anything", () => {
  const summary = summarize([]);
  assert.equal(summary.total, 0);
  assert.equal(summary.bytes, 0);
  assert.equal(summary.unreadable, 0);
  for (const classification of CLASSIFICATIONS) assert.equal(summary.byClassification[classification], 0);
  assert.deepEqual(summary.byGroup, {});
});

// ------------------------------------------------------------------- rendering

test("renderMarkdown states the command, totals, and the read-only guarantee", () => {
  const root = makeFixture();
  const markdown = renderMarkdown(buildIndex({ root: "fixture", rootDir: root, command: "node scripts/reports-index.mjs" }));
  assert.match(markdown, /^# Reports Index\n/);
  assert.match(markdown, /\nGenerated: \d{4}-\d{2}-\d{2}T/);
  assert.match(markdown, /- Command: `node scripts\/reports-index\.mjs`/);
  assert.match(markdown, new RegExp(`- Entries: ${EXPECTED_TOTAL}\\n`));
  assert.ok(markdown.includes(String(EXPECTED_BYTES)), "the total byte count must be stated");
  assert.match(markdown, /never moves, renames, archives/);
});

test("renderMarkdown lists every entry exactly once, in order", () => {
  const root = makeFixture();
  const index = buildIndex({ root: "fixture", rootDir: root });
  const markdown = renderMarkdown(index);
  for (const entry of index.items) {
    const occurrences = markdown.split(`| \`${entry.path}\` |`).length - 1;
    assert.ok(occurrences >= 1, `${entry.path} missing from the rendered inventory`);
  }
  const inventory = markdown.slice(markdown.indexOf("## Inventory"));
  const rendered = [...inventory.matchAll(/^\| `([^`]+)` \| /gm)].map((match) => match[1]);
  assert.deepEqual(rendered, index.items.map((entry) => entry.path));
});

test("renderMarkdown is byte-identical across runs apart from the Generated line", () => {
  const root = makeFixture();
  const first = renderMarkdown(buildIndex({ root: "fixture", rootDir: root, generatedAt: "2020-01-01T00:00:00.000Z" }));
  const second = renderMarkdown(buildIndex({ root: "fixture", rootDir: root, generatedAt: "2031-12-31T23:59:59.000Z" }));
  assert.notEqual(first, second, "the Generated line must actually carry a timestamp");
  assert.equal(stripGeneratedLine(first), stripGeneratedLine(second));
  assert.equal((first.match(/^Generated: /gm) ?? []).length, 1, "exactly one wall-clock line");
});

test("renderMarkdown survives an empty corpus", () => {
  const root = makeEmptyFixture();
  const markdown = renderMarkdown(buildIndex({ root: "empty", rootDir: root }));
  assert.match(markdown, /- Entries: 0\n/);
  assert.match(markdown, /\| \*\*total\*\* \| \*\*0\*\* \|/);
  assert.match(markdown, /_No authority files found under this root\._/);
});

test("renderMarkdown reports a missing root instead of pretending the corpus is empty", () => {
  const root = join(makeEmptyFixture(), "does-not-exist");
  const index = buildIndex({ root: "missing", rootDir: root });
  assert.equal(index.rootPresent, false);
  assert.match(renderMarkdown(index), /does not exist on this checkout/);
});

// ------------------------------------------------------------------ resilience

test("a dangling symlink is reported, not followed, and does not crash the walk", () => {
  const root = makeFixture();
  symlinkSync(join(root, "definitely-missing.md"), join(root, "dangling.md"));
  const entries = collectEntries(root);
  const dangling = entries.find((entry) => entry.path === "dangling.md");
  assert.ok(dangling, "the dangling symlink must appear in the index");
  assert.equal(dangling.kind, "symlink");
  assert.equal(dangling.error, "symlink target not followed");
  assert.equal(dangling.sha256, null);
  assert.equal(dangling.bytes, 0);
  assert.equal(dangling.modified, null);
  const summary = summarize(entries);
  assert.equal(summary.unreadable, 1);
  assert.equal(summary.total, EXPECTED_TOTAL + 1);
  const markdown = renderMarkdown({ ...buildIndex({ root: "fixture", rootDir: root }) });
  assert.match(markdown, /## Unreadable entries/);
  assert.match(markdown, /\| `dangling\.md` \| symlink target not followed \|/);
  assert.match(markdown, /- Unreadable: 1\n/);
});

test("a readable symlink target is never followed outside the indexed root", () => {
  const root = makeFixture();
  const outside = makeEmptyFixture();
  const target = join(outside, "outside-secret.md");
  writeFileSync(target, "# DO NOT LEAK THIS HEADING\nprivate material\n");
  symlinkSync(target, join(root, "linked-report.md"));

  const entries = collectEntries(root);
  const linked = entries.find((entry) => entry.path === "linked-report.md");
  assert.ok(linked, "the symlink must remain visible as an unreadable inventory entry");
  assert.equal(linked.kind, "symlink");
  assert.equal(linked.error, "symlink target not followed");
  assert.equal(linked.sha256, null);
  assert.equal(linked.title, "");
  assert.equal(linked.bytes, 0);
  assert.equal(summarize(entries).unreadable, 1);
  assert.doesNotMatch(JSON.stringify(linked), /DO NOT LEAK/);
});

test("an unreadable directory is reported, not swallowed", { skip: process.getuid?.() === 0 ? "root can read anything" : false }, () => {
  const root = makeFixture();
  const locked = join(root, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "secret.md"), "# secret\n");
  chmodSync(locked, 0o000);
  try {
    const entries = collectEntries(root);
    const entry = entries.find((candidate) => candidate.path === "locked");
    assert.ok(entry, "the unreadable directory must appear in the index");
    assert.equal(entry.kind, "directory");
    assert.match(entry.error, /unreadable directory: EACCES/);
    assert.equal(summarize(entries).unreadable, 1);
  } finally {
    chmodSync(locked, 0o755);
  }
});

// ------------------------------------------------------------------------- CLI

test("parseArgs defaults and overrides", () => {
  assert.deepEqual(parseArgs([]), { root: "reports", out: DEFAULT_OUT, json: false });
  assert.equal(parseArgs(["--json"]).json, true);
  assert.equal(parseArgs(["--root", "other"]).root, "other");
  assert.equal(parseArgs(["--out", "-"]).out, "-");
  assert.throws(() => parseArgs(["--root"]), /--root requires a path/);
  assert.throws(() => parseArgs(["--out"]), /--out requires a path/);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument: --nope/);
});

test("renderCommand normalizes the default invocation to one stable string", () => {
  assert.equal(renderCommand(parseArgs([])), "node scripts/reports-index.mjs");
  assert.equal(renderCommand(parseArgs(["--json"])), "node scripts/reports-index.mjs");
  assert.equal(renderCommand(parseArgs(["--out", "-"])), "node scripts/reports-index.mjs");
  assert.equal(renderCommand(parseArgs(["--root", "x"])), "node scripts/reports-index.mjs --root x");
});

test("--json parses and its summary matches the markdown it would render", () => {
  const root = makeFixture();
  const jsonRun = runCli(["--root", root, "--json"]);
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const index = JSON.parse(jsonRun.stdout);
  assert.equal(index.name, "reports-index");
  assert.equal(index.summary.total, EXPECTED_TOTAL);
  assert.equal(index.summary.bytes, EXPECTED_BYTES);
  assert.equal(index.items.length, index.summary.total);
  assert.equal(index.unknown, index.summary.byClassification.unknown);

  const markdownRun = runCli(["--root", root, "--out", "-"]);
  assert.equal(markdownRun.status, 0, markdownRun.stderr);
  assert.match(markdownRun.stdout, new RegExp(`- Entries: ${index.summary.total}\\n`));
  assert.ok(markdownRun.stdout.includes(String(index.summary.bytes)));
  for (const classification of CLASSIFICATIONS) {
    const count = index.summary.byClassification[classification];
    assert.match(markdownRun.stdout, new RegExp(`\\| ${classification} \\| ${count} \\|`));
  }
});

test("--json writes no file", () => {
  const root = makeFixture();
  const before = listFilesRecursive(root);
  const run = runCli(["--root", root, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(listFilesRecursive(root), before, "--json must not touch the corpus");
});

test("writing the index twice is idempotent and the index never indexes itself", () => {
  const root = makeFixture();
  const out = join(root, "INDEX.md");
  const first = runCli(["--root", root, "--out", out]);
  assert.equal(first.status, 0, first.stderr);
  const firstContent = readFileSync(out, "utf8");
  const second = runCli(["--root", root, "--out", out]);
  assert.equal(second.status, 0, second.stderr);
  const secondContent = readFileSync(out, "utf8");
  assert.equal(stripGeneratedLine(firstContent), stripGeneratedLine(secondContent));
  assert.match(firstContent, new RegExp(`- Entries: ${EXPECTED_TOTAL}\\n`));
  assert.ok(!firstContent.includes("| `INDEX.md` |"), "the generated index must not index itself");
});

test("the output path cannot redirect a write through a symlink", () => {
  const root = makeFixture();
  const outside = makeEmptyFixture();
  const target = join(outside, "outside.md");
  const out = join(root, "INDEX.md");
  writeFileSync(target, "must stay unchanged\n");
  symlinkSync(target, out);

  const run = runCli(["--root", root, "--out", out]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /refusing to write index through symlink/);
  assert.equal(readFileSync(target, "utf8"), "must stay unchanged\n");
});

test("the output path cannot overwrite a protected authority or ordinary file", () => {
  const root = makeFixture();
  const authority = join(root, "backlog.md");
  const ordinary = join(root, "plain-report-2026-01-01.md");
  const authorityBefore = readFileSync(authority, "utf8");
  const ordinaryBefore = readFileSync(ordinary, "utf8");

  for (const target of [authority, ordinary]) {
    const run = runCli(["--root", root, "--out", target]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /refusing to overwrite non-generated index destination/);
  }

  assert.equal(readFileSync(authority, "utf8"), authorityBefore);
  assert.equal(readFileSync(ordinary, "utf8"), ordinaryBefore);
});

test("the output path cannot overwrite an ordinary file outside the corpus", () => {
  const root = makeFixture();
  const outside = makeEmptyFixture();
  const target = join(outside, "operator-notes.md");
  writeFileSync(target, "must stay unchanged\n");

  const run = runCli(["--root", root, "--out", target]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /refusing to overwrite non-generated index destination/);
  assert.equal(readFileSync(target, "utf8"), "must stay unchanged\n");
});

test("the generator moves, renames, and deletes nothing under the corpus", () => {
  const root = makeFixture();
  const before = listFilesRecursive(root);
  const hashesBefore = collectEntries(root).map((entry) => `${entry.path}:${entry.sha256}`);
  const run = runCli(["--root", root, "--out", join(root, "..", `index-${process.pid}.md`)]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(listFilesRecursive(root), before);
  assert.deepEqual(collectEntries(root).map((entry) => `${entry.path}:${entry.sha256}`), hashesBefore);
  rmSync(join(root, "..", `index-${process.pid}.md`), { force: true });
});

test("a missing root exits 0, says so, and writes nothing", () => {
  const parent = makeEmptyFixture();
  const missing = join(parent, "not-there");
  const run = runCli(["--root", missing]);
  assert.equal(run.status, 0);
  assert.match(run.stderr, /does not exist/);
  assert.equal(existsSync(missing), false, "the generator must not create the root it was asked to index");
});

test("--help prints usage and exits 0", () => {
  const run = runCli(["--help"]);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /usage: node scripts\/reports-index\.mjs/);
});

test("an unknown flag fails loudly instead of silently indexing the wrong thing", () => {
  const run = runCli(["--archive-everything"]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /unknown argument: --archive-everything/);
});

// ------------------------------------------------------- live corpus invariants

const liveReportsRoot = join(REPO_ROOT, "reports");
const liveCorpusSkipReason = !existsSync(liveReportsRoot)
  ? "reports/ is gitignored local state and is absent here"
  : collectEntries(liveReportsRoot).length === 0
    ? "reports/ is gitignored local state and is empty here"
    : false;

test("the real reports corpus satisfies the index invariants", { skip: liveCorpusSkipReason }, () => {
  const run = runCli(["--json"]);
  assert.equal(run.status, 0, run.stderr);
  const index = JSON.parse(run.stdout);
  assert.equal(index.rootPresent, true);
  assert.equal(index.items.length, index.summary.total);
  assert.equal(
    Object.values(index.summary.byClassification).reduce((a, b) => a + b, 0),
    index.summary.total
  );
  assert.equal(
    index.items.reduce((sum, entry) => sum + entry.bytes, 0),
    index.summary.bytes
  );
  const paths = index.items.map((entry) => entry.path);
  assert.deepEqual(paths, [...paths].sort(), "live inventory must be sorted");
  assert.equal(new Set(paths).size, paths.length, "no duplicate live paths");
  assert.ok(!paths.includes("REPORTS_INDEX.md"), "the generated index is excluded from its own inventory");
  assert.ok(index.excluded.includes("REPORTS_INDEX.md"));
  assert.ok(index.summary.total > 0, "the live corpus is not empty");
  for (const entry of index.items) {
    assert.ok(CLASSIFICATIONS.includes(entry.classification), `${entry.path} has an undeclared classification`);
    if (!entry.error) assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  }
  for (const authority of Object.keys(AUTHORITIES)) {
    const entry = index.items.find((candidate) => candidate.path === authority);
    if (!entry) continue;
    assert.equal(entry.classification, "authority", `${authority} must stay classified as an authority`);
    assert.equal(entry.authority, true);
  }
});

test("the default output path is the one the gate registry expects", () => {
  assert.equal(DEFAULT_OUT, "reports/REPORTS_INDEX.md");
});
