import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveDefaultBacklogPath } from "./backlog-cas.mjs";

const OPEN_ITEM = /^\s*- \[ \] \*\*([A-Za-z0-9][^\s(*:]*)/;
const OPEN_ROW = /^\s*- \[ \] /;
const BACKTICK = /`([^`]+)`/g;
const BARE_LOCATION = /\b([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+):(\d+)(?:-(\d+))?/g;
const REFERENCE = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/;
const LANDED = /\b(?:landed|DONE)\b/gi;
// "not landed", "not yet landed", "never landed": the row says the opposite of a landing claim.
const NEGATION_BEFORE = /\b(?:not|never)(?:\s+yet)?\s+$/i;
const COMMIT = /`?\b([0-9a-f]{7,40})\b`?/gi;
// Only tracked source roots are checked. Rows also cite historical reports and briefs ("Source:
// reports/…") that were never part of this checkout; a missing one says nothing about staleness.
const CHECKED_ROOTS = ["apps/", "packages/", "scripts/", "supabase/", "docs/"];
const MAX_AMBIGUOUS_CANDIDATES = 5;

function repositoryRoot(backlogPath, cwd, env) {
  try {
    // Git reports the toplevel with forward slashes even on Windows ("C:/repo"), so every later
    // resolve() mixed two roots: relative(root, resolve(root, "apps/x")) returned the whole
    // absolute path back, which insideRoot then read as an escape and existsSync read as absent.
    // That made every citation report missing-file on win32, including files that are present.
    // realpathSync collapses the separator difference against a path Node can actually stat.
    const toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return realpathSync(toplevel);
  } catch {
    // Outside a git checkout the backlog's directory is the root. It is resolved too: the symlink
    // check below compares real paths, and an unresolved root (a temp directory behind a symlink)
    // would make every cited file look like it left the checkout.
    const fallback = dirname(backlogPath);
    try {
      return realpathSync(fallback);
    } catch {
      return fallback;
    }
  }
}

function referencedLocations(text) {
  const references = [];
  const seen = new Set();
  const add = (path, start, end) => {
    const key = `${path}:${start ?? ""}:${end ?? ""}`;
    if (!seen.has(key)) references.push({ path, start, end });
    seen.add(key);
  };
  for (const match of text.matchAll(BACKTICK)) {
    const parsed = REFERENCE.exec(match[1]);
    if (!parsed || !parsed[1].includes("/") || isAbsolute(parsed[1])) continue;
    const path = parsed[1];
    const basename = path.split("/").at(-1);
    if (path.split(/[\\/]/).includes("..") || !basename?.includes(".") || !/^[A-Za-z0-9._/-]+$/.test(path)) continue;
    add(path, parsed[2] ? Number(parsed[2]) : undefined, parsed[3] ? Number(parsed[3]) : undefined);
  }
  for (const match of text.matchAll(BARE_LOCATION)) {
    if (match[1].split("/").includes("..")) continue;
    add(match[1], Number(match[2]), match[3] ? Number(match[3]) : undefined);
  }
  return references;
}

// The backlog is free text. A citation may only ever make this script look at a file inside the
// checkout: `apps/../../x:1` starts with a checked root and still resolves outside it, which would
// turn the report into an existence and line-count probe for any file the caller can read.
function insideRoot(root, absolutePath) {
  const fromRoot = relative(root, absolutePath);
  return fromRoot !== "" && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

// Undefined when the citation is not a readable regular file (a directory cited with a line, a
// file that vanished between the two calls): one odd row must not abort the whole report.
function countLines(absolutePath) {
  try {
    if (!statSync(absolutePath).isFile()) return undefined;
    const fileContent = readFileSync(absolutePath, "utf8");
    return fileContent.length === 0 ? 0 : fileContent.split(/\r?\n/).length - (fileContent.endsWith("\n") ? 1 : 0);
  } catch {
    return undefined;
  }
}

// False when the path, with every symlink followed, lands outside the checkout or cannot be
// resolved. `root` is a real path (repositoryRoot resolves both of its answers).
function resolvesInsideRoot(root, absolutePath) {
  try {
    return insideRoot(root, realpathSync(absolutePath));
  } catch {
    return false;
  }
}

function isMainAncestor(hash, root, env) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", hash, "HEAD"], {
      cwd: root,
      env,
      stdio: "ignore"
    });
    return true;
  } catch {
    return false;
  }
}

// Tracked files under the checked roots, as repo-relative paths, read once per run so the
// moved-file lookup costs one `git ls-files` rather than one directory walk per citation.
// Undefined outside a git checkout, which leaves every unresolved citation classified as before.
function trackedFiles(root, env) {
  try {
    const output = execFileSync("git", ["ls-files", "-z", "--", ...CHECKED_ROOTS.map((p) => `${p}*`)], {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return new Set(output.split("\0").filter(Boolean));
  } catch {
    return undefined;
  }
}

export function findBacklogStaleCandidates({ backlogPath, cwd = process.cwd(), env = process.env }) {
  const resolvedBacklog = resolve(backlogPath);
  const content = readFileSync(resolvedBacklog, "utf8");
  if (typeof content !== "string") throw new TypeError("backlog content must be text");
  const root = repositoryRoot(resolvedBacklog, cwd, env);
  const tracked = trackedFiles(root, env);
  const candidates = [];
  // One git call per distinct token: a hash is usually cited by many rows.
  const ancestry = new Map();
  const isAncestor = (hash) => {
    const key = hash.toLowerCase();
    if (!ancestry.has(key)) ancestry.set(key, isMainAncestor(hash, root, env));
    return ancestry.get(key);
  };

  // A cited path that no longer resolves is two different situations with two different remedies:
  // a file that was MOVED leaves a live finding behind a stale citation (update the path), while a
  // file that is genuinely GONE leaves a row nobody can act on (close or re-scope it). Both arrived
  // as `missing-file`, so on the current backlog 8 of the 9 unresolved citations read as deletions
  // even though their files were only moved. Basename matching is a heuristic, so an ambiguous name
  // is its own outcome rather than a guess.
  const classifyUnresolved = (path) => {
    const basename = path.split("/").at(-1);
    if (!tracked || !basename) return { type: "missing-file", evidence: path };
    const sameName = [...tracked].filter((candidate) => candidate.split("/").at(-1) === basename);
    // Rows often cite the tail of a path (`supabase/refresh.ts` for
    // `packages/core/src/supabase/refresh.ts`). A tracked file that ends with the whole citation is
    // far stronger evidence than a shared file name, so such files outrank the name-only matches.
    const tails = sameName.filter((candidate) => candidate.endsWith(`/${path}`));
    const matches = tails.length > 0 ? tails : sameName;
    if (matches.length === 1) return { type: "moved-file", evidence: `${path} -> ${matches[0]}` };
    if (matches.length > 1) {
      // A common name (`index.ts`, `route.ts`) matches hundreds of files; the row stays readable.
      const shown = matches.slice(0, MAX_AMBIGUOUS_CANDIDATES).join(", ");
      const hidden = matches.length - MAX_AMBIGUOUS_CANDIDATES;
      return { type: "ambiguous-file", evidence: `${path} -> ${shown}${hidden > 0 ? `, +${hidden} more` : ""}` };
    }
    return { type: "missing-file", evidence: path };
  };

  for (const [lineIndex, line] of content.split(/\r?\n/).entries()) {
    const item = OPEN_ITEM.exec(line);
    // An open row with no bold text at all is checked like any other and named by its line. A row
    // whose bold text is not an id (a `**[TAG` marker) stays out of the report.
    if (!item && !(OPEN_ROW.test(line) && !line.includes("**"))) continue;
    const id = item ? item[1].trim() : `line-${lineIndex + 1}`;
    for (const reference of referencedLocations(line)) {
      if (!CHECKED_ROOTS.some((prefix) => reference.path.startsWith(prefix))) continue;
      const absolutePath = resolve(root, reference.path);
      if (!insideRoot(root, absolutePath)) continue;
      if (!existsSync(absolutePath)) {
        candidates.push({ id, ...classifyUnresolved(reference.path) });
        continue;
      }
      // The lexical check above does not see a symlink (the cited file or a directory on the way
      // to it) that resolves outside the checkout; such a citation is reported and never read.
      if (!resolvesInsideRoot(root, absolutePath)) {
        candidates.push({ id, type: "outside-symlink", evidence: reference.path });
        continue;
      }
      if (reference.start !== undefined) {
        const lineCount = countLines(absolutePath);
        const requested = reference.end ?? reference.start;
        if (lineCount !== undefined && requested > lineCount) {
          candidates.push({
            id,
            type: "line-out-of-range",
            evidence: `${reference.path}:${reference.start}${reference.end ? `-${reference.end}` : ""} (file has ${lineCount} lines)`
          });
        }
      }
    }
    // The first landing claim that is not negated; every commit token after it is checked once.
    const landed = [...line.matchAll(LANDED)].find((match) => !NEGATION_BEFORE.test(line.slice(0, match.index)));
    if (landed) {
      const hashes = new Set([...line.slice(landed.index + landed[0].length).matchAll(COMMIT)].map((match) => match[1]));
      for (const hash of hashes) {
        if (isAncestor(hash)) candidates.push({ id, type: "self-reported-landed", evidence: hash });
      }
    }
  }
  return candidates;
}

function parseArgs(argv) {
  let backlogPath;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json") json = true;
    else if (token === "--backlog" && argv[index + 1] && !argv[index + 1].startsWith("--")) backlogPath = argv[++index];
    else throw new Error("usage: backlog-stale.mjs [--backlog <path>] [--json]");
  }
  return { backlogPath, json };
}

export function runBacklogStaleCli(argv = process.argv.slice(2), cwd = process.cwd(), env = process.env) {
  const flags = parseArgs(argv);
  const backlogPath = flags.backlogPath ?? resolveDefaultBacklogPath(cwd, env);
  const candidates = findBacklogStaleCandidates({ backlogPath, cwd, env });
  const output = flags.json
    ? `${JSON.stringify(candidates)}\n`
    : candidates.length === 0
      ? "No stale candidates found.\n"
      : `${candidates.map(({ id, type, evidence }) => `${id}\t${type}\t${evidence}`).join("\n")}\n`;
  return { candidates, output };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(runBacklogStaleCli().output);
  } catch (error) {
    // Findings never fail the command (it is a report, not a gate); a run that could not produce
    // the report does, so a caller reading empty stdout cannot take it for "nothing stale".
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
