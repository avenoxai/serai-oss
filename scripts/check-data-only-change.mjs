#!/usr/bin/env node
// The cheap checks behind verify:fast's DATA-ONLY lane (`planFastGate` in scripts/verify-fast.mjs).
//
// A diff made only of `reports/backlog.md` and/or the root `.gitignore` (optionally together with
// documentation) builds nothing and runs no workspace suite. Before this lane existed such a diff ran
// the FULL gate (~34 minutes), which outlived the push connection (exit 141) and made the
// `chore(backlog): sync` closeout commit that CLAUDE.md requires expensive (PRLAND-0923-F17).
// These checks stand in for the suites, for exactly those two files and nothing else.
//
// Every check covers what a push ships AND what the suites would see:
//
//   every data file  a regular file (mode 100644 at HEAD, not a symlink on disk), valid UTF-8 with
//                    no NUL byte. No line ADDED by any commit in base..HEAD (a secret added and
//                    removed again still ships in history), nor any uncommitted added line, may
//                    carry a credential shape; a finding names the commit, line and credential
//                    class, never the matched text. Scanning commit-to-commit diffs also keeps a
//                    local clean filter from hiding committed content. The final content (HEAD and
//                    working tree) may not contain a leftover conflict marker: a line starting
//                    `<<<<<<< ` or `>>>>>>> `, or a whole-line `=======` / `||||||| ...` between an
//                    opener and a closer. A match is an obvious fixture only when its secret part
//                    STARTS with FAKE/TEST/EXAMPLE/DUMMY/PLACEHOLDER/REDACTED or is all
//                    placeholder characters: CLAUDE.md tells agents to write
//                    `sk-FAKE_TEST_TOKEN_...` and the backlog quotes it, while a real token padded
//                    with markers still starts with random characters.
//   .gitignore       the change must be purely ADDITIVE (gitignoreEditViolations): relative to the
//                    base, and from HEAD to the working tree, it may add non-negated rules,
//                    comments and blank lines, and remove comments and blank lines. Removing or
//                    editing a rule, or adding any `!` negation, is a violation; the planner sends
//                    such a diff to FULL before this checker runs. Appending ignore rules can only
//                    ignore MORE, so no enumeration of rules is needed for that guarantee.
//                    A second layer probes sentinels: MUST_STAY_IGNORED must stay ignored and
//                    MUST_NOT_BE_IGNORED must stay un-ignored, under core.ignoreCase false AND
//                    true (macOS and Linux disagree). Any tracked file that newly matches a rule is
//                    reported as a note, not a failure (re-ignoring a stray tracked file is
//                    legitimate, as 4200eb5b3 did for docs/reports/). Evaluated in a throwaway
//                    repository seeded with the root and nested .gitignore files, so neither
//                    .git/info/exclude nor the user's core.excludesFile can mask anything.
//
// Whitespace is deliberately NOT checked: the FULL pre-push gate does not check committed
// whitespace either (CI's fast job does, after the push), and a stricter data lane would only push
// the backlog sync back towards --no-verify.
//
// The planner additionally runs the existing test files that read the committed .gitignore.
// Anything this module has no check for fails closed: an unknown path is an error, never a pass.
//
// Usage: node scripts/check-data-only-change.mjs --base <rev> [--head <rev>] -- <path>...
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Credential shapes. scripts/lib/public-tree.mjs and packages/core/src/secret-patterns.ts are the
// wider registries; their path/PII shapes (an operator home directory, for one) are deliberately
// absent: the backlog cites checkout paths on purpose.
export const DATA_SECRET_PATTERNS = Object.freeze([
  ["private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/u],
  ["provider-token", /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36,})\b/u],
  ["stripe-secret-key", /(?<![A-Za-z0-9])(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})/u],
  ["supabase-access-token", /\bsbp_[A-Za-z0-9]{40,}\b/u],
  ["supabase-secret-key", /(?<![A-Za-z0-9])sb_secret_[A-Za-z0-9_-]{16,}/u],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{30,}/u],
  ["aws-access-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u],
  ["credential-url", /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s/@:]+:[^\s/@]+@/u],
  ["serai-token", /\b(?:sat|serai_pat|serai_sk)_[A-Za-z0-9_-]{32,}/u],
]);
// The non-secret prefix of each token shape, stripped before judging whether a match is a fixture.
const PUBLIC_PREFIX = /^(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|hf_|npm_|(?:sk|rk)_(?:live|test)_|whsec_|sbp_|sb_secret_|AIza|AKIA|ASIA|sat_|serai_pat_|serai_sk_)/u;
// A fixture announces itself at the START of the secret part, in upper case, exactly as CLAUDE.md
// writes it (`sk-FAKE_TEST_TOKEN_...`). A marker anywhere else, or in another case, proves nothing:
// a real token with FAKE or xxxx appended, or one that happens to start `Test`, is still real.
const FIXTURE_START = /^(?:FAKE|TEST|EXAMPLE|DUMMY|PLACEHOLDER|REDACTED)/u;
const ALL_PLACEHOLDER = /^[xX*._-]+$/u;
// A URL password is a template only when the WHOLE password is one: `<password>`,
// `[YOUR-PASSWORD]`, `${PGPASSWORD}` or `$PGPASSWORD`.
const URL_TEMPLATE_PASSWORD = /^(?:<[^<>\s]*>|\[[^[\]\s]*\]|\$\{[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*)$/u;

// Sentinels the committed root .gitignore must keep ignored: a SECOND layer behind the additive
// rule above (appending non-negated rules cannot un-ignore anything). Derived on 2026-09-24 from
// that file's rules, including each fleet campaign's re-exclusion; it is not a completeness
// guarantee, and a rule added later is covered by the additive rule, not by this list.
export const MUST_STAY_IGNORED = Object.freeze([
  // Dependencies, reference clones, build output
  "node_modules/x", "apps/web/node_modules/x", ".pnpm-store/x", "oss-research/x",
  "dist/x", "packages/core/dist/x.js", "build/x", "apps/web/.next/x", "out/x", "packages/core/tsconfig.tsbuildinfo",
  // Env / secrets, at the root and nested
  ".env", ".env.local", ".env.production", ".env.production.local", ".env.staging",
  "apps/web/.env", "apps/web/.env.local", "apps/web/.env.production.local", "supabase/.env",
  // Logs, OS and editor files
  "x.log", "apps/web/npm-debug.log.1", "pnpm-debug.log.1", "yarn-debug.log.1", "yarn-error.log.1",
  ".DS_Store", "apps/web/.DS_Store", "Thumbs.db", ".vscode/x", ".idea/x", "x.swp",
  // Test output and caches
  "coverage/x", "apps/web/coverage/x", ".nyc_output/x", "playwright-report/x", "test-results/x",
  "apps/web/playwright-report/x", "apps/web/test-results/x", ".turbo/x", ".cache/x",
  "supabase/.branches/x", "supabase/.temp/x", ".tmp/x",
  // Local Serai state
  ".serai/cache/x", ".serai/fleet/x", ".serai/lane-home/x", ".serai/context-frame-cache.json",
  "apps/cli/.serai/x", "packages/core/.serai/x",
  // Local reports (only reports/backlog.md is tracked), planning docs, personal and PII files
  "reports/x.md", "reports/x.json", "reports/x.csv", "reports/x.xlsx", "reports/sub/x.md", "docs/reports/x.md",
  "apps/cli/reports/x.md", "adrs/x.md", "prds/x.md", "agent.md", "agent.md.serai-created",
  "apps/cli/CLAUDE.md", "apps/cli/AGENTS.md",
  "scrub-replacements.txt", "docs/PRE-PUBLIC-SCRUB.md", "loops/x", "gptpro/x", "log.md",
  // Fleet exhaust, bench scratch, Python caches
  "fleets/local-campaign/x.jsonl", "fleets/templates/x.md", "fleets/self-improve/transcript.jsonl",
  ...["self-improve-tuning", "self-improve-tuning/candidates", "battery-v10", "fleet-remote-v0", "routing-v2",
    "governed-host-command-v0", "sec1-0820", "scratchpad-fix-0821", "scratchpad-fix-0821-b", "backlog-simple-0802",
    "meter-honest-0805", "session-seam-0805", "e2e-0805", "backlog-zero-0827"].map(campaign => `fleets/${campaign}/transcript.jsonl`),
  ".bench/captures/x", ".bench/verdicts/x", ".bench/history/x", ".bench/truth/x", ".bench/candidate.json",
  "apps/web/.bench/x", "packages/core/.bench/x", "integrations/hermes/__pycache__/x.txt", "x.pyc",
]);

// Paths the root .gitignore re-includes or that must stay committable: the tracked backlog, env
// templates, icons (`Icon?` swallows `icons/` under core.ignoreCase), the durable fleet
// allowlist, the frozen bench baselines and the committed project binding.
export const MUST_NOT_BE_IGNORED = Object.freeze([
  "reports/backlog.md", ".env.example", "apps/web/.env.example",
  "apps/web/public/agent-logos/small/icons/x.webp",
  "fleets/README.md", "fleets/templates/x.mjs", "fleets/self-improve/program.mjs",
  ".bench/baselines/x.json", ".serai/config.json",
]);

// Git's own conflict markers (conflict-marker-size 7). Git always writes a label after the opener
// and the closer; the separator and the diff3 base marker only count between the two, so a
// markdown setext underline of seven `=` is not a conflict.
const CONFLICT_OPEN = /^<{7} /u;
const CONFLICT_CLOSE = /^>{7} /u;
const CONFLICT_SEPARATOR = /^(?:={7}|\|{7}(?: .*)?)$/u;

// No inherited GIT_* variable reaches any git call here. A hook exports GIT_DIR (absolute from a
// linked worktree), and `git init` for the throwaway repository with it inherited re-initialises
// the REAL repository (2026-09-18). Every call discovers its repository from its cwd instead.
export function checkerGitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
}

function git(cwd, args, { env = process.env, input, ok = [0], encoding = "utf8" } = {}) {
  const result = spawnSync("git", args, { cwd, input, env: checkerGitEnv(env), encoding, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (!ok.includes(result.status)) throw new Error(`git ${args.join(" ")} failed (exit ${result.status}): ${String(result.stderr).trim()}`);
  return result;
}

const nulList = text => text.split("\0").filter(Boolean);

// The base may be a commit (the usual merge base) or Git's empty tree; both resolve to a tree.
export function resolveBaseTree(root, base, env = process.env) {
  if (typeof base !== "string" || !base.trim()) throw new Error("no comparison base (--base <rev> is required)");
  const result = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{tree}`], { env, ok: [0, 1, 128] });
  const tree = result.stdout.trim();
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/u.test(tree)) throw new Error(`comparison base ${base} does not resolve to a tree`);
  return tree;
}

// The base as a commit, or null when it is only a tree (Git's empty tree).
export function resolveBaseCommit(root, base, env = process.env) {
  const result = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`], { env, ok: [0, 1, 128] });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function resolveHeadCommit(root, head = "HEAD", env = process.env) {
  const result = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${head}^{commit}`], { env, ok: [0, 1, 128] });
  const commit = result.stdout.trim();
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/u.test(commit)) throw new Error(`head ${head} does not resolve to a commit`);
  return commit;
}

function decodeText(buffer, label) {
  if (buffer.includes(0)) return [null, [`${label}: contains a NUL byte`]];
  try { return [new TextDecoder("utf-8", { fatal: true }).decode(buffer), []]; }
  catch { return [null, [`${label}: not valid UTF-8`]]; }
}

// The working-tree file the suites would read; returns [text, problems].
export function readDataFile(root, path) {
  let stat;
  try { stat = lstatSync(resolve(root, path)); } catch { return [null, [`${path}: missing from the working tree`]]; }
  if (!stat.isFile()) return [null, [`${path}: not a regular file`]];
  return decodeText(readFileSync(resolve(root, path)), path);
}

// The committed file a push ships; returns [text, problems, blob sha].
export function readCommittedFile(root, head, path, env = process.env) {
  const entry = git(root, ["ls-tree", "-z", head, "--", path], { env }).stdout.split("\0").find(line => line.endsWith(`\t${path}`));
  if (!entry) return [null, [`${path}@HEAD: missing from the commit`], null];
  const [mode, type, sha] = entry.slice(0, entry.indexOf("\t")).split(" ");
  if (mode !== "100644" || type !== "blob") return [null, [`${path}@HEAD: not a regular file (mode ${mode})`], null];
  const [text, problems] = decodeText(git(root, ["cat-file", "blob", sha], { env, encoding: "buffer" }).stdout, `${path}@HEAD`);
  return [text, problems, sha];
}

// Added lines between the base tree and `target` (a commit, or the working tree when null), with
// their line numbers in the new file. --inter-hunk-context=0 pins one hunk per change against a
// user diff.interHunkContext; a trailing CR is dropped so CRLF files parse like LF files.
export function addedLines(root, baseTree, path, env = process.env, target = null) {
  const diff = git(root, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--inter-hunk-context=0", baseTree, ...(target ? [target] : []), "--", path], { env }).stdout;
  const added = [];
  let next = null;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    // Before the first hunk every line is header (`+++ b/<path>` included); inside a hunk an added
    // line whose content starts with `++` is still an added line.
    if (next !== null && line.startsWith("+")) { added.push({ line: next, text: line.slice(1).replace(/\r$/u, "") }); next += 1; }
  }
  return added;
}

// The part of a match that would be secret: the password of a credential URL, else the token
// minus its public prefix.
function secretPart(type, match) {
  if (type === "credential-url") return match.slice(match.indexOf("://") + 3).replace(/^[^:]*:/u, "").replace(/@$/u, "");
  return match.replace(PUBLIC_PREFIX, "");
}

export function isObviousFixture(type, match) {
  const secret = secretPart(type, match);
  if (!secret) return false;
  if (FIXTURE_START.test(secret) || ALL_PLACEHOLDER.test(secret)) return true;
  return type === "credential-url" && URL_TEMPLATE_PASSWORD.test(secret);
}

export function secretFindings(added) {
  const findings = [];
  for (const { line, text, commit } of added) {
    for (const [type, pattern] of DATA_SECRET_PATTERNS) {
      const global = new RegExp(pattern.source, `${pattern.flags}g`);
      if ([...text.matchAll(global)].some(match => !isObviousFixture(type, match[0]))) findings.push({ line, type, ...(commit ? { commit } : {}) });
    }
  }
  return findings;
}

// 1-based numbers of the lines of `text` that are real conflict markers.
export function conflictMarkerLineNumbers(text) {
  const markers = new Set();
  let open = false;
  let separators = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\r$/u, "");
    if (CONFLICT_OPEN.test(line)) { markers.add(index + 1); open = true; separators = []; }
    else if (CONFLICT_CLOSE.test(line)) {
      markers.add(index + 1);
      if (open) for (const separator of separators) markers.add(separator);
      open = false; separators = [];
    } else if (open && CONFLICT_SEPARATOR.test(line)) separators.push(index + 1);
  });
  return markers;
}

// Added lines of `text` that are conflict markers in the context of the whole file.
export function conflictMarkerLines(added, text) {
  const markers = conflictMarkerLineNumbers(text);
  return added.filter(({ line }) => markers.has(line)).map(({ line }) => line);
}

// Every line an individual commit in base..head added to `path`, with the commit and its line
// number in that commit's version. Merges are diffed against their first parent. A base that is
// only a tree (Git's empty tree) means everything reachable from head. Commit-to-commit diffs run
// no clean/textconv filter, so local attributes cannot hide committed content.
export function committedAdditions(root, baseCommit, head, path, env = process.env) {
  const range = baseCommit ? `${baseCommit}..${head}` : head;
  // --full-history: without it a merge TREESAME to its first parent prunes the side branch, and a
  // secret added and removed on that branch would never be seen.
  const log = git(root, ["log", "--full-history", "--no-show-signature", "--format=%x00%H", "--patch", "--diff-merges=first-parent",
    "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--inter-hunk-context=0", range, "--", path], { env }).stdout;
  const added = [];
  let commit = null;
  let next = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("\0")) { commit = line.slice(1).trim(); next = null; continue; }
    if (line.startsWith("diff --git ")) { next = null; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (commit && next !== null && line.startsWith("+")) { added.push({ commit, line: next, text: line.slice(1).replace(/\r$/u, "") }); next += 1; }
  }
  return added;
}

// Which of `paths` a repository whose ONLY ignore sources are `rootContent` (as the root
// .gitignore) plus `nested` ({ path, content }) would ignore. `--no-index` so tracked paths are
// evaluated too; an empty template so no info/exclude exists; core.excludesFile pinned to nothing;
// core.ignoreCase pinned, because `git init` on macOS turns it on and Linux leaves it off.
export function ignoredPaths(rootContent, nested, paths, { env = process.env, ignoreCase = false } = {}) {
  if (!paths.length) return new Set();
  const probe = mkdtempSync(join(tmpdir(), "serai-data-gitignore-"));
  try {
    git(probe, ["init", "-q", "--template="], { env });
    writeFileSync(join(probe, ".gitignore"), rootContent);
    for (const file of nested) {
      mkdirSync(dirname(join(probe, file.path)), { recursive: true });
      writeFileSync(join(probe, file.path), file.content);
    }
    const result = git(probe, ["-c", "core.excludesFile=/dev/null", "-c", `core.ignoreCase=${ignoreCase}`, "check-ignore", "--no-index", "-z", "--stdin"], { env, input: `${paths.join("\0")}\0`, ok: [0, 1] });
    return new Set(nulList(result.stdout));
  } finally { rmSync(probe, { recursive: true, force: true }); }
}

// The diff arguments both the planner and this checker use to judge a .gitignore edit.
export const GITIGNORE_DIFF_ARGS = Object.freeze(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--unified=0", "--no-renames"]);

// Violations of the additive rule in one unified=0 diff of the root .gitignore: a removed or
// edited rule line (a removed comment or blank line is fine) and any added `!` negation. Findings
// name the line, never its text. An empty list means the edit can only ignore MORE paths.
export function gitignoreEditViolations(diff) {
  const violations = [];
  let oldNext = null;
  let newNext = null;
  for (const raw of String(diff ?? "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(raw);
    if (hunk) { oldNext = Number(hunk[1]); newNext = Number(hunk[2]); continue; }
    if (oldNext === null) continue;
    // Git strips a UTF-8 byte-order mark before reading a pattern, so \uFEFF! is still a negation.
    const line = raw.slice(1).replace(/\r$/u, "").replace(/^\uFEFF/u, "");
    const rule = line.trim() !== "" && !line.startsWith("#");
    if (raw.startsWith("-")) { if (rule) violations.push(`removes or edits the rule on base line ${oldNext}`); oldNext += 1; }
    else if (raw.startsWith("+")) { if (line.startsWith("!")) violations.push(`adds a ! negation on line ${newNext}`); newNext += 1; }
  }
  return violations;
}

// `views`: the distinct .gitignore texts to judge (working tree and/or HEAD), each labelled.
export function gitignoreFindings(root, baseTree, views, env = process.env) {
  const tracked = nulList(git(root, ["ls-files", "-z", "--cached"], { env }).stdout);
  const nested = tracked.filter(path => path.endsWith("/.gitignore")).map(path => {
    try { return { path, content: readFileSync(resolve(root, path)) }; } catch { return { path, content: "" }; }
  });
  const inBase = nulList(git(root, ["ls-tree", "-z", "--name-only", baseTree, "--", ".gitignore"], { env }).stdout).includes(".gitignore");
  const baseContent = inBase ? git(root, ["cat-file", "blob", `${baseTree}:.gitignore`], { env }).stdout : "";
  const sentinels = [...new Set([...MUST_STAY_IGNORED, ...MUST_NOT_BE_IGNORED])];
  const problems = new Map();
  const newlyIgnored = new Set();
  const report = (key, ignoreCase) => { if (!problems.has(key)) problems.set(key, ignoreCase ? `${key} (with core.ignoreCase=true)` : key); };
  for (const ignoreCase of [false, true]) {
    const before = ignoredPaths(baseContent, nested, tracked, { env, ignoreCase });
    for (const { label, text } of views) {
      const after = ignoredPaths(text, nested, [...tracked, ...sentinels], { env, ignoreCase });
      for (const path of tracked) if (after.has(path) && !before.has(path)) newlyIgnored.add(path);
      for (const path of MUST_STAY_IGNORED) if (!after.has(path)) report(`${label}: ${path} is no longer ignored`, ignoreCase);
      for (const path of MUST_NOT_BE_IGNORED) if (after.has(path)) report(`${label}: ${path} is now ignored`, ignoreCase);
    }
  }
  const listed = tracked.filter(path => newlyIgnored.has(path));
  const notes = listed.length
    ? [`.gitignore: ${listed.length} tracked file(s) now match an ignore rule; they stay tracked, but a new file beside them will be ignored: ${listed.slice(0, 10).join(", ")}${listed.length > 10 ? ", ..." : ""}`]
    : [];
  return { problems: [...problems.values()], notes, newlyIgnored: listed, tracked: tracked.length };
}

const secretProblem = (label, finding) => `${label}:${finding.line}: added line matches the ${finding.type} credential shape (text withheld)`;
const markerProblem = (label, line) => `${label}:${line}: added line is a leftover conflict marker`;

// Both views of one data file. Committed content: every commit's added lines for secrets, the
// net base..HEAD additions for conflict markers (a marker fixed later in the range is gone from
// what lands). Uncommitted content: HEAD..working tree additions for both. File-level problems and
// the final-content label use the plain `<path>` when HEAD and the working tree hold the same
// bytes, and `<path>@HEAD` for HEAD otherwise; a commit's findings are labelled `<path>@<sha12>`.
function commonChecks(root, base, head, path, env) {
  const [committedText, committedProblems, committedSha] = readCommittedFile(root, head, path, env);
  const [worktreeText, worktreeProblems] = readDataFile(root, path);
  const worktreeSha = worktreeText === null ? null : git(root, ["hash-object", "--no-filters", "--", path], { env }).stdout.trim();
  const identical = committedSha !== null && committedSha === worktreeSha;
  const problems = [...worktreeProblems, ...(identical ? [] : committedProblems)];
  const views = [];
  let scanned = 0;
  if (committedText !== null) {
    const label = identical ? path : `${path}@HEAD`;
    const history = committedAdditions(root, base.commit, head, path, env);
    scanned += history.length;
    for (const finding of secretFindings(history)) problems.push(secretProblem(`${path}@${finding.commit.slice(0, 12)}`, finding));
    for (const line of conflictMarkerLines(addedLines(root, base.tree, path, env, head), committedText)) problems.push(markerProblem(label, line));
    views.push({ label, text: committedText });
  }
  if (worktreeText !== null && !identical) {
    const local = addedLines(root, head, path, env);
    scanned += local.length;
    for (const finding of secretFindings(local)) problems.push(secretProblem(path, finding));
    for (const line of conflictMarkerLines(local, worktreeText)) problems.push(markerProblem(path, line));
    views.push({ label: path, text: worktreeText });
  }
  return { views, problems, added: scanned, committedOk: committedText !== null, worktreeOk: worktreeText !== null, identical };
}

// One entry per data file verify:fast's data-only lane accepts. Keys must equal the planner's
// DATA_ONLY_FILES exactly (scripts/check-data-only-change.test.mjs pins that).
export const DATA_FILE_CHECKS = Object.freeze({
  "reports/backlog.md": (root, base, head, env) => {
    const result = commonChecks(root, base, head, "reports/backlog.md", env);
    return { problems: result.problems, notes: [], summary: `${result.added} added line(s) scanned` };
  },
  ".gitignore": (root, base, head, env) => {
    const result = commonChecks(root, base, head, ".gitignore", env);
    if (!result.views.length) return { problems: result.problems, notes: [], summary: "unreadable" };
    // Only views that are regular files are diffed: a symlink or missing file already failed above.
    const edits = [
      ...(result.committedOk ? gitignoreEditViolations(git(root, [...GITIGNORE_DIFF_ARGS, base.tree, head, "--", ".gitignore"], { env }).stdout) : []),
      ...(result.committedOk && result.worktreeOk && !result.identical ? gitignoreEditViolations(git(root, [...GITIGNORE_DIFF_ARGS, head, "--", ".gitignore"], { env }).stdout) : []),
    ].map(violation => `.gitignore: not purely additive: ${violation}`);
    const ignore = gitignoreFindings(root, base.tree, result.views, env);
    return { problems: [...result.problems, ...edits, ...ignore.problems], notes: ignore.notes, summary: `${result.added} added line(s) scanned; ${ignore.tracked} tracked path(s) re-evaluated` };
  },
});

export function checkDataOnlyChange({ root = repoRoot, base, head = "HEAD", paths, env = process.env }) {
  const refuse = problems => ({ ok: false, results: [], problems, notes: [] });
  if (!Array.isArray(paths) || !paths.length) return refuse(["no data files named"]);
  const unknown = paths.filter(path => !Object.hasOwn(DATA_FILE_CHECKS, path));
  if (unknown.length) return refuse(unknown.map(path => `${path}: no data-only check is defined for this path`));
  let baseRef, headCommit;
  try {
    baseRef = { tree: resolveBaseTree(root, base, env), commit: resolveBaseCommit(root, base, env) };
    headCommit = resolveHeadCommit(root, head, env);
  } catch (error) { return refuse([error.message]); }
  const results = [...new Set(paths)].map(path => ({ path, ...DATA_FILE_CHECKS[path](root, baseRef, headCommit, env) }));
  const problems = results.flatMap(result => result.problems);
  return { ok: problems.length === 0, results, problems, notes: results.flatMap(result => result.notes) };
}

export function parseArguments(argv) {
  const separator = argv.indexOf("--");
  const options = separator === -1 ? argv : argv.slice(0, separator);
  const paths = separator === -1 ? [] : argv.slice(separator + 1);
  const parsed = { base: undefined, head: "HEAD", paths };
  for (let index = 0; index < options.length; index += 1) {
    const flag = options[index];
    if ((flag === "--base" || flag === "--head") && index + 1 < options.length) { parsed[flag.slice(2)] = options[index + 1]; index += 1; }
    else throw new Error(`unknown argument: ${flag}`);
  }
  return parsed;
}

// Node resolves symlinks for the main module, so compare real paths: invoked through a symlinked
// directory (macOS /tmp, /var), a plain comparison would silently skip every check and exit 0.
const invokedPath = () => { try { return realpathSync(process.argv[1]); } catch { return resolve(process.argv[1]); } };
if (process.argv[1] && invokedPath() === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { base, head, paths } = parseArguments(process.argv.slice(2));
    // The checkout the command runs in (verify:fast spawns it at the repository root).
    const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).stdout.trim();
    const outcome = checkDataOnlyChange({ root, base, head, paths });
    for (const result of outcome.results) console.log(`check-data-only-change: ${result.path}: ${result.problems.length ? "FAILED" : "ok"} (${result.summary})`);
    for (const note of outcome.notes ?? []) console.log(`check-data-only-change: note: ${note}`);
    for (const problem of outcome.problems) console.error(`check-data-only-change: ${problem}`);
    if (!outcome.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`check-data-only-change: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
