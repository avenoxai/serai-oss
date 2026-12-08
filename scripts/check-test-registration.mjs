#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  selectStandaloneTests,
  STANDALONE_GATE,
  STANDALONE_RUNNER_COMMAND
} from "./run-standalone-tests.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "..");

export const KNOWN_GATES = Object.freeze([
  "fast",
  "package",
  "standalone",
  "python",
  "e2e",
  "db-live",
  "release"
]);

// Registration is not coverage. A registry entry only means something if the gate it names
// actually executes the file, so every gate is classified: either this checker proves
// executability mechanically, or it carries a written reason why it does not yet.
export const EXECUTABILITY_VERIFIED_GATES = Object.freeze([
  "db-live",
  "e2e",
  "fast",
  "package",
  "python",
  "release",
  "standalone"
]);

// Empty on purpose: every known gate now carries a mechanical proof below. A gate may be parked
// here with a written reason instead of a proof, but nothing may pass unclassified — the invariant
// test pairs this map with EXECUTABILITY_VERIFIED_GATES against KNOWN_GATES, so a new gate that is
// neither proven nor explained fails.
export const EXECUTABILITY_UNVERIFIED_GATES = Object.freeze({});

// Gates whose runner is a hand-typed file list inside a script. That is the exact shape that let
// the standalone gate go dark for eight files, so a registered entry only counts here when the
// runner's source actually names it — otherwise an entry relabelled into one of these gates goes
// dark while the registry still reports it covered.
export const LITERAL_LIST_GATE_RUNNERS = Object.freeze({
  fast: "scripts/quality-fast.mjs",
  "db-live": "scripts/db-quality-ratchet.mjs"
});

// Gates whose runner is a package.json script rather than a file list. "The script names the gate"
// is not proof either: the script has to hand the file to something that RUNS it. Each command in
// the script is parsed (see commandExecutionTargets) and an entry only passes when some command
// executes it — a pytest path that contains it, a `node --test`/`node <script>` argument, a vitest
// glob. A command shape this parser does not understand proves nothing and the entry fails, so a
// file relabelled into one of these gates goes red instead of going dark behind the label.
export const SCRIPT_GATE_RUNNERS = Object.freeze({
  python: "test:python",
  release: "verify:release"
});

// Gates whose runner delegates to Playwright. Playwright owns discovery through its own config, so
// there is no path list to compare an entry against — but there IS a chain to follow, and following
// it is what turns the label into a proof: the root script must hand off to exactly one
// `pnpm --filter <package> <script>`, that workspace script must run a whole-tree `playwright test`,
// and that workspace's Playwright config must declare one literal `testDir` and override neither
// `testMatch` nor `testIgnore`. Only then is the tree Playwright collects known, and an entry passes
// when it lives in that tree under a name Playwright's default `testMatch` picks up. Any hop that
// cannot be read fails the entry closed (see playwrightDiscoveryTree), so relabelling a file into
// `e2e` goes red instead of going dark behind the label.
export const PLAYWRIGHT_GATE_RUNNERS = Object.freeze({
  e2e: "test:e2e"
});

// A gate is only real if some command runs its runner. The standalone gate went dark for eight
// files precisely because its runner was a hand-typed file list inside package.json's `test`
// script, which nothing compared against the registry.
//
// Built lazily, not as a module-scope const: scripts/run-standalone-tests.mjs imports this module
// back, and reading its exports during this body's evaluation would fault whenever the runner is
// the process entry point.
export function gateWiring() {
  return Object.freeze({
    [STANDALONE_GATE]: Object.freeze({
      script: "test",
      // Compare decoded arguments, never runner text embedded in another command's argument.
      argv: Object.freeze(["node", "scripts/run-standalone-tests.mjs"]),
      requirement: `${STANDALONE_RUNNER_COMMAND} unconditionally, \`&&\`-chained so its failure stops the script (a trailing \`--list\`, \`|| true\` or \`;\` does not count)`
    })
  });
}

const EXCLUDED_SEGMENTS = new Set([
  "fixture",
  "fixtures",
  "checker-fixtures",
  "__pycache__",
  "node_modules",
  "dist",
  ".next"
]);

export function isTrackedTestPath(path) {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const segments = normalized.split("/");
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return false;
  const basename = segments.at(-1) ?? "";
  return (
    basename.endsWith(".test.ts") ||
    basename.endsWith(".test.tsx") ||
    basename.endsWith(".test.mjs") ||
    basename.endsWith(".spec.ts") ||
    basename.endsWith(".spec.tsx") ||
    basename.endsWith("_test.py") ||
    (basename.startsWith("test_") && basename.endsWith(".py"))
  );
}

export function discoverTrackedTests({ root = repoRoot, trackedPaths } = {}) {
  let paths = trackedPaths;
  if (paths === undefined) {
    const result = spawnSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`git ls-files failed with exit code ${result.status}: ${result.stderr.trim()}`);
    }
    paths = result.stdout.split("\0").filter(Boolean);
  }
  return [...new Set(paths.map((path) => path.replaceAll("\\", "/")))]
    .filter(isTrackedTestPath)
    .sort();
}

export function loadTestRegistry(path = resolve(repoRoot, "scripts", "test-registry.json")) {
  const registry = JSON.parse(readFileSync(path, "utf8"));
  if (
    !registry ||
    registry.schemaVersion !== 1 ||
    !registry.entries ||
    typeof registry.entries !== "object" ||
    Array.isArray(registry.entries)
  ) {
    throw new Error("scripts/test-registry.json must contain schemaVersion 1 and an entries object");
  }
  for (const [file, gate] of Object.entries(registry.entries)) {
    if (!file || typeof gate !== "string") {
      throw new Error("scripts/test-registry.json entries must map non-empty file paths to gate names");
    }
  }
  return registry;
}

// Minimal glob support for the two shapes this checker reads: pnpm workspace globs
// ("apps/*") and vitest include globs ("test/**/*.test.ts"). Anything richer is not silently
// approximated — an unmatched entry is reported, never assumed runnable.
export function globToRegExp(glob) {
  let pattern = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    // Wildcards match dot-directories and dotfiles, because vitest's globber does. vitest calls
    // tinyglobby with `dot: true` (vitest 3.2.7 dist globFiles), overriding tinyglobby's default,
    // so `test/**/*.test.ts` collects `test/.hidden/x.test.ts` and `test/.dotfile.test.ts` —
    // confirmed by running `vitest list` against a fixture holding both. A leading-dot guard here
    // would report a correctly-registered file `unexecutable` for a gate that does run it.
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const skipsSeparator = glob[index + 2] === "/";
        pattern += skipsSeparator ? "(?:.*/)?" : ".*";
        index += skipsSeparator ? 2 : 1;
        continue;
      }
      pattern += "[^/]*";
      continue;
    }
    if (char === "?") {
      pattern += "[^/]";
      continue;
    }
    pattern += char.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "u");
}

export function parseWorkspaceGlobs(manifest) {
  const lines = manifest.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^packages\s*:/u.test(line));
  if (start === -1) throw new Error("pnpm-workspace.yaml has no packages: list");
  const globs = [];
  for (const line of lines.slice(start + 1)) {
    const entry = /^\s+-\s*(.+?)\s*$/u.exec(line);
    if (!entry) {
      if (line.trim() === "" || line.startsWith(" ")) continue;
      break;
    }
    globs.push(entry[1].replace(/^["']|["']$/gu, ""));
  }
  if (!globs.length) throw new Error("pnpm-workspace.yaml packages: list is empty");
  return globs;
}

export function discoverWorkspaces({ root = repoRoot, manifest } = {}) {
  const source = manifest ?? readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8");
  const directories = new Set();
  for (const glob of parseWorkspaceGlobs(source)) {
    const segments = glob.split("/");
    const wildcardIndex = segments.findIndex((segment) => segment.includes("*"));
    if (wildcardIndex === -1) {
      if (existsSync(resolve(root, glob, "package.json"))) directories.add(glob);
      continue;
    }
    const parent = segments.slice(0, wildcardIndex).join("/");
    const parentPath = parent ? resolve(root, parent) : resolve(root);
    if (!existsSync(parentPath)) continue;
    const matcher = globToRegExp(glob);
    for (const entry of readdirSync(parentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = parent ? `${parent}/${entry.name}` : entry.name;
      if (!matcher.test(candidate)) continue;
      if (existsSync(resolve(root, candidate, "package.json"))) directories.add(candidate);
    }
  }
  return [...directories].sort();
}

export function readWorkspacePackageName(workspace, { root = repoRoot } = {}) {
  const manifestPath = resolve(root, workspace, "package.json");
  if (!existsSync(manifestPath)) return null;
  const name = JSON.parse(readFileSync(manifestPath, "utf8")).name;
  return typeof name === "string" && name.length ? name : null;
}

export function normalizeRepoPath(path) {
  return path.replaceAll("\\", "/").replace(/^\.\/+/u, "");
}

// `node --check <file>` parses the file and exits. It proves the file is syntactically valid and
// nothing else — no test in it ever runs. Every mention-based proof below therefore blanks the
// argument a `--check` governs before looking for the file, so a script that only syntax-checks an
// entry reads as what it is: a gate that does not run it.
const SYNTAX_CHECK_FLAGS = Object.freeze(["--check", "-c"]);
const ARGUMENT_GLUE = new Set(['"', "'", "`", ",", " ", "\t", "\r", "\n"]);
const ARGUMENT_TERMINATORS = new Set(["]", ")", "}", ";", "&", "|", ">", "<"]);

const SHELL_LINE_BREAKS = new Set(["\n", "\r"]);
// Characters that open an argument list without being part of a token.
const ARGUMENT_OPENERS = new Set(["[", "("]);

/**
 * Is the token right before this offset the `node` program? `-c` is node's short `--check`, but it
 * is also half the CLI world's `--config` flag, and this strip works on raw source rather than on
 * argv — so the short form is only honoured where node is visibly the program being invoked
 * (`node -c x.mjs`, `run("node", ["-c", "x.mjs"])`). Otherwise a `vitest -c vitest.config.ts` would
 * blank the rest of that command and report a runnable entry unexecutable.
 */
function precededByNodeProgram(source, at) {
  let index = at - 1;
  while (index >= 0 && (ARGUMENT_GLUE.has(source[index]) || ARGUMENT_OPENERS.has(source[index]))) {
    index -= 1;
  }
  const end = index + 1;
  while (
    index >= 0 &&
    !ARGUMENT_GLUE.has(source[index]) &&
    !ARGUMENT_TERMINATORS.has(source[index]) &&
    !ARGUMENT_OPENERS.has(source[index])
  ) {
    index -= 1;
  }
  const token = source.slice(index + 1, end);
  return token === "node" || token === "nodejs" || token.endsWith("/node");
}

/**
 * Every place a standalone node `--check` / `-c` governs arguments, as offsets into the source.
 * `value` is the first governed token that is not itself a flag — the thing node would parse.
 *
 * A span reaches to the end of the enclosing array literal or shell command, not merely to the next
 * token: `run("node", ["--check", "--experimental-vm-modules", "x.test.mjs"])` runs nothing in
 * x.test.mjs either, so blanking only the token right after the flag would have left that mention
 * standing and counted a syntax check as a run. A flag written inside quotes is an array element
 * (`["--check", …]`), where a newline is ordinary whitespace and a bracket ends the argument list;
 * an unquoted one is shell, where a newline ends the command.
 *
 * A trailing `--check` that is the script's OWN flag governs nothing — in
 * `run("node", ["scripts/surface-parity-inventory.mjs", "--check"])` the next thing after the flag
 * is a terminator, not an argument — so that execution still counts.
 */
function syntaxCheckSpans(source) {
  const spans = [];
  for (const flag of SYNTAX_CHECK_FLAGS) {
    let from = 0;
    for (;;) {
      const at = source.indexOf(flag, from);
      if (at === -1) break;
      from = at + flag.length;
      const before = at === 0 ? "" : source[at - 1];
      // `--check` must stand alone: not `--check=x`, not the tail of `--no-check`, not `-c` inside
      // a longer word.
      if (before && !ARGUMENT_GLUE.has(before) && !ARGUMENT_TERMINATORS.has(before)) continue;
      const after = source[from];
      if (after !== undefined && !ARGUMENT_GLUE.has(after) && !ARGUMENT_TERMINATORS.has(after)) {
        continue;
      }
      if (flag === "-c" && !precededByNodeProgram(source, at)) continue;
      const quoted = before === '"' || before === "'" || before === "`";
      const isGlue = (char) => ARGUMENT_GLUE.has(char) && (quoted || !SHELL_LINE_BREAKS.has(char));
      const isStop = (char) =>
        ARGUMENT_TERMINATORS.has(char) || (!quoted && SHELL_LINE_BREAKS.has(char));
      let start = from;
      while (start < source.length && isGlue(source[start])) start += 1;
      if (start >= source.length || isStop(source[start])) continue;
      let stop = start;
      while (stop < source.length && !isStop(source[stop])) stop += 1;
      let value = null;
      let cursor = start;
      while (cursor < stop) {
        while (cursor < stop && isGlue(source[cursor])) cursor += 1;
        let end = cursor;
        while (end < stop && !isGlue(source[end])) end += 1;
        const token = source.slice(cursor, end);
        cursor = end;
        if (!token || token.startsWith("-")) continue;
        value = token;
        break;
      }
      spans.push({ start, stop, value });
      from = stop;
    }
  }
  return spans;
}

/**
 * Blank out every argument a `node --check` governs, keeping the source's length (and therefore
 * every other offset) intact. Handles both shapes this repo writes: the JS array literal
 * (`run("node", ["--check", "scripts/x.mjs"])`) and the shell string (`node --check scripts/x.mjs`).
 */
export function stripSyntaxOnlyChecks(source) {
  let out = source;
  for (const { start, stop } of syntaxCheckSpans(source)) {
    out = out.slice(0, start) + " ".repeat(stop - start) + out.slice(stop);
  }
  return out;
}

/**
 * True when a `node --check` in this source is aimed at a computed value rather than a written
 * path — `for (const file of FILES) run("node", ["--check", file])`, the natural refactor of a
 * column of identical `--check` lines. The file names then live in a list somewhere else in the
 * source, and a mention cannot tell a list that is syntax-checked apart from a list that is run, so
 * the whole runner stops proving anything by mention and its gate fails closed.
 */
export function hasComputedSyntaxCheck(source) {
  return syntaxCheckSpans(source).some(
    ({ value }) => value !== null && !value.includes("/") && !value.includes(".")
  );
}

/**
 * Split a package.json script into the argument vectors it hands to child processes. Quoting is
 * honoured; only fail-propagating `&&` chains are accepted. Anything richer (subshells, redirects,
 * variable expansion) is not approximated — it yields no commands, so unproven control flow never supplies a passing proof.
 */
export function splitShellCommands(command) {
  const commands = [];
  let current = [];
  let token = "";
  let quoted = false;
  let quote = null;
  const endToken = () => {
    if (token.length || quoted) current.push(token);
    token = "";
    quoted = false;
  };
  const endCommand = () => {
    endToken();
    if (current.length) commands.push(current);
    current = [];
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote) {
      if (quote === '"' && /[$`\\]/u.test(char)) return [];
      if (char === quote) quote = null;
      else token += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      quoted = true;
      continue;
    }
    if (command.startsWith("&&", index)) {
      endToken();
      if (!current.length || !command.slice(index + 2).trim()) return [];
      endCommand();
      index += 1;
      continue;
    }
    if (/[;|&\n<>$`\\()#{}~*?\[\]]/u.test(char)) return [];
    if (/\s/u.test(char)) {
      endToken();
      continue;
    }
    token += char;
  }
  if (quote) return [];
  endCommand();
  if (commands.some(argv => /^(?:exit|exec|eval|source|return|trap|alias|unalias|set|unset|export|\.)$/u.test(argv[0]))) return [];
  return commands;
}

// Only known external prerequisites preserve cwd/control flow in a successful && chain.
// Stop at an unsupported wrapper/builtin: `command exit 0` must not certify a later runner.
function provableShellCommands(command) {
  const proven = [];
  for (const argv of splitShellCommands(command)) {
    const program = basename(normalizeRepoPath(argv[0] ?? ""));
    if (!/^(?:node|nodejs|python(?:3(?:\.\d+)?)?|pytest|py\.test|vitest|playwright|pnpm|true|false|:)$/u.test(program)) break;
    proven.push(argv);
  }
  return proven;
}

// Explicit execution grammar. Custom loaders/preloads/reporters and env files can themselves
// exit or alter test selection, so their mere argument consumption cannot establish execution.
const NODE_VALUE_FLAGS = new Map([
  ["--import", value => value === "tsx"],
  ["--require", value => /^(?:node:)?fs$/u.test(value)],
  ["-r", value => /^(?:node:)?fs$/u.test(value)],
  ["--test-reporter", value => /^(?:spec|tap|dot|junit|lcov)$/u.test(value)],
  ["--max-old-space-size", value => /^[1-9]\d*$/u.test(value)]
]);
const NODE_BOOLEAN_FLAGS = new Set(["--no-warnings", "--trace-warnings", "--experimental-vm-modules"]);
// Reporter names resolve to code. Only these installed builtin names prove execution;
// output destinations are separate path values, never evidence that a reporter is safe.
const VITEST_REPORTERS = new Set([
  "default", "basic", "blob", "verbose", "dot", "json", "tap", "tap-flat", "junit",
  "hanging-process", "github-actions"
]);
const PLAYWRIGHT_REPORTERS = new Set([
  "list", "line", "dot", "json", "junit", "null", "github", "html", "blob"
]);
// Finite -W grammar: an exact action, optionally followed by ::<builtin warning category>.
// No message/module/line fields, abbreviations or dotted categories (which Python imports).
const PYTHON_WARNING_FILTER = /^(?:default|error|ignore|always|module|once)(?:::(?:Warning|UserWarning|DeprecationWarning|PendingDeprecationWarning|SyntaxWarning|RuntimeWarning|FutureWarning|ImportWarning|UnicodeWarning|BytesWarning|ResourceWarning))?$/u;
const PYTEST_VALUE_FLAGS = new Set(["--junitxml", "--tb", "--color", "--capture"]);
const PYTEST_BOOLEAN_FLAGS = new Set(["-q", "-v", "-s", "--quiet", "--verbose", "--disable-warnings"]);
// pytest's default `python_files`. Pointing pytest at a directory collects only these, so a
// directory match is proof for `test_x.py` / `x_test.py` and for nothing else in that tree.
const PYTEST_FILE_PATTERNS = Object.freeze([/^test_[^/]*\.py$/u, /^[^/]*_test\.py$/u]);

export function matchesPytestDiscovery(file) {
  const name = basename(normalizeRepoPath(file));
  return PYTEST_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

// pytest's default `norecursedirs`: '*.egg', '.*', '_darcs', 'build', 'CVS', 'dist',
// 'node_modules', 'venv', '{arch}'. Collection never descends into these, so a `test_x.py` under
// one of them is NOT collected even though it sits inside the tree pytest was pointed at.
const PYTEST_NORECURSE_NAMES = new Set([
  "_darcs",
  "build",
  "CVS",
  "dist",
  "node_modules",
  "venv",
  "{arch}"
]);

export function pytestSkipsDirectory(segment) {
  return segment.startsWith(".") || segment.endsWith(".egg") || PYTEST_NORECURSE_NAMES.has(segment);
}

function positionalsAfterFlags(args, valueFlags, booleanFlags) {
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") return positionals.concat(args.slice(index + 1));
    if (!arg.startsWith("-")) { positionals.push(arg); continue; }
    if (booleanFlags.has(arg)) continue;
    const flag = arg.split("=", 1)[0];
    if (!valueFlags.has(flag)) return null;
    const value = arg.includes("=") ? arg.slice(flag.length + 1) : args[++index];
    if (!value || value.startsWith("-")) return null;
  }
  return positionals;
}

function nodeExecutionTargets(args) {
  let syntaxOnly = false;
  let testMode = false;
  let optionsEnded = false;
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!optionsEnded && arg === "--") { optionsEnded = true; continue; }
    if (!optionsEnded && arg.startsWith("-")) {
      if (SYNTAX_CHECK_FLAGS.includes(arg)) { syntaxOnly = true; continue; }
      if (arg === "--test") { testMode = true; continue; }
      if (NODE_BOOLEAN_FLAGS.has(arg)) continue;
      const flag = arg.split("=", 1)[0];
      if (flag === "-r" && arg !== "-r") return null;
      const validate = NODE_VALUE_FLAGS.get(flag);
      if (!validate) return null;
      const value = arg.includes("=") ? arg.slice(flag.length + 1) : args[++index];
      if (!value || !validate(value)) return null;
      continue;
    }
    if (arg === "-" || (testMode && arg.startsWith("-"))) return null;
    positionals.push(arg);
    // Node stops parsing options at the first path, including in --test mode. Later flags
    // are paths (and generally errors), never switches this checker may silently remove.
    if (!testMode) break;
    optionsEnded = true;
  }
  if (!positionals.length) return null;
  if (syntaxOnly) return { runner: "node --check", exact: [], globs: [], pytestPaths: [] };
  return { runner: testMode ? "node --test" : "node", exact: positionals, globs: [], pytestPaths: [] };
}

function pytestExecutionTargets(args) {
  const paths = positionalsAfterFlags(args, PYTEST_VALUE_FLAGS, PYTEST_BOOLEAN_FLAGS);
  if (!paths) return null;
  return { runner: "pytest", exact: [], globs: [], pytestPaths: paths };
}

function pythonExecutionTargets(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      const file = args[index + 1];
      return file && file !== "-" ? { runner: "python", exact: [file], globs: [], pytestPaths: [] } : null;
    }
    if (arg === "-m") {
      const moduleName = args[index + 1];
      const rest = args.slice(index + 2);
      if (moduleName === "pytest") return pytestExecutionTargets(rest);
      if (moduleName !== "unittest") return null;
      const paths = positionalsAfterFlags(rest, new Set(), new Set(["-q", "-v", "--quiet", "--verbose"]));
      if (!paths?.length || paths[0] === "discover") return null;
      return { runner: "python -m unittest", exact: paths, globs: [], pytestPaths: [] };
    }
    if (arg.startsWith("-")) {
      if (arg === "-" || arg.startsWith("--")) return null;
      // Python clusters flags. W/X consume the rest of this argument (or the next one),
      // so c/m in a warning value is harmless, but -Icpass is an inline program.
      for (let offset = 1; offset < arg.length; offset += 1) {
        const flag = arg[offset];
        if ("BEIsSu".includes(flag)) continue;
        if (flag !== "W" && flag !== "X") return null;
        const value = arg.slice(offset + 1) || args[++index];
        if (!value || value.startsWith("-")) return null;
        if (flag === "X" && !/^(?:dev|utf8(?:=[01])?|faulthandler)$/u.test(value)) return null;
        if (flag === "W" && !PYTHON_WARNING_FILTER.test(value)) return null;
        break;
      }
      continue;
    }
    return { runner: "python", exact: [arg], globs: [], pytestPaths: [] };
  }
  return null;
}

function vitestExecutionTargets(args) {
  // Vitest positional filters are literal substrings, NOT globs. Only the finite run
  // subcommand and output-only options prove execution without narrowing test selection.
  if (args[0] !== "run") return null;
  const filters = [];
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") continue;
    if (arg === "--reporter" || arg.startsWith("--reporter=")) {
      const value = arg === "--reporter" ? args[++index] : arg.slice("--reporter=".length);
      if (!VITEST_REPORTERS.has(value)) return null;
      continue;
    }
    if (arg === "--outputFile") {
      if (!args[++index] || args[index].startsWith("-")) return null;
      continue;
    }
    if (/^--outputFile=.+/u.test(arg)) continue;
    if (arg.startsWith("-") || /[*?{}[\]]/u.test(arg)) return null;
    filters.push(arg);
  }
  return { runner: "vitest", exact: [], globs: filters, pytestPaths: [] };
}

/**
 * What does this one command actually execute? Returns null when the command is not a runner this
 * parser understands — the caller treats that as "proves nothing", never as "fine".
 */
export function commandExecutionTargets(argv) {
  if (!argv.length) return null;
  const program = basename(normalizeRepoPath(argv[0]));
  const args = argv.slice(1);
  if (program === "node" || program === "nodejs") return nodeExecutionTargets(args);
  if (program === "python" || program === "python3" || /^python3\.\d+$/u.test(program)) {
    return pythonExecutionTargets(args);
  }
  if (program === "pytest" || program === "py.test") return pytestExecutionTargets(args);
  if (program === "vitest") return vitestExecutionTargets(args);
  return null;
}

function isDirectoryPath(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Does this single command run this file? */
export function commandRunsFile(argv, file, { root = repoRoot } = {}) {
  const targets = commandExecutionTargets(argv);
  if (!targets) return false;
  const wanted = normalizeRepoPath(file);
  if (targets.runner === "node" || targets.runner === "node --test") {
    const path = resolve(root, wanted);
    // Node cannot execute Vitest's suite API outside Vitest's worker context.
    if (existsSync(path) && /(?:from\s*|import\s*\(|require\s*\()["']vitest["']/u.test(readFileSync(path, "utf8"))) return false;
  }
  if (targets.exact.some((target) => normalizeRepoPath(target) === wanted)) return true;
  if (targets.runner === "vitest" && targets.globs.some((filter) => wanted.includes(normalizeRepoPath(filter)))) {
    const workspace = discoverWorkspaces({ root }).find((candidate) => wanted.startsWith(`${candidate}/`));
    if (!workspace || !existsSync(resolve(root, wanted))) return false;
    const includes = readVitestIncludeGlobs(workspace, { root });
    return Boolean(includes?.some((glob) => globToRegExp(glob).test(wanted.slice(workspace.length + 1))));
  }
  for (const path of targets.pytestPaths) {
    const target = normalizeRepoPath(path);
    if (target === wanted) return true;
    const tree = target.endsWith("/")
      ? target
      : isDirectoryPath(resolve(root, target))
        ? `${target}/`
        : null;
    // Aimed at a directory, pytest collects only its default `python_files` shapes, so membership
    // in the tree is proof for those names and for nothing else that happens to live there — and
    // not even for those when a directory on the way down is one pytest never recurses into.
    if (!tree || !wanted.startsWith(tree) || !matchesPytestDiscovery(wanted)) continue;
    const descent = wanted.slice(tree.length).split("/").slice(0, -1);
    if (!descent.some(pytestSkipsDirectory)) return true;
  }
  return false;
}

/** Does any command in this package.json script run this file? */
export function scriptRunsFile(command, file, { root = repoRoot } = {}) {
  if (typeof command !== "string" || !command.trim()) return false;
  for (const argv of provableShellCommands(command)) {
    if (commandRunsFile(argv, file, { root })) return true;
  }
  return false;
}

export function readRootScripts({ root = repoRoot, scripts } = {}) {
  if (scripts) return scripts;
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  return manifest.scripts ?? {};
}

/**
 * Does a literal-list runner name this file? Two naming shapes are accepted, because both are used
 * in the real gates: the repo-relative path (`node scripts/check-test-registration.mjs`) and, for a
 * file inside a pnpm workspace, its workspace-relative path alongside that workspace's package name
 * (`--filter @serai/core test -- test/ci-workflow.test.ts`).
 *
 * A `node --check <file>` mention does NOT count: it is a syntax check, the file's tests never run,
 * and a gate runner may syntax-check many more scripts than it executes — so counting those
 * mentions would let a file that is only parsed be registered `fast` and go dark behind a green
 * check. (scripts/quality-fast.mjs now hands its parse-only inventory to
 * scripts/check-javascript-syntax.mjs, which is not a gate runner this function reads, so the fast
 * runner itself names only files it executes.) A runner that `--check`s a COMPUTED list proves nothing at all here: the
 * paths then sit in a list this function cannot tell apart from a list of files the runner
 * executes, so it refuses the whole source rather than reading that list as coverage.
 *
 * This proves the runner MENTIONS the file in a non-syntax-check position; it does not parse argv,
 * so a workspace-relative path paired with the wrong `--filter` would still pass. The failure it
 * closes is the one that produced C12: an entry that no runner names at all, which a
 * registration-only check reports as covered.
 */
export function runnerNamesFile(rawSource, file, { root = repoRoot, workspaces } = {}) {
  if (hasComputedSyntaxCheck(rawSource)) return false;
  const source = stripSyntaxOnlyChecks(rawSource);
  if (source.includes(file)) return true;
  const candidates = workspaces ?? discoverWorkspaces({ root });
  const workspace = candidates
    .filter((candidate) => file.startsWith(`${candidate}/`))
    .sort((left, right) => right.length - left.length)[0];
  if (!workspace) return false;
  const packageName = readWorkspacePackageName(workspace, { root });
  if (!packageName || !source.includes(packageName)) return false;
  return source.includes(file.slice(workspace.length + 1));
}

// Fails closed: an unreadable or unparseable vitest config throws rather than letting the
// package gate be assumed executable.
export function readVitestIncludeGlobs(workspace, { root = repoRoot } = {}) {
  const configPath = resolve(root, workspace, "vitest.config.ts");
  if (!existsSync(configPath)) return null;
  const source = readFileSync(configPath, "utf8");
  const testBlock = /\btest\s*:\s*\{/u.exec(source);
  if (!testBlock) {
    throw new Error(`${workspace}/vitest.config.ts has no test: block to read include globs from`);
  }
  const scope = source.slice(testBlock.index);
  const include = /\binclude\s*:\s*\[([\s\S]*?)\]/u.exec(scope);
  if (!include) {
    throw new Error(`${workspace}/vitest.config.ts test: block has no include globs`);
  }
  const globs = [...include[1].matchAll(/["']([^"']+)["']/gu)].map((match) => match[1]);
  if (!globs.length) {
    throw new Error(`${workspace}/vitest.config.ts include list holds no glob strings`);
  }
  return globs;
}

const PLAYWRIGHT_CONFIG_NAMES = Object.freeze([
  "playwright.config.ts",
  "playwright.config.mts",
  "playwright.config.cts",
  "playwright.config.js",
  "playwright.config.mjs",
  "playwright.config.cjs"
]);

// Playwright's default `testMatch`: **/*.@(spec|test).?(c|m)[jt]s?(x). Pointed at a testDir it
// collects only these names, so living in the tree proves an entry only when its basename matches
// too — a helper or fixture module beside the specs is not collected and must not pass.
const PLAYWRIGHT_FILE_PATTERN = /\.(?:spec|test)\.(?:c|m)?[jt]sx?$/u;

export function matchesPlaywrightDiscovery(file) {
  return PLAYWRIGHT_FILE_PATTERN.test(basename(normalizeRepoPath(file)));
}

/**
 * A `pnpm --filter <package> <script>` hand-off, or null when the command is not exactly that.
 * Any richer pnpm shape (`pnpm exec …`, `pnpm -r …`, a flag whose value lands as a positional)
 * yields null, which the caller reads as "proves nothing" rather than guessing where it lands.
 */
export function pnpmScriptDelegation(argv) {
  if (basename(normalizeRepoPath(argv[0] ?? "")) !== "pnpm") return null;
  let filter = null;
  const positionals = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") return null;
    const inline = /^(?:--filter|-F)=(.*)$/u.exec(arg);
    if (inline) {
      if (filter || positionals.length) return null;
      filter = inline[1];
      continue;
    }
    if (arg === "--filter" || arg === "-F") {
      if (filter || positionals.length) return null;
      filter = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") return null;
    positionals.push(arg);
  }
  const rest = positionals[0] === "run" ? positionals.slice(1) : positionals;
  if (!filter || rest.length !== 1) return null;
  return { filter, script: rest[0] };
}

function playwrightRunsWholeTree(argv) {
  if (basename(normalizeRepoPath(argv[0] ?? "")) !== "playwright" || argv[1] !== "test") return false;
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--reporter" || arg.startsWith("--reporter=")) {
      const value = arg === "--reporter" ? argv[++index] : arg.slice("--reporter=".length);
      if (!value || !value.split(",").every(name => PLAYWRIGHT_REPORTERS.has(name))) return false;
    } else if (!/^--output=.+/u.test(arg)) return false;
  }
  return true;
}

/**
 * Follow a root package.json script to the Playwright run it delegates to, and return the
 * repo-relative tree Playwright collects from. Returns `{ reason }` instead of `{ tree }` whenever
 * any hop cannot be read, so the caller fails the entry closed with that reason rather than letting
 * the gate label stand in for a proof.
 */
export function playwrightDiscoveryTree(command, { root = repoRoot, workspaces } = {}) {
  if (typeof command !== "string" || !command.trim()) {
    return { reason: "the gate's root script is empty, so nothing delegates to Playwright" };
  }
  const delegations = provableShellCommands(command).map(pnpmScriptDelegation).filter(Boolean);
  if (delegations.length !== 1) {
    return {
      reason: `the root script holds ${delegations.length} \`pnpm --filter <package> <script>\` hand-offs, so the Playwright run it reaches cannot be read`
    };
  }
  const { filter, script } = delegations[0];
  const candidates = workspaces ?? discoverWorkspaces({ root });
  const workspace = candidates.find(
    (candidate) => readWorkspacePackageName(candidate, { root }) === filter
  );
  if (!workspace) {
    return { reason: `no pnpm workspace is named ${filter}, so the "${script}" hand-off leads nowhere` };
  }
  const manifest = JSON.parse(readFileSync(resolve(root, workspace, "package.json"), "utf8"));
  const delegated = manifest.scripts?.[script];
  if (typeof delegated !== "string" || !delegated.trim()) {
    return { reason: `${workspace}/package.json has no "${script}" script` };
  }
  // A positional after `test` is a path filter: Playwright then runs that subset, not the tree, so
  // the config's testDir would overstate what runs.
  // Only builtin reporters and output paths survive. Listing/help modes run nothing;
  // selectors and custom reporter modules cannot prove execution of the whole tree.
  const runsWholeTree = provableShellCommands(delegated).some(playwrightRunsWholeTree);
  if (!runsWholeTree) {
    return {
      reason: `${workspace}/package.json "${script}" (${delegated}) does not run \`playwright test\` over the whole tree`
    };
  }
  const configName = PLAYWRIGHT_CONFIG_NAMES.find((name) =>
    existsSync(resolve(root, workspace, name))
  );
  if (!configName) {
    return { reason: `${workspace} has no Playwright config, so its discovery tree cannot be read` };
  }
  const config = `${workspace}/${configName}`;
  const source = readFileSync(resolve(root, config), "utf8");
  for (const override of ["testMatch", "testIgnore"]) {
    if (new RegExp(`\\b${override}\\s*:`, "u").test(source)) {
      return { reason: `${config} sets ${override}, so Playwright's default collection cannot be assumed` };
    }
  }
  const dirs = [...source.matchAll(/\btestDir\s*:\s*["']([^"']+)["']/gu)].map((match) => match[1]);
  if (dirs.length !== 1) {
    return {
      reason: `${config} declares ${dirs.length} literal testDir values, so Playwright's discovery tree cannot be read`
    };
  }
  const relative = normalizeRepoPath(dirs[0]).replace(/\/+$/u, "");
  return { tree: relative ? `${workspace}/${relative}` : workspace, config };
}

/**
 * Per-gate executability: does the gate this entry names actually execute this file?
 *
 * standalone — the file must survive scripts/run-standalone-tests.mjs selection (exists, and an
 *   extension node --test can load); package — the file must sit under a pnpm workspace whose
 *   vitest include glob matches it; fast and db-live — their runner script's source must name the
 *   file in a position that executes it (LITERAL_LIST_GATE_RUNNERS), so an entry relabelled into a
 *   hand-typed list cannot go dark; python and release — their package.json script
 *   (SCRIPT_GATE_RUNNERS) must hand the file to a runner that executes it, parsed command by
 *   command; e2e — the chain from its root script to Playwright must be readable end to end
 *   (PLAYWRIGHT_GATE_RUNNERS) and the entry must live in the tree Playwright collects, under a name
 *   its default testMatch picks up. Gates listed in EXECUTABILITY_UNVERIFIED_GATES are skipped with
 *   a recorded reason instead of being silently treated as proven.
 */
export function checkGateExecutability({
  registry = loadTestRegistry(),
  root = repoRoot,
  selection,
  scripts
} = {}) {
  const entries = registry.entries;
  const knownGates = new Set(KNOWN_GATES);
  const unexecutable = [];
  const filesForGate = (name) =>
    Object.entries(entries)
      .filter(([, gate]) => gate === name)
      .map(([file]) => file)
      .sort();
  // Discovered at most once, and only when some entry actually needs it.
  let workspaceCache = null;
  const workspaces = () => (workspaceCache ??= discoverWorkspaces({ root }));

  const standalone = selection ?? selectStandaloneTests({ registry, root });
  for (const file of standalone.missing) {
    unexecutable.push({ file, gate: STANDALONE_GATE, reason: "the file does not exist, so the standalone runner cannot run it" });
  }
  for (const file of standalone.unrunnable) {
    unexecutable.push({ file, gate: STANDALONE_GATE, reason: "node --test cannot load this extension, so the standalone runner refuses it" });
  }

  const packageFiles = filesForGate("package");
  if (packageFiles.length) {
    const includeCache = new Map();
    for (const file of packageFiles) {
      // Longest prefix wins, so a nested workspace is never mistaken for its parent.
      const workspace = workspaces()
        .filter((candidate) => file.startsWith(`${candidate}/`))
        .sort((left, right) => right.length - left.length)[0];
      if (!workspace) {
        unexecutable.push({
          file,
          gate: "package",
          reason: "no pnpm workspace from pnpm-workspace.yaml contains this file, so pnpm -r test cannot reach it"
        });
        continue;
      }
      if (!includeCache.has(workspace)) {
        includeCache.set(workspace, readVitestIncludeGlobs(workspace, { root }));
      }
      const globs = includeCache.get(workspace);
      if (globs === null) {
        unexecutable.push({ file, gate: "package", reason: `${workspace} has no vitest.config.ts` });
        continue;
      }
      const relative = file.slice(workspace.length + 1);
      if (!globs.some((glob) => globToRegExp(glob).test(relative))) {
        unexecutable.push({
          file,
          gate: "package",
          reason: `no vitest include glob in ${workspace}/vitest.config.ts matches ${relative} (globs: ${globs.join(", ")})`
        });
      }
    }
  }

  for (const [gate, runner] of Object.entries(LITERAL_LIST_GATE_RUNNERS)) {
    const files = filesForGate(gate);
    if (!files.length) continue;
    const runnerPath = resolve(root, runner);
    if (!existsSync(runnerPath)) {
      for (const file of files) {
        unexecutable.push({ file, gate, reason: `${runner} does not exist, so the ${gate} gate has no runner` });
      }
      continue;
    }
    const source = readFileSync(runnerPath, "utf8");
    if (hasComputedSyntaxCheck(source)) {
      for (const file of files) {
        unexecutable.push({
          file,
          gate,
          reason: `${runner} node --checks a computed list, so naming a file in it no longer proves the ${gate} gate runs it`
        });
      }
      continue;
    }
    for (const file of files) {
      if (runnerNamesFile(source, file, { root, workspaces: workspaces() })) continue;
      unexecutable.push({
        file,
        gate,
        reason: `${runner} does not name this file, so the ${gate} gate cannot run it`
      });
    }
  }

  // Read at most once, and only when some entry actually needs it.
  let scriptCache = null;
  const rootScripts = () => (scriptCache ??= readRootScripts({ root, scripts }));
  for (const [gate, script] of Object.entries(SCRIPT_GATE_RUNNERS)) {
    const files = filesForGate(gate);
    if (!files.length) continue;
    const command = rootScripts()[script];
    if (typeof command !== "string" || !command.trim()) {
      for (const file of files) {
        unexecutable.push({
          file,
          gate,
          reason: `package.json has no "${script}" script, so the ${gate} gate has no runner`
        });
      }
      continue;
    }
    for (const file of files) {
      if (scriptRunsFile(command, file, { root })) continue;
      unexecutable.push({
        file,
        gate,
        reason: `no command in package.json script "${script}" executes this file, so the ${gate} gate cannot run it`
      });
    }
  }

  for (const [gate, script] of Object.entries(PLAYWRIGHT_GATE_RUNNERS)) {
    const files = filesForGate(gate);
    if (!files.length) continue;
    const command = rootScripts()[script];
    if (typeof command !== "string" || !command.trim()) {
      for (const file of files) {
        unexecutable.push({
          file,
          gate,
          reason: `package.json has no "${script}" script, so the ${gate} gate has no runner`
        });
      }
      continue;
    }
    let resolved;
    try {
      resolved = playwrightDiscoveryTree(command, { root, workspaces: workspaces() });
    } catch (error) {
      resolved = { reason: error instanceof Error ? error.message : String(error) };
    }
    if (resolved.reason) {
      for (const file of files) {
        unexecutable.push({
          file,
          gate,
          reason: `${resolved.reason}, so the ${gate} gate cannot be proven to run this file`
        });
      }
      continue;
    }
    const tree = `${resolved.tree}/`;
    for (const file of files) {
      const wanted = normalizeRepoPath(file);
      if (wanted.startsWith(tree) && matchesPlaywrightDiscovery(wanted)) continue;
      unexecutable.push({
        file,
        gate,
        reason: `Playwright collects ${resolved.tree} for the ${gate} gate, and it does not collect this file`
      });
    }
  }

  const unverifiedGates = [...new Set(Object.values(entries).filter((gate) => knownGates.has(gate)))]
    .filter((gate) => !EXECUTABILITY_VERIFIED_GATES.includes(gate))
    .sort();

  return {
    unexecutable: unexecutable.sort((left, right) => left.file.localeCompare(right.file)),
    unverifiedGates
  };
}

/** A gate whose runner nothing invokes is exactly as dark as an unregistered file. */
export function checkGateWiring({ root = repoRoot, scripts } = {}) {
  const resolved = readRootScripts({ root, scripts });
  const unwired = [];
  for (const [gate, wiring] of Object.entries(gateWiring())) {
    const command = resolved[wiring.script];
    if (typeof command !== "string" || !provableShellCommands(command).some(
      argv => argv.length === wiring.argv.length && argv.every((arg, index) => arg === wiring.argv[index])
    )) {
      unwired.push({
        gate,
        reason: `package.json script "${wiring.script}" must invoke ${wiring.requirement}`
      });
    }
  }
  return unwired;
}

export function checkTestRegistration({
  registry = loadTestRegistry(),
  trackedPaths,
  root = repoRoot,
  scripts
} = {}) {
  const discovered = discoverTrackedTests({ root, trackedPaths });
  const entries = registry.entries;
  const knownGates = new Set(KNOWN_GATES);
  const unregistered = discovered.filter((file) => !Object.hasOwn(entries, file));
  const unknownGateEntries = Object.entries(entries)
    .filter(([, gate]) => !knownGates.has(gate))
    .map(([file, gate]) => ({ file, gate }))
    .sort((left, right) => left.file.localeCompare(right.file));
  const missingRegisteredFiles = Object.keys(entries)
    .filter((file) => !existsSync(resolve(root, file)))
    .sort();
  const items = discovered.map((file) => ({
    file,
    gate: entries[file] ?? null,
    status: Object.hasOwn(entries, file) ? "registered" : "unregistered"
  }));
  const { unexecutable, unverifiedGates } = checkGateExecutability({ registry, root, scripts });
  const unwiredGates = checkGateWiring({ root, scripts });

  return {
    name: "test-registration",
    summary: {
      discovered: discovered.length,
      registered: discovered.length - unregistered.length,
      unregistered: unregistered.length,
      unknownGateMappings: unknownGateEntries.length,
      missingRegisteredFiles: missingRegisteredFiles.length,
      unexecutableEntries: unexecutable.length,
      unwiredGates: unwiredGates.length,
      knownGates: KNOWN_GATES.length,
      executabilityVerifiedGates: EXECUTABILITY_VERIFIED_GATES.length,
      executabilityUnverifiedGates: unverifiedGates.length
    },
    items,
    unregistered,
    unknownGateEntries,
    missingRegisteredFiles,
    unexecutableEntries: unexecutable,
    unwiredGates,
    unverifiedGates
  };
}

export function formatRegistrationFailure(result) {
  const lines = ["Test registration failed."];
  if (result.unregistered.length) {
    lines.push(`Unregistered discovered test files (${result.unregistered.length}):`);
    lines.push(...result.unregistered.map((file) => `  - ${file}`));
  }
  if (result.unknownGateEntries.length) {
    lines.push(`Registry entries mapped to unknown gates (${result.unknownGateEntries.length}):`);
    lines.push(
      ...result.unknownGateEntries.map(
        ({ file, gate }) => `  - ${file}: ${gate} (known gates: ${KNOWN_GATES.join(", ")})`
      )
    );
  }
  if (result.missingRegisteredFiles.length) {
    lines.push(`Registry entries whose files no longer exist (${result.missingRegisteredFiles.length}):`);
    lines.push(...result.missingRegisteredFiles.map((file) => `  - ${file}`));
  }
  if (result.unexecutableEntries?.length) {
    lines.push(
      `Registry entries mapped to a gate that cannot run them (${result.unexecutableEntries.length}):`
    );
    lines.push(
      ...result.unexecutableEntries.map(({ file, gate, reason }) => `  - ${file}: ${gate} — ${reason}`)
    );
  }
  if (result.unwiredGates?.length) {
    lines.push(`Gates whose runner nothing invokes (${result.unwiredGates.length}):`);
    lines.push(...result.unwiredGates.map(({ gate, reason }) => `  - ${gate}: ${reason}`));
  }
  return lines.join("\n");
}

export function hasRegistrationFailure(result) {
  return Boolean(
    result.unregistered.length ||
      result.unknownGateEntries.length ||
      result.missingRegisteredFiles.length ||
      result.unexecutableEntries?.length ||
      result.unwiredGates?.length
  );
}

export function assertTestRegistration(result) {
  if (hasRegistrationFailure(result)) {
    throw new Error(formatRegistrationFailure(result));
  }
}

function main() {
  const jsonMode = process.argv.slice(2).includes("--json");
  try {
    const result = checkTestRegistration();
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${result.name}: ${JSON.stringify(result.summary)}`);
    }
    if (hasRegistrationFailure(result)) {
      if (!jsonMode) console.error(formatRegistrationFailure(result));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
