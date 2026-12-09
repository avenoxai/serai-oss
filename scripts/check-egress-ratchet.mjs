#!/usr/bin/env node
import { readCommitSnapshot } from "./git-commit-snapshot.mjs";
import { isMainModule } from "./lib/script-entry.mjs";
import {
  repoRoot,
  assertMatchesBaseline,
  assertMatchesNameSets,
  assertNoUnknown,
  countBy,
  hasArg,
  lineRecord,
  printResult,
  readBaseline,
  readLines,
  splitBaselineSection,
  walkFiles
} from "./quality-inventory-lib.mjs";

const PATTERNS = [
  { kind: "error-message", pattern: /\berror\.message\b/ },
  { kind: "string-error", pattern: /String\(error\)/ },
  { kind: "dao-result-error", pattern: /\b[a-zA-Z0-9_]+\.error\.message\b/ },
  { kind: "next-json-error", pattern: /NextResponse\.json\(\s*\{\s*error\b|(?<!function )\bwebFailureJson\(/ },
  { kind: "raw-payload-field", pattern: /\b(rawInput|rawOutput|rawPayload|rawContent|toolOutput|toolInput)\b/ }
];

function classify(file, kind) {
  if (file.startsWith("apps/web/app/api/")) return "web-api-egress";
  if (file.startsWith("apps/web/lib/dao/")) return "web-dao-egress";
  if (file.startsWith("apps/web/lib/")) return "web-lib-egress";
  if (file.startsWith("apps/cli/src/")) return "cli-egress";
  if (file.startsWith("apps/mcp-server/src/")) return "mcp-egress";
  if (file.startsWith("packages/core/src/")) {
    if (kind === "raw-payload-field") return "core-durable-payload-egress";
    return "core-internal-error-egress";
  }
  return "unknown";
}

export const EGRESS_ROOTS = ["apps/web/app/api", "apps/web/lib", "apps/cli/src", "apps/mcp-server/src", "packages/core/src"];
export function egressInventory(files) {
  const items = [];
  for (const [file, content] of files) {
    const lines = content.toString("utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const { kind, pattern } of PATTERNS) {
        if (!pattern.test(line)) continue;
        items.push(lineRecord(file, index, line, classify(file, kind), kind));
      }
    });
  }

  const summary = {
    total: items.length,
    byClassification: countBy(items, (item) => item.classification),
    byKind: countBy(items, (item) => item.kind),
    unknown: items.filter((item) => item.classification === "unknown").length
  };
  // Counts alone cannot see a site that moves: removing a reviewed sink in one file and adding an
  // unreviewed one of the same kind in another keeps every total. Pin each file's per-kind count
  // as a name, so a move shows up as one removed and one added site naming both files. Line
  // numbers are deliberately left out: unrelated edits above a sink must not churn the baseline.
  const sites = Object.entries(countBy(items, (item) => `${item.file} ${item.kind}`))
    .map(([site, count]) => `${site} x${count}`);
  return { name: "egress", summary, items, nameSets: { sites } };
}

export function assertEgressMatchesBaseline(result, section) {
  const { counts, nameSets } = splitBaselineSection(section);
  assertMatchesBaseline(result, counts);
  assertMatchesNameSets(result.name, result.nameSets, nameSets);
}

export function checkCommitEgress(root, oid, { env = process.env, timeoutMs } = {}) {
  const baselinePath = "scripts/quality-ratchet-baseline.json";
  const snapshot = readCommitSnapshot(root, oid, { roots: EGRESS_ROOTS, files: [baselinePath], env, timeoutMs });
  const baseline = JSON.parse(snapshot.files.get(baselinePath).toString("utf8"));
  snapshot.files.delete(baselinePath);
  const result = egressInventory(snapshot.files);
  assertNoUnknown({ name: result.name, unknown: result.summary.unknown });
  assertEgressMatchesBaseline(result, baseline.egress);
  return { ...result, commit: snapshot.commit };
}

export function committedEgressArgs(args) {
  if (!args.includes("--committed")) {
    if (args.includes("--commit")) throw new Error("--commit requires --committed");
    return null;
  }
  const commits = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--committed" || args[index] === "--json") continue;
    if (args[index] !== "--commit" || !args[index + 1]) throw new Error("Invalid committed egress arguments");
    commits.push(args[++index]);
  }
  return [...new Set(commits)];
}

// A plain URL comparison is false for a scanner reached through a symlink (macOS /tmp ->
// /private/tmp), and a gate whose entrypoint silently does nothing exits 0.
if (isMainModule(import.meta.url)) {
  const commits = committedEgressArgs(process.argv.slice(2));
  if (commits !== null) {
    for (const commit of commits) printResult(checkCommitEgress(repoRoot, commit), hasArg("--json"));
  } else {
    const files = walkFiles(EGRESS_ROOTS, file => /\.tsx?$/u.test(file));
    const result = egressInventory(files.map(file => [file, readLines(file).join("\n")]));
    printResult(result, hasArg("--json"));
    if (!hasArg("--no-check")) {
      assertNoUnknown({ name: result.name, unknown: result.summary.unknown });
      assertEgressMatchesBaseline(result, readBaseline().egress);
    }
  }
}
