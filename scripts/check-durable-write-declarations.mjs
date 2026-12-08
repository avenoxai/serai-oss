// Durable-write declaration guard.
//
// Every bug this guard exists for had the same shape, and none of them was a missing feature:
//
//   1. a function stages a file and renames it into place (`writeFileSync(tmp)` +
//      `renameSync(tmp, path)`), which is atomic against a PROCESS crash but not against
//      power loss — the rename itself is journaled, so a torn write leaves the NAME present
//      with no CONTENT;
//   2. nothing flushes the staging bytes first, so that state is one the writer can produce;
//   3. the paired READER cannot tell "absent" from "corrupt" and answers an empty default, so
//      "nothing recorded" reads as "nothing happened yet";
//   4. and nothing in the file says which of those two the author intended.
//
// Step 4 is the actual defect. Most write-then-rename sites in this repository are correct and
// deliberately non-durable — an advisory cache whose miss is re-derived. `enrollment-cache.ts`
// says so in one line ("This cache is advisory. Missing, corrupt, or unreadable files are
// silent misses"), `transcript-skills.ts` says "degrades to a fresh full scan", and the sync
// scope registry is self-healing. Those are not gaps; they are the declared taxonomy.
//
// A gate that demanded fsync everywhere would flag every one of those correct sites, so it would
// be switched off within a week. This one reads the DECLARATION instead:
//
//   Rule 1 (violation) — a stateful write-then-rename whose reader answers an empty default on
//     unreadable, where the writer declares no loss semantics. Losing this file silently resets
//     the state it was recording, which is the whole defect.
//   Rule 2 (violation) — a writer whose own comment claims durability (or names fsync, atomic
//     replace, or power-loss safety) while the block contains no flush. That is a comment the
//     code does not honour, and it is the comment a reviewer trusts.
//   Rule 3 (advisory, ratcheted) — a staging path built from `process.pid` alone and written with
//     writeFileSync's truncating default: a crashed writer's leftover can be reopened, and
//     silently truncated, by the next process that reuses the pid.
//
// Rule 2 has zero sites on this tree and is a hard failure: there is no backlog to ratchet, so any
// hit is new. Rules 1 and 3 are each pinned by an EXACT count below: a run above the count is a
// new site, and a run below it is a baseline nobody lowered, which would otherwise become headroom
// for the next undeclared site to land in silently. Both counts are zero now that their backlogs
// are cleared, so for them too any hit is new.
//
// What this guard is NOT: it is a line-and-regex heuristic, not a parser. It only sees a
// `renameSync(` in a column-0 function (or in whatever follows one), only treats a
// `writeFileSync(tmp|temp|temporary|staging|tempPath|tmpPath, ...)` as the staging write, only looks
// for the empty-default reader in the SAME module, and accepts any LOSS_DECLARATIONS word in the
// comment directly above the writer. Async `rename`, class-only modules, other variable names and a
// reader in another file are all invisible to it. It catches the copy-pasted shape; a clean run is
// not evidence that a write is durable.
//
// Contributor contract when it fails on your change: flush the staging file before the rename, or
// say in the comment directly above the writing function what losing the file costs (see
// LOSS_DECLARATIONS for the accepted wording), or make the reader tell absent from corrupt.
//
// Scope: tracked source roots only (SOURCE_ROOTS). A whole-checkout walk also read gitignored
// trees (.serai/cache, reports/, oss-research/), so the verdict depended on what happened to be
// lying in the checkout and went red on an operator machine while CI stayed green.
//
// Usage:  node scripts/check-durable-write-declarations.mjs [--json]
// CI:     scripts/quality-fast.mjs.
//         Exit 0 = clean, 1 = a Rule 2 hit or a Rule 1/3 count that differs from its baseline,
//         2 = config error.

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";

/**
 * Ratchet baselines: the measured count on this tree, matched EXACTLY.
 *
 * Both numbers only ever go DOWN, in the same change that fixes or migrates a site. Raising one is
 * not a fix, so a run above the baseline fails. A run BELOW it fails too: the gate first shipped
 * with 19/18 against a measured 13/11, which left room for six new undeclared-loss sites to land
 * with the gate green. A count is still not an identity — fixing one site and adding another in the
 * same change nets to zero — so the listed sites are what a reviewer reads, not just the total.
 *
 *   undeclared-loss = 0: write-then-rename sites with no flush, no declared loss semantics, and a
 *                        reader that answers an empty default.
 *   pid-only        = 0: pid-only staging paths written with the truncating default.
 *
 * Both backlogs are cleared (13 and 11 sites, night-1002 train 54): every site either flushes
 * before its rename or declares on the writer what losing the file costs, and every staging name
 * is unique per write. At zero the exact match means any new site of either kind fails outright.
 */
export const PID_ONLY_STAGING_BASELINE = 0;
export const UNDECLARED_LOSS_BASELINE = 0;

/** The only trees read. Everything else in a checkout (caches, reports, research clones) is not source. */
export const SOURCE_ROOTS = ["apps", "packages", "scripts"];

/**
 * The declaration vocabulary, read from the WRITER's own comment only.
 *
 * Deliberately narrow: "atomic" alone does NOT count, because every one of these sites is atomic
 * in the process-crash sense that is not in question. Only a statement about LOSS counts.
 */
export const LOSS_DECLARATIONS = [
  /advisory/i,
  /silent(?:ly)?\s+miss/i,
  /re-?(?:derive|computed|built|read)\b/i,
  /recomput/i,
  /self-?heal/i,
  /degrades?\s+to/i,
  /never\s+(?:crash|fail)/i,
  /best[\s-]?effort/i,
  /informational/i,
  /cosmetic/i,
  /may\s+be\s+lost/i,
  /safe\s+to\s+lose/i,
  /lost\s+(?:is|means|costs)/i,
  /degrade[sd]?\s+(?:to|into)\s+(?:a\s+)?(?:fresh|empty|default)/i
];

/**
 * A durability CLAIM. Rule 2 fires when one of these appears in the writer's comment but no flush
 * is in the block. `atomic` is excluded on purpose — see LOSS_DECLARATIONS.
 */
export const DURABILITY_CLAIMS = [
  // "durable" alone is domain vocabulary here ("durable agent token", "durable enrollment"), so only
  // a statement about the WRITE counts. The pattern this replaces was spelled `\bduratab`, matched
  // nothing, and so never fired; spelling it `\bdurab` fired on a neighbour's "durable enrollment".
  /\bdurabl[ey]\s+(?:writ|renam|replac|publish|persist|stor|sav|flush)|\b(?:writ\w*|persist\w*|stor\w*|sav\w*|publish\w*|flush\w*)\s+(?:\w+\s+){0,3}durably\b/i,
  /\b(?:write|rename|replace|file|sidecar|snapshot)\s+is\s+durabl/i,
  /\bfsync/i,
  /power[\s-]?loss/i,
  /crash[\s-]?safe/i,
  /\btorn\s+write/i,
  /cannot\s+leave\b.*\bno\s+content/i,
  /reaches\s+the\s+disk/i
];

/**
 * A flush actually INVOKED in the block.
 *
 * Every alternative must be a call. `writeDurable\w*` without the paren matched a writer merely
 * NAMED writeDurable, so a block that promised durability and did none of it passed as clean —
 * the exact inversion this rule exists to catch.
 */
const FLUSH =
  /\b(?:fsyncSync|fdatasyncSync|fsyncDirectory|fsyncFile)\s*\(|\b(?:writeDurable\w*|writePrivateFileDurably|writeMirrorSidecarAtomically|writeFileDurably|writePrivateFileDurably)\s*\(/;

/** A reader that answers an empty default when the bytes are unreadable. */
const EMPTY_ON_UNREADABLE = [
  /catch\s*(?:\([^)]*\))?\s*\{\s*return\s+(?:undefined|null|\{\s*\}|EMPTY\w*|\[\s*\])\s*;/,
  /catch\s*(?:\([^)]*\))?\s*\{[^}]*?return\s+(?:undefined|null|\{\s*\}|EMPTY\w*)\b/s,
  /=>\s*(?:undefined|null|\{\s*\})\s*;?\s*$/m
];

/** Read-side markers that a value is re-derived from elsewhere, so "empty" is not a loss. */
const SELF_HEALING = [
  /recover\w*From|recover\w*Seq|scanTheBody|re-?derive/i,
  /upsert\w*\(.*registryPath|re-?register/i
];

/**
 * Blank out comments and string literals while preserving every newline, so a line index computed
 * on the stripped source still points at the same line as the original. Collapsing a comment onto a
 * single space shifted every line below it and silently desynchronised the block pairing — which
 * reads as "fewer violations", the worst possible failure direction for a gate.
 */
function stripCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  const keepNewlines = (from, to) => {
    for (let k = from; k < to && k < source.length; k += 1) {
      out += source[k] === "\n" ? "\n" : " ";
    }
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      keepNewlines(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      let depth = 1;
      let k = i + 2;
      while (k < source.length && depth > 0) {
        if (source[k] === "/" && source[k + 1] === "*") { depth += 1; k += 2; }
        else if (source[k] === "*" && source[k + 1] === "/") { depth -= 1; k += 2; }
        else k += 1;
      }
      keepNewlines(i, k);
      i = k;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let k = i + 1;
      while (k < source.length) {
        if (source[k] === "\\") { k += 2; continue; }
        if (source[k] === quote) { k += 1; break; }
        k += 1;
      }
      keepNewlines(i, k);
      i = k;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Split a module into top-level function bodies plus the comment immediately above each.
 * Returns [{ name, line, body, comment }]. A block boundary is a line that starts at column 0
 * with `function`, `export function`, `async function`, `const X = (`, or a bare `}` at column 0
 * closing the previous body — crude, but it is the same heuristic the repo's other source gates
 * use, and it degrades to reporting MORE sites rather than fewer.
 */
export function extractFunctionBlocks(source) {
  const lines = source.split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (
      /^(?:export\s+)?(?:async\s+)?function\s+\w+/.test(line) ||
      /^(?:export\s+)?(?:const|let)\s+\w+\s*=\s*(?:async\s*)?\(/.test(line)
    ) {
      starts.push(i);
    }
  }
  const blocks = [];
  for (let s = 0; s < starts.length; s += 1) {
    const from = starts[s];
    const to = starts[s + 1] ?? lines.length;
    // walk back over the JSDoc / line comments directly above
    let commentFrom = from;
    while (commentFrom > 0) {
      const prev = lines[commentFrom - 1].trim();
      if (prev === "" || !(prev.startsWith("*") || prev.startsWith("//") || prev.startsWith("/*"))) break;
      commentFrom -= 1;
    }
    const nameMatch = lines[from].match(/(?:function|const|let)\s+(\w+)/);
    blocks.push({
      name: nameMatch ? nameMatch[1] : `line ${from + 1}`,
      line: from + 1,
      body: lines.slice(from, to).join("\n"),
      comment: lines.slice(commentFrom, from).join("\n")
    });
  }
  return blocks;
}

/**
 * Blank out COMMENTS only, keeping string and template literals intact.
 *
 * Rule 3 reads the staging path, and the staging path IS a template literal
 * (`` `${path}.${process.pid}.tmp` ``). Blanking literals along with comments deleted the very
 * evidence the rule exists on, so a pid-only staging site reported zero advisories. Comments are
 * the only thing that can carry a false `renameSync` or a commented-out flush, so removing exactly
 * those is sufficient.
 */
function stripComments(source) {
  let out = "";
  let i = 0;
  const keepNewlines = (from, to) => {
    for (let k = from; k < to && k < source.length; k += 1) out += source[k] === "\n" ? "\n" : " ";
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      keepNewlines(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      let depth = 1;
      let k = i + 2;
      while (k < source.length && depth > 0) {
        if (source[k] === "/" && source[k + 1] === "*") { depth += 1; k += 2; }
        else if (source[k] === "*" && source[k + 1] === "/") { depth -= 1; k += 2; }
        else k += 1;
      }
      keepNewlines(i, k);
      i = k;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Pure verdict over one module's source.
 *
 * Returns { violations, advisories, writerCount } where `violations` is Rule 1 + Rule 2 and
 * `advisories` is Rule 3. Nothing here touches the filesystem.
 */
export function classifyModule(file, source) {
  const violations = [];
  const advisories = [];
  const code = stripCommentsAndStrings(source);
  const blocks = extractFunctionBlocks(source);
  const codeBlocks = extractFunctionBlocks(code);
  // Literals intact: Rule 3 reads the staging path, which lives inside a template literal.
  const literalBlocks = extractFunctionBlocks(stripComments(source));

  /**
   * A loss declaration must sit on the WRITER.
   *
   * Module-wide was tried and is wrong: in a 4000-line file every incidental phrase matches.
   * `mirror.ts` alone contains "the marker is advisory", "a re-read gives the strict verdict",
   * "derived data, recomputed from observations" and "malformed dataset degrades to the documented
   * cold-cache behaviour" — none of which says what losing `outbox.seq.json` costs. Reading those
   * as declarations silenced the very site this guard was written for.
   *
   * Scoping to the writer costs a false positive on the caches whose declaration lives on the
   * reader (`enrollment-cache.ts`). That is the right trade: the remedy is one line next to the
   * write, it cannot be missed by a reader of that function, and an undeclared loss that is in fact
   * declared three functions away is still a contract nobody can find.
   */
  const declaresLoss = (writer) =>
    LOSS_DECLARATIONS.some((re) => re.test(writer.comment));

  const writers = blocks.filter((b) => {
    const c = codeBlocks.find((cb) => cb.line === b.line);
    return c && /renameSync\s*\(/.test(c.body);
  });

  /**
   * A reader that RE-DERIVES the value is not automatically exempt. `recoverOutboxSeqState` scans
   * the outbox body for the high-water seq, which looks self-healing until you notice that
   * `compactOutbox` has already drained that body — the recovery is what re-issues a sequence that
   * was handed out. So a recovery routine is evidence a site is worth reading, not a pass. A site
   * that genuinely survives loss says so in its own comment, which is checked below.
   */
  const mentionsRecovery = SELF_HEALING.some((re) => re.test(code));

  for (const writer of writers) {
    const codeBlock = codeBlocks.find((cb) => cb.line === writer.line);
    const codeBody = codeBlock.body;
    const literalBody = (literalBlocks.find((cb) => cb.line === writer.line) ?? codeBlock).body;
    // The DECLARATION is not a call: `function writeDurable(path)` matches a call-shaped flush
    // pattern on the name alone, which reported a block that promised durability and did none of
    // it as clean. Drop the signature line before looking for a flush.
    const bodyWithoutSignature = codeBody.replace(
      /^(?:export\s+)?(?:async\s+)?function\s+\w+|^(?:export\s+)?(?:const|let)\s+\w+\s*=/,
      ""
    );
    const hasFlush = FLUSH.test(bodyWithoutSignature);
    // A block runs to the next column-0 function, so its tail is the NEXT function's leading
    // comment. That comment describes someone else's contract and must not be read as this writer's.
    const ownLines = writer.body.split(/\r?\n/);
    while (ownLines.length > 1 && /^(?:|\*.*|\/\/.*|\/\*.*)$/.test(ownLines[ownLines.length - 1].trim())) ownLines.pop();
    const ownBody = ownLines.join("\n");
    const claims = DURABILITY_CLAIMS.some((re) => re.test(writer.comment) || re.test(ownBody));
    const truncatingStage = /writeFileSync\s*\(\s*(?:tmp|temp|temporary|staging|tempPath|tmpPath)\b/.test(codeBody);
    const pidOnlyStage = /\$\{process\.pid\}\.tmp\b|\.tmp-\$\{process\.pid\}|\$\{process\.pid\}-tmp\b/.test(literalBody);
    const exclusiveStage = /["']wx["']/.test(literalBody);
    const uuidStage = /randomUUID\(\)/.test(literalBody);

    const where = `${file}:${writer.line} ${writer.name}`;

    // Rule 2 — the comment promises durability the block does not deliver.
    if (claims && !hasFlush) {
      violations.push({
        rule: "false-durability-claim",
        site: where,
        reason:
          "the comment claims durability (durable/fsync/power-loss/torn-write) but the block contains no flush, " +
          "so a rename alone publishes bytes that may never reach the disk",
        remedy: "flush the staging handle before the rename, or drop the durability claim and declare the loss semantics"
      });
      continue;
    }

    // Rule 1 — undeclared loss on a stateful write whose reader answers an empty default.
    const readerAnswersEmpty = EMPTY_ON_UNREADABLE.some((re) => re.test(code));
    if (!hasFlush && !declaresLoss(writer) && truncatingStage && readerAnswersEmpty) {
      violations.push({
        rule: "undeclared-loss",
        site: where,
        reason:
          "stateful write-then-rename with no flush, no declared loss semantics, and a reader that answers an " +
          "empty default on unreadable input: a lost or torn write silently resets the state" +
          (mentionsRecovery ? " (this module has a recovery routine, so the recovery path is what decides whether the reset is benign)" : ""),
        remedy: "declare the loss semantics in the writer's comment, flush before the rename, or make the reader distinguish absent from corrupt"
      });
    }

    // Rule 3 — advisory, ratcheted, and evaluated INDEPENDENTLY of Rule 1: a site that must also
    // declare its loss is still a site whose staging path can be clobbered by a pid collision.
    if (!hasFlush && truncatingStage && pidOnlyStage && !exclusiveStage && !uuidStage) {
      advisories.push({
        site: where,
        reason: "staging path is pid-only and written with the truncating default: a crashed writer's leftover can be reopened and truncated by the next process that reuses the pid"
      });
    }
  }

  return { violations, advisories, writerCount: writers.length };
}

function collectSourceFiles(root) {
  const out = [];
  for (const sourceRoot of SOURCE_ROOTS) out.push(...collectSourceFilesUnder(root, join(root, sourceRoot)));
  return out;
}

function collectSourceFilesUnder(root, start) {
  const skip = new Set(["node_modules", "dist", ".next", "graphify-out", ".git", "coverage"]);
  const skipFile = (name) =>
    skip.has(name) ||
    /\.test\.[cm]?[jt]sx?$/.test(name) ||
    /\.(test|spec)\./.test(name) ||
    name === "seed.sql";
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || skipFile(entry.name)) continue;
      if (!/\.(?:ts|mjs|js|tsx)$/.test(entry.name)) continue;
      const full = join(dir, entry.name);
      // fixtures and battery scenarios are deliberately self-contained
      const rel = relative(root, full).split(sep).join("/");
      if (/(^|\/)(fixtures|battery|test|tests)\//.test(rel)) continue;
      if (rel.startsWith("fleets/")) continue;
      out.push(full);
    }
  };
  walk(start);
  return out;
}

export function classifyTree(root) {
  const violations = [];
  const advisories = [];
  let writerCount = 0;
  let fileCount = 0;
  for (const full of collectSourceFiles(root)) {
    let source;
    try {
      if (statSync(full).size > 2_000_000) continue;
      source = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const file = relative(root, full).split(sep).join("/");
    const verdict = classifyModule(file, source);
    violations.push(...verdict.violations);
    advisories.push(...verdict.advisories);
    writerCount += verdict.writerCount;
    fileCount += 1;
  }
  return { violations, advisories, writerCount, fileCount };
}

/**
 * Pure exit verdict. Returns the list of failures; empty means the gate passes.
 *
 * Rule 2 has no backlog, so any hit fails. Rules 1 and 3 must EQUAL their baseline: above is a new
 * site, below is a baseline left stale by a fix, and a stale baseline is silent headroom.
 */
export function evaluateRatchet(
  { undeclaredLoss, falseClaims, pidOnly },
  baselines = { undeclaredLoss: UNDECLARED_LOSS_BASELINE, pidOnlyStaging: PID_ONLY_STAGING_BASELINE }
) {
  const failures = [];
  if (falseClaims > 0) {
    failures.push(
      `false-durability-claim: ${falseClaims} site(s). This rule has no baseline: flush before the rename or drop the claim.`
    );
  }
  for (const [label, constant, measured, baseline] of [
    ["undeclared-loss sites", "UNDECLARED_LOSS_BASELINE", undeclaredLoss, baselines.undeclaredLoss],
    ["pid-only staging sites", "PID_ONLY_STAGING_BASELINE", pidOnly, baselines.pidOnlyStaging]
  ]) {
    if (measured > baseline) {
      failures.push(
        `${label}: ${measured}, baseline ${baseline}. A site was added: fix or declare it. Raising ${constant} is not a fix.`
      );
    } else if (measured < baseline) {
      failures.push(
        `${label}: ${measured}, baseline ${baseline}. A site was fixed: lower ${constant} to ${measured} in the same change.`
      );
    }
  }
  return failures;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const asJson = process.argv.includes("--json");
  const { violations, advisories, writerCount, fileCount } = classifyTree(root);
  const falseClaims = violations.filter((v) => v.rule === "false-durability-claim");
  const undeclaredLoss = violations.filter((v) => v.rule !== "false-durability-claim");
  const failures = evaluateRatchet({
    undeclaredLoss: undeclaredLoss.length,
    falseClaims: falseClaims.length,
    pidOnly: advisories.length
  });

  if (asJson) {
    console.log(JSON.stringify({
      violations,
      advisories,
      writerCount,
      fileCount,
      failures,
      baselines: { undeclaredLoss: UNDECLARED_LOSS_BASELINE, pidOnlyStaging: PID_ONLY_STAGING_BASELINE }
    }, null, 2));
    process.exit(failures.length > 0 ? 1 : 0);
  }

  console.log(
    `durable-write declaration guard: ${fileCount} module(s), ${writerCount} write-then-rename site(s), ` +
    `${undeclaredLoss.length}/${UNDECLARED_LOSS_BASELINE} undeclared-loss, ` +
    `${falseClaims.length}/0 false-durability-claim, ` +
    `${advisories.length}/${PID_ONLY_STAGING_BASELINE} pid-only staging`
  );
  for (const advisory of advisories) console.log(`  ADVISORY  ${advisory.site}\n            ${advisory.reason}`);

  if (violations.length > 0) {
    console.error(`\n${undeclaredLoss.length} undeclared-loss site(s) (baseline ${UNDECLARED_LOSS_BASELINE}), ${falseClaims.length} false-durability-claim site(s):`);
    for (const v of violations) {
      console.error(`  - [${v.rule}] ${v.site}\n      ${v.reason}\n      fix: ${v.remedy}`);
    }
  }
  if (failures.length > 0) {
    console.error(`\nFAILED:\n${failures.map((failure) => `  - ${failure}`).join("\n")}`);
    process.exit(1);
  }
  console.log(
    violations.length > 0
      ? "\nOK: no change. The sites listed above are the pre-existing backlog — declare or fix each one, then lower UNDECLARED_LOSS_BASELINE in the same change."
      : "OK: every stateful write-then-rename either flushes before its rename or declares what losing the file costs."
  );
  process.exit(0);
}

// Compare real paths: a checkout reached through a symlink (macOS /tmp -> /private/tmp) made the
// plain string comparison false, and a gate that silently does nothing exits 0.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) main();
