#!/usr/bin/env node
// Generates a read-only, machine-readable index of the `reports/` corpus.
//
// This script has NO archival authority: it never moves, renames, compresses, or
// deletes anything under the scanned root. Its only write is the generated index
// file itself (default `reports/REPORTS_INDEX.md`).
//
// Determinism is the contract: two runs over an unchanged tree must produce a
// byte-identical file apart from the single `Generated:` line.

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/script-entry.mjs";

export const NAME = "reports-index";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_ROOT = "reports";
export const DEFAULT_OUT = "reports/REPORTS_INDEX.md";
export const SCRIPT_PATH = "scripts/reports-index.mjs";
export const GENERATED_INDEX_PREFIX = "# Reports Index\n\nGenerated: ";

/** Every classification the index can assign. Order is the display order. */
export const CLASSIFICATIONS = ["authority", "preserved", "campaign", "evidence", "report", "unknown"];

/** Directory names never descended into. */
export const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__"]);

/**
 * Protected authorities. Never archive, never rewrite, always classified
 * `authority`. Paths are relative to the scanned root.
 */
export const AUTHORITIES = {
  "serai-codebase-inventory-2026-07-26.md":
    "Master codebase inventory: the numbered D/R row corpus every cleanup wave is executed against.",
  "serai-codebase-cleanup-refactor-prd-2026-07-26.md":
    "Execution authority for the cleanup/refactor program: wave scope, exit gates, mutexes, sequencing.",
  "backlog.md": "Standalone live backlog. Append-only via scripts/backlog-cas.mjs. Do not consolidate.",
  "reviews.md": "Append-only review ledger. Do not rewrite old entries."
};

/** A spreadsheet workbook at the corpus root is a protected local tracker, whatever its name. */
export const ROOT_WORKBOOK_PURPOSE = "Protected local tracker workbook.";

function isRootWorkbook(relPath) {
  return !relPath.includes("/") && /\.xlsx$/iu.test(relPath);
}

/** True for a named authority or a root-level tracker workbook. */
export function isAuthorityPath(relPath) {
  return Object.hasOwn(AUTHORITIES, relPath) || isRootWorkbook(relPath);
}

function purposeOf(relPath) {
  return PURPOSES[relPath] ?? (isRootWorkbook(relPath) ? ROOT_WORKBOOK_PURPOSE : "");
}

/**
 * Curated one-line purposes carried forward from the hand-written 2026-07-05
 * index, so the generated file keeps that router value. Only files whose purpose
 * was already characterized appear here; nothing is invented.
 */
export const PURPOSES = {
  ...AUTHORITIES,
  "COMPACT_REPORTS.md":
    "Main context-rich synthesis of ops, architecture/product, audit/findings, benchmarks, and historical context.",
  "bench-system-review-2026-07-08.md":
    "Bench architecture/product review: L0/L1/L2/SystemEval map, verified commands, advantages, risks, P0-P7 path.",
  "bench-vnext-action-plan-2026-07-08.md":
    "Next-step benchmark action plan for surface navigation parity, context-quality scenarios, dogfood failure capture, speed floors.",
  "benchmark-product-quality-system-findings-2026-07-09.md":
    "Parallel-agent findings for turning the benchmark into an internal product-quality and agent-usefulness measurement system.",
  "serai-skill-attribution-claim-verification-2026-07-08.md":
    "GPT Pro report verification for skill promotion evidence, attribution ledger, hint injection, dedup, adoption/navigation.",
  "raw-precompact-2026-07-05.tar.gz": "Full raw archive of the 349-file pre-compaction report state. Recovery only.",
  "raw-precompact-2026-07-05.sha256": "SHA-256 manifest for every original loose file in the pre-compaction archive.",
  "audits/PRE-GPTPRO-PARALLEL-REVIEW-2026-05-28.md":
    "Tracked historical report kept to avoid deleting committed project history.",
  "consolidated-serai-readiness-audit-2026-06-15.md":
    "Tracked readiness audit kept to avoid deleting committed project history; summarized in the compact pack."
};

/** Raw machine-generated data, logs, archives, and checksum manifests. */
export const EVIDENCE_EXTENSIONS = new Set([
  ".csv",
  ".diff",
  ".gz",
  ".json",
  ".jsonl",
  ".log",
  ".ndjson",
  ".patch",
  ".sha256",
  ".tar",
  ".tgz",
  ".tsv",
  ".txt",
  ".zip"
]);

/** Human-readable prose reports. */
export const REPORT_EXTENSIONS = new Set([".html", ".md", ".mdx"]);

const TITLE_SOURCE_EXTENSIONS = new Set([".md", ".mdx"]);
const TITLE_MAX_BYTES = 4 * 1024 * 1024;
const TITLE_MAX_LENGTH = 120;

export function toPosix(value) {
  return value.split(sep).join("/");
}

export function extensionOf(relPath) {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

/**
 * Top-level grouping: the first path segment when the entry lives in a
 * subdirectory, otherwise `<root>` for files sitting directly in the root.
 */
export function groupOf(relPath) {
  const slash = relPath.indexOf("/");
  return slash === -1 ? "<root>" : relPath.slice(0, slash);
}

/**
 * Single-classification precedence, highest first:
 *   authority  — an explicitly protected root authority or root tracker workbook
 *   preserved  — anything under a `preserved-*` directory
 *   evidence   — raw data/log/archive/checksum artifact, at any depth
 *   campaign   — a prose report inside a directory unit
 *   report     — an ordinary prose report at the root of the corpus
 *   unknown    — everything else: neither prose nor raw evidence. Deliberately
 *                NOT swept into a directory bucket, because "a file in reports/
 *                that is not a report and not evidence" is a finding, and the
 *                count of them is the signal a human needs.
 */
export function classifyPath(relPath) {
  if (isAuthorityPath(relPath)) return "authority";
  const group = groupOf(relPath);
  if (group !== "<root>" && group.startsWith("preserved-")) return "preserved";
  const ext = extensionOf(relPath);
  if (EVIDENCE_EXTENSIONS.has(ext)) return "evidence";
  if (REPORT_EXTENSIONS.has(ext)) return group === "<root>" ? "report" : "campaign";
  return "unknown";
}

function extractTitle(relPath, buffer) {
  if (!TITLE_SOURCE_EXTENSIONS.has(extensionOf(relPath))) return "";
  if (buffer.length > TITLE_MAX_BYTES) return "";
  const head = buffer.subarray(0, 8192).toString("utf8");
  for (const line of head.split(/\r?\n/)) {
    const match = /^#{1,2}\s+(\S.*)$/.exec(line);
    if (!match) continue;
    return truncate(match[1].trim(), TITLE_MAX_LENGTH);
  }
  return "";
}

export function truncate(value, max) {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function escapeCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/**
 * Walks `rootDir` and returns one record per file, sorted by POSIX path in
 * codepoint order (locale-independent, hence stable across machines).
 * Unreadable entries are recorded with an `error` string, never swallowed and
 * never fatal.
 */
export function collectEntries(rootDir, { exclude = new Set() } = {}) {
  const entries = [];
  visit(rootDir);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;

  function visit(dir) {
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const relPath = toPosix(relative(rootDir, dir));
      entries.push(unreadableEntry(relPath === "" ? "." : relPath, error, "directory"));
      return;
    }
    for (const dirent of dirents) {
      const absolute = resolve(dir, dirent.name);
      const relPath = toPosix(relative(rootDir, absolute));
      if (dirent.isSymbolicLink()) {
        entries.push(symlinkEntry(relPath));
        continue;
      }
      if (dirent.isDirectory()) {
        if (SKIP_DIRS.has(dirent.name)) continue;
        visit(absolute);
        continue;
      }
      if (exclude.has(relPath)) continue;
      entries.push(readEntry(relPath, absolute));
    }
  }

  function readEntry(relPath, absolute) {
    let stat;
    let buffer;
    try {
      stat = statSync(absolute);
      buffer = readFileSync(absolute);
    } catch (error) {
      return unreadableEntry(relPath, error, "file");
    }
    return {
      path: relPath,
      kind: "file",
      group: groupOf(relPath),
      classification: classifyPath(relPath),
      bytes: stat.size,
      modified: stat.mtime.toISOString(),
      sha256: createHash("sha256").update(buffer).digest("hex"),
      purpose: purposeOf(relPath),
      title: extractTitle(relPath, buffer),
      authority: isAuthorityPath(relPath),
      error: null
    };
  }

  function unreadableEntry(relPath, error, kind) {
    const isRoot = relPath === ".";
    return {
      path: relPath,
      kind,
      group: isRoot ? "<root>" : groupOf(relPath),
      classification: isRoot ? "unknown" : classifyPath(relPath),
      bytes: 0,
      modified: null,
      sha256: null,
      purpose: purposeOf(relPath),
      title: "",
      authority: isAuthorityPath(relPath),
      error: `unreadable ${kind}: ${error?.code ?? error?.message ?? "unknown error"}`
    };
  }

  function symlinkEntry(relPath) {
    return {
      path: relPath,
      kind: "symlink",
      group: groupOf(relPath),
      classification: classifyPath(relPath),
      bytes: 0,
      modified: null,
      sha256: null,
      purpose: purposeOf(relPath),
      title: "",
      authority: isAuthorityPath(relPath),
      error: "symlink target not followed"
    };
  }
}

function sortedCounts(pairs) {
  return Object.fromEntries([...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function summarize(entries) {
  const byClassification = new Map(CLASSIFICATIONS.map((name) => [name, 0]));
  const groups = new Map();
  let bytes = 0;
  let unreadable = 0;
  for (const entry of entries) {
    byClassification.set(entry.classification, (byClassification.get(entry.classification) ?? 0) + 1);
    const group = groups.get(entry.group) ?? { files: 0, bytes: 0 };
    group.files += 1;
    group.bytes += entry.bytes;
    groups.set(entry.group, group);
    bytes += entry.bytes;
    if (entry.error) unreadable += 1;
  }
  return {
    total: entries.length,
    bytes,
    unreadable,
    byClassification: sortedCounts(byClassification.entries()),
    byGroup: sortedCounts([...groups.entries()].map(([name, value]) => [name, value]))
  };
}

/**
 * Builds the full index object. `generatedAt` is the only wall-clock value and
 * is the only thing allowed to differ between two runs over an unchanged tree.
 */
export function buildIndex({ root = DEFAULT_ROOT, rootDir, out = null, generatedAt, command } = {}) {
  const resolvedRootDir = rootDir ?? resolve(REPO_ROOT, root);
  const exclude = new Set();
  for (const candidate of Array.isArray(out) ? out : [out]) {
    if (!candidate) continue;
    const rel = toPosix(relative(resolvedRootDir, candidate));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) exclude.add(rel);
  }
  const missing = !existsSync(resolvedRootDir);
  const entries = missing ? [] : collectEntries(resolvedRootDir, { exclude });
  const summary = summarize(entries);
  return {
    name: NAME,
    root: toPosix(root),
    rootPresent: !missing,
    generatedAt: generatedAt ?? new Date().toISOString(),
    command: command ?? `node ${SCRIPT_PATH}`,
    excluded: [...exclude].sort(),
    summary,
    unknown: summary.byClassification.unknown ?? 0,
    items: entries
  };
}

export function formatBytes(bytes) {
  const groups = [];
  let rest = String(bytes);
  while (rest.length > 3) {
    groups.unshift(rest.slice(-3));
    rest = rest.slice(0, -3);
  }
  groups.unshift(rest);
  const grouped = groups.join(",");
  if (bytes < 1024) return `${grouped} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${grouped} B (${(Math.round(value * 10) / 10).toFixed(1)} ${units[unit]})`;
}

function describe(entry) {
  if (entry.purpose) return entry.purpose;
  if (entry.title) return entry.title;
  return "";
}

export function renderMarkdown(index) {
  const lines = [];
  const push = (line = "") => lines.push(line);

  push("# Reports Index");
  push();
  push(`Generated: ${index.generatedAt}`);
  push();
  push(`- Command: \`${index.command}\``);
  push(`- Root: \`${index.root}/\``);
  push(`- Entries: ${index.summary.total}`);
  push(`- Bytes: ${formatBytes(index.summary.bytes)}`);
  push(`- Unreadable: ${index.summary.unreadable}`);
  push();
  push("> Generated artifact — do not hand-edit. Regenerate with the command above and");
  push("> compare the entry/byte totals to tell instantly whether this index has rotted.");
  push("> The generator is read-only over the corpus: it never moves, renames, archives,");
  push("> or deletes anything. This file is excluded from its own inventory so that two");
  push("> runs over an unchanged tree differ only in the `Generated:` line above.");
  if (!index.rootPresent) {
    push();
    push(`**Root \`${index.root}/\` does not exist on this checkout — nothing was indexed.**`);
    push("`reports/` is gitignored local operational state; its absence is normal in a fresh clone.");
  }
  push();

  push("## Classification counts");
  push();
  push("| Classification | Files | Meaning |");
  push("|---|---:|---|");
  const meanings = {
    authority: "Protected authority. Never archive, never rewrite.",
    preserved: "Under a `preserved-*` directory; retained deliberately.",
    campaign: "Prose report inside a directory unit (campaign, recon, lab).",
    evidence: "Raw data, log, archive, or checksum manifest.",
    report: "Ordinary prose report at the root of the corpus.",
    unknown: "Neither prose nor evidence — not characterized; needs a human decision."
  };
  for (const classification of CLASSIFICATIONS) {
    const count = index.summary.byClassification[classification] ?? 0;
    push(`| ${classification} | ${count} | ${meanings[classification]} |`);
  }
  push(`| **total** | **${index.summary.total}** | |`);
  push();

  push("## Groups");
  push();
  push("| Group | Files | Bytes |");
  push("|---|---:|---:|");
  for (const [group, value] of Object.entries(index.summary.byGroup)) {
    push(`| \`${group}\` | ${value.files} | ${formatBytes(value.bytes)} |`);
  }
  push();

  const authorities = index.items.filter((entry) => entry.authority);
  push("## Authorities (never archive)");
  push();
  if (authorities.length === 0) {
    push("_No authority files found under this root._");
  } else {
    push("| Path | Purpose | Bytes | Modified (UTC) |");
    push("|---|---|---:|---|");
    for (const entry of authorities) {
      push(
        `| \`${entry.path}\` | ${escapeCell(entry.purpose)} | ${entry.bytes} | ${entry.modified ?? "—"} |`
      );
    }
  }
  push();

  const unreadable = index.items.filter((entry) => entry.error);
  if (unreadable.length > 0) {
    push("## Unreadable entries");
    push();
    push("| Path | Error |");
    push("|---|---|");
    for (const entry of unreadable) {
      push(`| \`${entry.path}\` | ${escapeCell(entry.error)} |`);
    }
    push();
  }

  push("## Inventory");
  push();
  push("| Path | Class | Bytes | Modified (UTC) | SHA-256 | Purpose / heading |");
  push("|---|---|---:|---|---|---|");
  for (const entry of index.items) {
    push(
      `| \`${entry.path}\` | ${entry.classification} | ${entry.bytes} | ${entry.modified ?? "—"} | \`${entry.sha256 ?? "—"}\` | ${escapeCell(describe(entry))} |`
    );
  }
  push();

  return `${lines.join("\n")}\n`;
}

function assertWritableIndexDestination(outPath) {
  const existingOutput = lstatSync(outPath, { throwIfNoEntry: false });
  if (!existingOutput) return;
  const displayPath = toPosix(relative(REPO_ROOT, outPath));
  if (existingOutput.isSymbolicLink()) {
    throw new Error(`refusing to write index through symlink: ${displayPath}`);
  }
  if (!existingOutput.isFile()) {
    throw new Error(`refusing to replace non-file index destination: ${displayPath}`);
  }
  const existingPrefix = readFileSync(outPath, "utf8").slice(0, GENERATED_INDEX_PREFIX.length);
  if (existingPrefix !== GENERATED_INDEX_PREFIX) {
    throw new Error(`refusing to overwrite non-generated index destination: ${displayPath}`);
  }
}

function writeIndexAtomically(outPath, markdown) {
  const temporaryPath = `${outPath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporaryPath, markdown, { encoding: "utf8", flag: "wx" });
    renameSync(temporaryPath, outPath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, out: DEFAULT_OUT, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root requires a path");
      options.root = value;
      index += 1;
      continue;
    }
    if (arg === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error("--out requires a path or '-'");
      options.out = value;
      index += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

/**
 * The command line recorded inside the generated file. Normalized so that the
 * default invocation always records the same string regardless of how the
 * script was reached on disk.
 */
export function renderCommand(options) {
  const parts = ["node", SCRIPT_PATH];
  if (options.root !== DEFAULT_ROOT) parts.push("--root", options.root);
  if (options.out !== DEFAULT_OUT && options.out !== "-") parts.push("--out", options.out);
  return parts.join(" ");
}

export const USAGE = `usage: node ${SCRIPT_PATH} [--root <dir>] [--out <path>|-] [--json]

Generates a read-only index of the reports corpus.
  --root <dir>   directory to index (default: ${DEFAULT_ROOT})
  --out <path>   markdown destination, '-' for stdout (default: ${DEFAULT_OUT})
  --json         print the machine-readable index to stdout and write no file
`;

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }
  const rootDir = resolve(REPO_ROOT, options.root);
  const outPath = options.out === "-" || options.json ? null : resolve(REPO_ROOT, options.out);
  // The generated index is never part of its own inventory, in EVERY output
  // mode: the default artifact path plus any explicit --out. Without this the
  // file would hash itself and no run could ever be idempotent.
  const excluded = [resolve(REPO_ROOT, DEFAULT_OUT)];
  if (options.out !== "-") excluded.push(resolve(REPO_ROOT, options.out));
  const index = buildIndex({
    root: options.root,
    rootDir,
    out: excluded,
    command: renderCommand(options)
  });

  if (!index.rootPresent) {
    stderr.write(`${NAME}: root '${options.root}' does not exist — nothing to index\n`);
  }

  if (options.json) {
    stdout.write(`${JSON.stringify(index, null, 2)}\n`);
    return 0;
  }

  const markdown = renderMarkdown(index);
  if (options.out === "-") {
    stdout.write(markdown);
    return 0;
  }
  if (!index.rootPresent) return 0;
  mkdirSync(dirname(outPath), { recursive: true });
  assertWritableIndexDestination(outPath);
  writeIndexAtomically(outPath, markdown);
  stdout.write(
    `${NAME}: ${index.summary.total} entries, ${formatBytes(index.summary.bytes)}, ${index.summary.unreadable} unreadable -> ${toPosix(relative(REPO_ROOT, outPath))}\n`
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  // `node scripts/reports-index.mjs --out - | head` is a natural invocation and
  // must not produce an unhandled EPIPE crash.
  process.stdout.on("error", (error) => {
    if (error?.code !== "EPIPE") throw error;
  });
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${NAME}: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
