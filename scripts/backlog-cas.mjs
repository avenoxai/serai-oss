import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BACKLOG_PATH = "reports/backlog.md";
const DEFAULT_BACKLOG_TEMPLATE_PATH = fileURLToPath(
  new URL("./templates/backlog.md", import.meta.url)
);

/**
 * The live backlog is the MAIN checkout's working file. `reports/backlog.md` is tracked, so every
 * linked worktree also carries a checked-out copy frozen at its base commit; resolving the default
 * against cwd would append to that stale copy and fork the claim ledger. Outside a git checkout,
 * or when the common dir is not a `.git` directory, fall back to the cwd-relative path.
 */
export function resolveDefaultBacklogPath(cwd = process.cwd(), env = process.env) {
  try {
    const commonDir = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (basename(commonDir) === ".git") return resolve(dirname(commonDir), DEFAULT_BACKLOG_PATH);
  } catch {
    // Not inside a git checkout: the cwd-relative default below is the only meaningful answer.
  }
  return resolve(cwd, DEFAULT_BACKLOG_PATH);
}

export function hashBacklogContent(content) {
  return createHash("sha256").update(content).digest("hex");
}

function ensureBacklog(path) {
  if (existsSync(path)) return;
  const template = readFileSync(DEFAULT_BACKLOG_TEMPLATE_PATH, "utf8");
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = resolve(
    dirname(path),
    `.${basename(path)}.seed.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    writeFileSync(tempPath, template, {
      encoding: "utf8",
      mode: 0o644,
      flag: "wx"
    });
    linkSync(tempPath, path);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "EEXIST") {
      throw error;
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function readBacklog(path) {
  ensureBacklog(path);
  return readFileSync(path, "utf8");
}

function assertExpectedSha256(value) {
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("--expected-sha256 must be a 64-character hexadecimal SHA-256 digest.");
  }
}

function acquireLock(path, operation) {
  const lockPath = `${path}.lock`;
  try {
    return { lockPath, fd: openSync(lockPath, "wx", 0o600) };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "EEXIST") {
      throw new Error(`backlog ${operation} already in progress: ${lockPath}`);
    }
    throw error;
  }
}

function appendedContent(current, content) {
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  return { next: `${current}${separator}${normalized}`, bytesAppended: Buffer.byteLength(`${separator}${normalized}`) };
}

const OPEN_ROW_PREFIX = "- [ ] ";
const CLOSED_ROW_PREFIX = "- [x] ";

/**
 * Flip exactly one open row, addressed by the bold id that starts it (`- [ ] **ID…`). The id must
 * end at the bold close, at whitespace, or at a `.`/`:` followed by one of those, so `SEC-1` never
 * matches `SEC-1.b` and `O-1` never matches `O-16`. The row is rewritten by line index: a
 * string replace would hit an earlier line that quotes the row, and would expand `$$`, `$&`,
 * `` $` `` and `$'` inside the row text.
 */
function closedContent(current, item) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item)) {
    throw new Error("backlog close requires a safe --item identifier (letters, digits, dot, underscore, or dash).");
  }
  const marker = `${OPEN_ROW_PREFIX}**${item}`;
  const lines = current.split("\n");
  const matches = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith(marker) && /^[.:]?(?:\*\*|\s|$)/.test(line.slice(marker.length))) matches.push(index);
  }
  if (matches.length !== 1) {
    throw new Error(`backlog close expected exactly one open ${item} item, found ${matches.length}.`);
  }
  const [target] = matches;
  lines[target] = `${CLOSED_ROW_PREFIX}${lines[target].slice(OPEN_ROW_PREFIX.length)}`;
  return lines.join("\n");
}

export function readBacklogHash(path = resolveDefaultBacklogPath()) {
  const resolvedPath = resolve(path);
  return { path: resolvedPath, sha256: hashBacklogContent(readBacklog(resolvedPath)) };
}

export function appendBacklogCas({ path = resolveDefaultBacklogPath(), expectedSha256, content }) {
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error("backlog append requires non-empty --content or --content-file input.");
  }
  assertExpectedSha256(expectedSha256);
  const resolvedPath = resolve(path);
  ensureBacklog(resolvedPath);
  const { lockPath, fd } = acquireLock(resolvedPath, "append");
  let tempPath;
  try {
    const current = readBacklog(resolvedPath);
    const actualSha256 = hashBacklogContent(current);
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error(
        `backlog CAS mismatch: expected ${expectedSha256.toLowerCase()}, found ${actualSha256}. Re-run pnpm backlog:hash and rebase the append.`
      );
    }

    const { next, bytesAppended } = appendedContent(current, content);
    tempPath = resolve(dirname(resolvedPath), `.${basename(resolvedPath)}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tempPath, next, { encoding: "utf8", mode: 0o644, flag: "wx" });

    const beforeCommitSha256 = hashBacklogContent(readBacklog(resolvedPath));
    if (beforeCommitSha256 !== actualSha256) {
      throw new Error(
        `backlog changed during append: expected ${actualSha256}, found ${beforeCommitSha256}. Re-run pnpm backlog:hash and retry.`
      );
    }
    renameSync(tempPath, resolvedPath);
    tempPath = undefined;
    return {
      path: resolvedPath,
      previousSha256: actualSha256,
      sha256: hashBacklogContent(next),
      bytesAppended
    };
  } finally {
    if (tempPath) rmSync(tempPath, { force: true });
    closeSync(fd);
    rmSync(lockPath, { force: true });
  }
}

export function closeBacklogItemCas({ path = resolveDefaultBacklogPath(), expectedSha256, item }) {
  assertExpectedSha256(expectedSha256);
  const resolvedPath = resolve(path);
  ensureBacklog(resolvedPath);
  const { lockPath, fd } = acquireLock(resolvedPath, "close");
  let tempPath;
  try {
    const current = readBacklog(resolvedPath);
    const actualSha256 = hashBacklogContent(current);
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error(
        `backlog CAS mismatch: expected ${expectedSha256.toLowerCase()}, found ${actualSha256}. Re-run pnpm backlog:hash and retry.`
      );
    }

    const next = closedContent(current, item);
    tempPath = resolve(dirname(resolvedPath), `.${basename(resolvedPath)}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tempPath, next, { encoding: "utf8", mode: 0o644, flag: "wx" });
    const beforeCommitSha256 = hashBacklogContent(readBacklog(resolvedPath));
    if (beforeCommitSha256 !== actualSha256) {
      throw new Error(
        `backlog changed during close: expected ${actualSha256}, found ${beforeCommitSha256}. Re-run pnpm backlog:hash and retry.`
      );
    }
    renameSync(tempPath, resolvedPath);
    tempPath = undefined;
    return { path: resolvedPath, previousSha256: actualSha256, sha256: hashBacklogContent(next), item };
  } finally {
    if (tempPath) rmSync(tempPath, { force: true });
    closeSync(fd);
    rmSync(lockPath, { force: true });
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--") continue;
    if (!token.startsWith("--")) throw new Error(`unexpected argument: ${token}`);
    const name = token.slice(2);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${name}`);
    flags[name] = value;
    index += 1;
  }
  return { command, flags };
}

function displayPath(path) {
  const local = relative(process.cwd(), path);
  return local && !local.startsWith("..") ? local : path;
}

export function runBacklogCasCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  const path = flags.path ?? resolveDefaultBacklogPath();
  if (command === "hash") {
    const result = readBacklogHash(path);
    return { ...result, path: displayPath(result.path) };
  }
  if (command === "append") {
    const content = flags["content-file"] ? readFileSync(resolve(flags["content-file"]), "utf8") : flags.content;
    const result = appendBacklogCas({
      path,
      expectedSha256: flags["expected-sha256"] ?? "",
      content
    });
    return { ...result, path: displayPath(result.path) };
  }
  if (command === "close") {
    const result = closeBacklogItemCas({
      path,
      expectedSha256: flags["expected-sha256"] ?? "",
      item: flags.item ?? ""
    });
    return { ...result, path: displayPath(result.path) };
  }
  throw new Error("usage: backlog-cas.mjs hash [--path <file>] | append --expected-sha256 <sha> (--content <text> | --content-file <file>) [--path <file>] | close --expected-sha256 <sha> --item <id> [--path <file>]");
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(runBacklogCasCli())}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
