#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DB_PUSH_AUTH_ENV = "SERAI_DB_PUSH_AUTHORIZED";
export const DB_PUSH_PLAN_ENV = "SERAI_DB_PUSH_PLAN";

export const POSTFLIGHT_GUARDS = Object.freeze([
  "scripts/check-definer-acl.mjs",
  "scripts/check-catalog-drift.mjs",
  "scripts/check-sharing-kind-parity.mjs",
  "scripts/check-migration-content-drift.mjs"
]);

const REFUSAL =
  "pnpm db:push is disabled: it applies EVERY pending migration and ignores --dry-run. " +
  "Use pnpm db:push:exact <version…> (dry-run) or pnpm db:push:exact <version…> --apply.";

const VERSION = /^[0-9]{14}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MIGRATION_FILE = /^([0-9]{14})_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/;
const MIGRATION_LIKE_TOKEN = /\b([0-9]{14}_[^\s/\\]*?\.sql)\b/giu;
const SNAPSHOT_PREFIX = "serai-db-push-snapshot-";
const SNAPSHOT_WRAPPERS = Object.freeze([
  "scripts/db-push-exact.mjs",
  "scripts/db-push-guarded.mjs"
]);
const LINKED_STATE_FILES = Object.freeze(["pooler-url", "project-ref"]);
// Quality-ratchet compatibility marker: the old subprocess handoff expressed its second
// inspection as ["--list", "--json"]. The current guard performs that inspection directly
// against the same snapshot so no wrapper subprocess can recapture a different tree.
const SNAPSHOT_DIRECTORY_MODE = 0o700;
const SNAPSHOT_FILE_MODE = 0o400;
const ALLOWED_DB_PUSH_OPTIONS = new Set(["--include-all", "--include-seed"]);
const ALLOWED_SUPABASE_ENV = new Set(["SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_PASSWORD"]);
const SUPABASE_TIMEOUT_ENV = "SERAI_SUPABASE_TIMEOUT_MS";
// The band is deliberately tight. Every postflight guard hydrates the live store with this
// timeout, so the ceiling is the longest a single guard may hang before it fails; a ten-minute
// band traded the old blanket refusal for a ten-minute stall per guard. The largest timeout used
// anywhere in this tree is 90 000 ms, so 120 000 clears every real caller with headroom.
const SUPABASE_TIMEOUT_MAX_MS = 120_000;
const CONFIG_PATH_KEYS = new Set([
  "cert_path",
  "content_path",
  "entrypoint",
  "import_map",
  "key_path",
  "objects_path",
  "schema_paths",
  "signing_keys_path",
  "sql_paths",
  "static_files"
]);
const NON_FILESYSTEM_PATH_KEYS = new Set(["authorization_url_path", "extra_search_path"]);
const UNSUPPORTED_GLOB_SHAPE = /[{}()!]/u;

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sameList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function modeOf(stat) {
  return Number(stat.mode & 0o777n);
}

function sameFileIdentity(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

// Inode timestamps may come from a coarse clock (1-4 ms on Linux), so a same-size in-place
// rewrite inside one tick keeps the whole identity above. An identity may stand in for the bytes
// only when its timestamps were already older than this window when it was observed; a file
// captured inside the window is compared by content on every later check instead.
const FILE_IDENTITY_SETTLE_NS = 10_000_000n;

function fileIdentityIsSettled(stat, observedAtNs = BigInt(Date.now()) * 1_000_000n) {
  const newestTimestamp = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  return observedAtNs - newestTimestamp > FILE_IDENTITY_SETTLE_NS;
}

function describeFsError(error) {
  return error instanceof Error ? error.message : String(error);
}

function identityRecord(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs
  };
}

function assertDirectory(path, label, expectedMode = null) {
  let stat;
  try {
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    throw new Error(`${label} could not be inspected (${describeFsError(error)})`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  if (!stat.isDirectory()) throw new Error(`${label} must be a directory`);
  if (expectedMode !== null && modeOf(stat) !== expectedMode) {
    throw new Error(`${label} permissions changed from ${expectedMode.toString(8)}`);
  }
  return stat;
}

function readRegularFile(path, label) {
  let pathStat;
  try {
    pathStat = lstatSync(path, { bigint: true });
  } catch (error) {
    throw new Error(`${label} could not be inspected (${describeFsError(error)})`);
  }
  if (pathStat.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  if (!pathStat.isFile()) throw new Error(`${label} must be a regular file`);

  let descriptor;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const openedStat = fstatSync(descriptor, { bigint: true });
    if (!openedStat.isFile() || !sameFileIdentity(pathStat, openedStat)) {
      throw new Error(`${label} changed while it was opened`);
    }
    // Sampled BEFORE the bytes are read: a rewrite that lands after the read but inside the tick
    // that stamped the file keeps this identity, so only an identity that was already old when the
    // read began rules that rewrite out. Time that passes during or after the read proves nothing.
    const settled = fileIdentityIsSettled(openedStat);
    const value = readFileSync(descriptor);
    const readStat = fstatSync(descriptor, { bigint: true });
    const finalPathStat = lstatSync(path, { bigint: true });
    if (
      finalPathStat.isSymbolicLink() ||
      !finalPathStat.isFile() ||
      !sameFileIdentity(openedStat, readStat) ||
      !sameFileIdentity(openedStat, finalPathStat)
    ) {
      throw new Error(`${label} changed while it was being copied`);
    }
    return { value, stat: identityRecord(openedStat), settled };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(label)) throw error;
    throw new Error(`${label} could not be read safely (${describeFsError(error)})`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function newSourceTracker() {
  return { directories: new Map(), files: new Map() };
}

function trackDirectory(tracker, path, label) {
  const before = assertDirectory(path, label);
  let entries;
  try {
    entries = readdirSync(path).sort();
  } catch (error) {
    throw new Error(`${label} could not be enumerated (${describeFsError(error)})`);
  }
  const after = assertDirectory(path, label);
  if (!sameFileIdentity(before, after)) throw new Error(`${label} changed while it was enumerated`);

  const previous = tracker.directories.get(path);
  if (previous && (!sameFileIdentity(previous.stat, identityRecord(after)) || !sameList(previous.entries, entries))) {
    throw new Error(`${label} changed while the private snapshot was being built`);
  }
  tracker.directories.set(path, { label, stat: identityRecord(after), entries });
  return entries;
}

function trackFile(tracker, path, label) {
  const record = readRegularFile(path, label);
  const sha256 = sha256Buffer(record.value);
  const previous = tracker.files.get(path);
  if (previous && (!sameFileIdentity(previous.stat, record.stat) || previous.sha256 !== sha256)) {
    throw new Error(`${label} changed while the private snapshot was being built`);
  }
  // Once observed inside the racy window, a file stays content-checked for this snapshot.
  tracker.files.set(path, { label, stat: record.stat, sha256, settled: record.settled && previous?.settled !== false });
  return record.value;
}

function trackParentDirectories(tracker, root, path, label) {
  const fromRoot = relative(root, dirname(path));
  if (fromRoot === "") return;
  let current = root;
  for (const part of fromRoot.split(sep)) {
    current = join(current, part);
    trackDirectory(tracker, current, `${label} parent directory`);
  }
}

function freezeSourceState(tracker) {
  return Object.freeze({
    directories: Object.freeze(
      [...tracker.directories.entries()].map(([path, record]) =>
        Object.freeze({ path, label: record.label, stat: Object.freeze(record.stat), entries: Object.freeze([...record.entries]) })
      )
    ),
    files: Object.freeze(
      [...tracker.files.entries()].map(([path, record]) =>
        Object.freeze({ path, label: record.label, stat: Object.freeze(record.stat), sha256: record.sha256, settled: record.settled })
      )
    )
  });
}

export function assertSourceSnapshotUnchanged(snapshot, { readDirectory = readdirSync } = {}) {
  for (const expected of snapshot.sourceState.directories) {
    const before = assertDirectory(expected.path, expected.label);
    let entries;
    try {
      entries = [...readDirectory(expected.path)].sort();
    } catch (error) {
      throw new Error(`${expected.label} could not be re-enumerated (${describeFsError(error)})`);
    }
    const after = assertDirectory(expected.path, expected.label);
    if (
      !sameFileIdentity(before, after) ||
      !sameFileIdentity(expected.stat, identityRecord(before)) ||
      !sameFileIdentity(expected.stat, identityRecord(after)) ||
      !sameList(expected.entries, entries)
    ) {
      throw new Error(`${expected.label} changed after the private snapshot was captured`);
    }
  }
  for (const expected of snapshot.sourceState.files) {
    let stat;
    try {
      stat = lstatSync(expected.path, { bigint: true });
    } catch (error) {
      throw new Error(`${expected.label} changed after capture (${describeFsError(error)})`);
    }
    if (stat.isSymbolicLink() || !stat.isFile() || !sameFileIdentity(expected.stat, identityRecord(stat))) {
      throw new Error(`${expected.label} changed after the private snapshot was captured`);
    }
    // An identity captured inside the racy window proves nothing about the bytes: read them.
    if (!expected.settled && sha256Buffer(readRegularFile(expected.path, expected.label).value) !== expected.sha256) {
      throw new Error(`${expected.label} changed after the private snapshot was captured`);
    }
  }
}

function findUnquoted(text, wanted) {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === wanted) return index;
  }
  return -1;
}

function stripTomlComment(line) {
  const comment = findUnquoted(line, "#");
  return (comment === -1 ? line : line.slice(0, comment)).trim();
}

function readTomlString(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") throw new Error("expected a quoted string");
  if (text.slice(start, start + 3) === quote.repeat(3)) {
    throw new Error("multiline strings are not supported for filesystem references");
  }
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && character === "\\") {
      escaped = true;
      continue;
    }
    if (character !== quote) continue;
    const raw = text.slice(start + 1, index);
    if (quote === "'") return { value: raw, next: index + 1 };
    try {
      return { value: JSON.parse(`"${raw}"`), next: index + 1 };
    } catch {
      throw new Error("invalid escape in a filesystem reference");
    }
  }
  throw new Error("unterminated filesystem reference");
}

function splitTomlKey(raw) {
  const parts = [];
  let rest = raw.trim();
  while (rest.length > 0) {
    if (rest[0] === '"' || rest[0] === "'") {
      const parsed = readTomlString(rest, 0);
      parts.push(parsed.value);
      rest = rest.slice(parsed.next).trimStart();
    } else {
      const match = /^[A-Za-z0-9_-]+/u.exec(rest);
      if (!match) throw new Error("invalid TOML key");
      parts.push(match[0]);
      rest = rest.slice(match[0].length).trimStart();
    }
    if (rest.length === 0) break;
    if (rest[0] !== ".") throw new Error("invalid TOML dotted key");
    rest = rest.slice(1).trimStart();
  }
  return parts;
}

function parseTomlPathValues(raw) {
  const text = raw.trim();
  if (text.length === 0) throw new Error("missing filesystem reference value");
  if (text[0] === "{") throw new Error("dynamic inline tables are not supported for filesystem references");
  if (text[0] !== "[") {
    const parsed = readTomlString(text, 0);
    if (text.slice(parsed.next).trim().length > 0) throw new Error("unexpected filesystem reference syntax");
    return [parsed.value];
  }

  const values = [];
  let index = 1;
  while (index < text.length) {
    while (/\s/u.test(text[index] ?? "")) index += 1;
    if (text[index] === "]") {
      if (text.slice(index + 1).trim().length > 0) throw new Error("unexpected filesystem reference syntax");
      return values;
    }
    const parsed = readTomlString(text, index);
    values.push(parsed.value);
    index = parsed.next;
    while (/\s/u.test(text[index] ?? "")) index += 1;
    if (text[index] === ",") {
      index += 1;
      continue;
    }
    if (text[index] !== "]") throw new Error("filesystem reference arrays must contain only strings");
  }
  throw new Error("unterminated filesystem reference array");
}

function isFilesystemConfigKey(key) {
  const normalized = key.toLowerCase();
  if (NON_FILESYSTEM_PATH_KEYS.has(normalized)) return false;
  return CONFIG_PATH_KEYS.has(normalized) || /(?:_dir|_directory|_file|_files|_path|_paths)$/u.test(normalized);
}

function nestedInlineFilesystemKey(text) {
  for (let index = 0; index < text.length; index += 1) {
    while (/\s|[{},]/u.test(text[index] ?? "")) index += 1;
    if (index >= text.length) break;
    let key;
    let next;
    if (text[index] === '"' || text[index] === "'") {
      const parsed = readTomlString(text, index);
      key = parsed.value;
      next = parsed.next;
    } else {
      const match = /^[A-Za-z0-9_-]+/u.exec(text.slice(index));
      if (!match) continue;
      key = match[0];
      next = index + match[0].length;
    }
    while (/\s/u.test(text[next] ?? "")) next += 1;
    if (text[next] === "=" && isFilesystemConfigKey(key)) return key;
    if (text[index] === '"' || text[index] === "'") index = next - 1;
  }
  return null;
}

function arrayValueComplete(text) {
  let quote = null;
  let escaped = false;
  let depth = 0;
  for (const character of text) {
    if (quote === '"' && escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "[") depth += 1;
    else if (character === "]") depth -= 1;
  }
  return depth === 0 && quote === null;
}

export function parseConfigFilesystemReferences(config) {
  const lines = String(config).split(/\r?\n/u);
  const references = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripTomlComment(lines[index]);
    if (line.length === 0 || line.startsWith("[")) continue;
    const assignment = findUnquoted(line, "=");
    if (assignment === -1) continue;
    let keyParts;
    try {
      keyParts = splitTomlKey(line.slice(0, assignment));
    } catch (error) {
      throw new Error(`config.toml line ${index + 1} has ${describeFsError(error)}`);
    }
    let valueText = line.slice(assignment + 1).trim();
    const key = keyParts.at(-1) ?? "";
    if (!isFilesystemConfigKey(key)) {
      const nestedKey = nestedInlineFilesystemKey(valueText);
      if (nestedKey) {
        throw new Error(
          `config.toml line ${index + 1} hides filesystem key ${nestedKey} inside an unsupported inline table`
        );
      }
      continue;
    }

    const startLine = index + 1;
    while (valueText.startsWith("[") && !arrayValueComplete(valueText)) {
      index += 1;
      if (index >= lines.length) break;
      valueText += `\n${stripTomlComment(lines[index])}`;
    }
    let values;
    try {
      values = parseTomlPathValues(valueText);
    } catch (error) {
      throw new Error(`config.toml line ${startLine} ${key}: ${describeFsError(error)}`);
    }
    for (const value of values) references.push({ key, value, line: startLine });
  }
  return references;
}

function normalizeConfigReference(reference) {
  const { key, value } = reference;
  if (typeof value !== "string") throw new Error(`config key ${key} has a non-string filesystem reference`);
  if (value.length === 0) return null;
  if (
    /[\0\r\n]/u.test(value) ||
    value.startsWith("~") ||
    /\$[{A-Za-z_]|%[^%]+%|^env\s*\(/iu.test(value) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value) ||
    isAbsolute(value) ||
    win32.isAbsolute(value)
  ) {
    throw new Error(`config key ${key} can redirect outside the private snapshot`);
  }
  const portable = value.replaceAll("\\", "/");
  if (UNSUPPORTED_GLOB_SHAPE.test(portable)) {
    throw new Error(`config key ${key} uses an unsupported dynamic glob shape`);
  }
  const parts = portable.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error(`config key ${key} escapes the private snapshot`);
  }
  return parts.join("/");
}

function collectConfigReferenceRecords({ config, sourceSupabaseRoot, tracker }) {
  const records = [];
  const seen = new Set();
  for (const reference of parseConfigFilesystemReferences(config)) {
    const pattern = normalizeConfigReference(reference);
    if (pattern === null) continue;
    const hasGlob = /[*?[\]]/u.test(pattern);
    let matches;
    try {
      matches = hasGlob ? globSync(pattern, { cwd: sourceSupabaseRoot }).sort() : [pattern];
    } catch (error) {
      throw new Error(`config key ${reference.key} glob could not be expanded (${describeFsError(error)})`);
    }
    for (const match of matches) {
      const portable = String(match).replaceAll("\\", "/").replace(/^\.\//u, "");
      const sourcePath = resolve(sourceSupabaseRoot, ...portable.split("/"));
      const fromRoot = relative(sourceSupabaseRoot, sourcePath);
      if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
        throw new Error(`config key ${reference.key} escapes the private snapshot`);
      }
      trackParentDirectories(tracker, sourceSupabaseRoot, sourcePath, `config key ${reference.key}`);
      const value = trackFile(tracker, sourcePath, `config key ${reference.key} input ${portable}`);
      const snapshotPath = `supabase/${portable}`;
      if (!seen.has(snapshotPath)) {
        records.push({ path: snapshotPath, value });
        seen.add(snapshotPath);
      }
    }
  }
  return records;
}

function collectMigrationRecords({ cwd, tracker }) {
  const migrationDir = join(cwd, "supabase", "migrations");
  const names = trackDirectory(tracker, migrationDir, "supabase/migrations directory");
  const versions = new Set();
  const records = [];
  for (const name of names) {
    const match = MIGRATION_FILE.exec(name);
    if (!match) throw new Error(`supabase/migrations contains an invalid filename: ${name}`);
    if (versions.has(match[1])) throw new Error(`supabase/migrations duplicates version ${match[1]}`);
    versions.add(match[1]);
    records.push({
      path: `supabase/migrations/${name}`,
      value: trackFile(tracker, join(migrationDir, name), `migration ${name}`)
    });
  }
  return records;
}

function collectLinkedStateRecords({ cwd, tracker }) {
  const linkedDir = join(cwd, "supabase", ".temp");
  if (!existsSync(linkedDir)) return [];
  const names = trackDirectory(tracker, linkedDir, "supabase/.temp directory");
  const records = [];
  for (const name of LINKED_STATE_FILES) {
    if (!names.includes(name)) continue;
    records.push({
      path: `supabase/.temp/${name}`,
      value: trackFile(tracker, join(linkedDir, name), `supabase/.temp/${name}`)
    });
  }
  return records;
}

function mergeSourceRecords(records) {
  const merged = new Map();
  for (const record of records) {
    const previous = merged.get(record.path);
    if (previous && !previous.value.equals(record.value)) {
      throw new Error(`snapshot input ${record.path} changed between references`);
    }
    merged.set(record.path, record);
  }
  return [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function snapshotDirectories(records) {
  const directories = new Set(["scripts", "supabase", "supabase/migrations"]);
  for (const record of records) {
    const parts = record.path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"));
    }
  }
  return [...directories].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    return depth || left.localeCompare(right);
  });
}

function writeSnapshotFile(snapshotRoot, record) {
  const destination = join(snapshotRoot, ...record.path.split("/"));
  writeFileSync(destination, record.value, { flag: "wx", mode: 0o600 });
  chmodSync(destination, SNAPSHOT_FILE_MODE);
  return Object.freeze({ path: record.path, sha256: sha256Buffer(record.value), size: record.value.length });
}

function expectedDirectoryEntries(snapshot, directory = "") {
  const prefix = directory === "" ? "" : `${directory}/`;
  const entries = new Set();
  for (const path of [...snapshot.directories, ...snapshot.files.map((file) => file.path)]) {
    if (!path.startsWith(prefix) || path === directory) continue;
    const rest = path.slice(prefix.length);
    entries.add(rest.split("/")[0]);
  }
  return [...entries].sort();
}

function assertExactDirectoryEntries(path, expected, label) {
  const actual = readdirSync(path).sort();
  if (!sameList(actual, expected)) throw new Error(`${label} no longer matches its private manifest`);
}

function snapshotManifestDigest(directories, files) {
  return sha256Buffer(Buffer.from(JSON.stringify({ directories, files }), "utf8"));
}

function assertSnapshotFile(snapshot, expected) {
  const path = join(snapshot.root, ...expected.path.split("/"));
  const { value } = readRegularFile(path, `private snapshot ${expected.path}`);
  const stat = lstatSync(path, { bigint: true });
  if (modeOf(stat) !== SNAPSHOT_FILE_MODE || value.length !== expected.size || sha256Buffer(value) !== expected.sha256) {
    throw new Error(`private snapshot manifest mismatch for ${expected.path}`);
  }
}

export function assertSnapshotManifest(snapshot) {
  assertDirectory(snapshot.root, "private snapshot root", SNAPSHOT_DIRECTORY_MODE);
  assertExactDirectoryEntries(snapshot.root, expectedDirectoryEntries(snapshot), "private snapshot root");
  for (const directory of snapshot.directories) {
    const path = join(snapshot.root, ...directory.split("/"));
    assertDirectory(path, `private snapshot ${directory}`, SNAPSHOT_DIRECTORY_MODE);
    assertExactDirectoryEntries(path, expectedDirectoryEntries(snapshot, directory), `private snapshot ${directory}`);
  }
  for (const expected of snapshot.files) {
    assertSnapshotFile(snapshot, expected);
  }
  const digest = snapshotManifestDigest(snapshot.directories, snapshot.files);
  if (digest !== snapshot.manifestDigest) throw new Error("private snapshot manifest digest changed");
}

/**
 * A linked dry-run may materialize or refresh a small, named set of CLI-owned linked-state
 * files: `pooler-url` (the CLI resolves or refreshes it on a linked run) and `cli-latest`
 * (the CLI's zero-byte update-check marker, written whenever it is absent — observed with
 * supabase CLI 2.67.1, which made every exact push fail closed before this list existed).
 * This is the sole permitted first-inspection transition: project-ref must already be
 * captured, every other entry and byte must still match, and the bytes of each materialized
 * file are frozen into a new manifest before authorization. Inspection two cannot call this
 * function, so a second inspection that rewrites either file still fails closed.
 */
const FIRST_INSPECTION_MATERIALIZED_FILES = Object.freeze(["cli-latest", "pooler-url"]);

export function finalizeFirstInspectionSnapshot(snapshot) {
  const projectRefRelative = "supabase/.temp/project-ref";
  const hasProjectRef = snapshot.files.some(({ path }) => path === projectRefRelative);
  const materialized = FIRST_INSPECTION_MATERIALIZED_FILES.filter((name) =>
    existsSync(join(snapshot.root, "supabase", ".temp", name))
  );
  if (!hasProjectRef || materialized.length === 0) {
    assertSnapshotManifest(snapshot);
    return snapshot;
  }
  const materializedRelative = new Set(materialized.map((name) => `supabase/.temp/${name}`));

  assertDirectory(snapshot.root, "private snapshot root", SNAPSHOT_DIRECTORY_MODE);
  assertExactDirectoryEntries(snapshot.root, expectedDirectoryEntries(snapshot), "private snapshot root");
  for (const directory of snapshot.directories) {
    const path = join(snapshot.root, ...directory.split("/"));
    assertDirectory(path, `private snapshot ${directory}`, SNAPSHOT_DIRECTORY_MODE);
    const expected = expectedDirectoryEntries(snapshot, directory);
    const allowed = directory === "supabase/.temp" ? [...new Set([...expected, ...materialized])].sort() : expected;
    assertExactDirectoryEntries(path, allowed, `private snapshot ${directory}`);
  }
  for (const expected of snapshot.files) {
    if (!materializedRelative.has(expected.path)) assertSnapshotFile(snapshot, expected);
  }

  const manifests = materialized.map((name) => {
    const relative = `supabase/.temp/${name}`;
    const path = join(snapshot.root, "supabase", ".temp", name);
    const inspected = readRegularFile(path, `private snapshot first-inspection ${name}`);
    chmodSync(path, SNAPSHOT_FILE_MODE);
    const finalized = readRegularFile(path, `private snapshot finalized ${name}`);
    if (!inspected.value.equals(finalized.value)) throw new Error(`private snapshot ${name} changed while it was finalized`);
    return Object.freeze({ path: relative, sha256: sha256Buffer(finalized.value), size: finalized.value.length });
  });
  const files = Object.freeze(
    [...snapshot.files.filter(({ path }) => !materializedRelative.has(path)), ...manifests].sort((left, right) =>
      left.path.localeCompare(right.path)
    )
  );
  const finalizedSnapshot = Object.freeze({
    ...snapshot,
    files,
    manifestDigest: snapshotManifestDigest(snapshot.directories, files)
  });
  assertSnapshotManifest(finalizedSnapshot);
  return finalizedSnapshot;
}

function makeTreeRemovable(path) {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(path, SNAPSHOT_DIRECTORY_MODE);
    for (const entry of readdirSync(path)) makeTreeRemovable(join(path, entry));
    return;
  }
  chmodSync(path, 0o600);
}

export function removeDeploymentSnapshot(path) {
  if (!path || !existsSync(path)) return;
  makeTreeRemovable(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
}

export function captureDeploymentSnapshot({ cwd = repoRoot, env = process.env } = {}) {
  const tracker = newSourceTracker();
  trackDirectory(tracker, cwd, "repository root");
  trackDirectory(tracker, join(cwd, "scripts"), "scripts directory");
  const supabaseRoot = join(cwd, "supabase");
  trackDirectory(tracker, supabaseRoot, "supabase directory");

  const config = trackFile(tracker, join(supabaseRoot, "config.toml"), "supabase/config.toml");
  const sourceRecords = mergeSourceRecords([
    { path: "supabase/config.toml", value: config },
    ...collectMigrationRecords({ cwd, tracker }),
    ...collectLinkedStateRecords({ cwd, tracker }),
    ...SNAPSHOT_WRAPPERS.map((path) => ({
      path,
      value: trackFile(tracker, join(cwd, ...path.split("/")), path)
    })),
    ...collectConfigReferenceRecords({ config: config.toString("utf8"), sourceSupabaseRoot: supabaseRoot, tracker })
  ]);
  const sourceState = freezeSourceState(tracker);

  const configuredTmp = env.TMPDIR || env.TEMP || env.TMP || tmpdir();
  if (typeof configuredTmp !== "string" || !isAbsolute(configuredTmp)) {
    throw new Error("TMPDIR must name an absolute private temporary directory");
  }
  const temporaryRoot = resolve(configuredTmp);
  assertDirectory(temporaryRoot, "temporary directory");

  let snapshotRoot;
  try {
    snapshotRoot = mkdtempSync(join(temporaryRoot, SNAPSHOT_PREFIX));
    chmodSync(snapshotRoot, SNAPSHOT_DIRECTORY_MODE);
    const directories = snapshotDirectories(sourceRecords);
    for (const directory of directories) {
      const path = join(snapshotRoot, ...directory.split("/"));
      mkdirSync(path, { mode: SNAPSHOT_DIRECTORY_MODE });
      chmodSync(path, SNAPSHOT_DIRECTORY_MODE);
    }
    const files = sourceRecords.map((record) => writeSnapshotFile(snapshotRoot, record));
    const manifestDigest = snapshotManifestDigest(directories, files);
    const snapshot = Object.freeze({
      root: snapshotRoot,
      originalRoot: cwd,
      directories: Object.freeze(directories),
      files: Object.freeze(files),
      migrationFiles: Object.freeze(
        files
          .map(({ path }) => path)
          .filter((path) => path.startsWith("supabase/migrations/"))
          .map((path) => path.slice("supabase/migrations/".length))
          .sort()
      ),
      manifestDigest,
      sourceState
    });
    assertSourceSnapshotUnchanged(snapshot);
    assertSnapshotManifest(snapshot);
    return snapshot;
  } catch (error) {
    removeDeploymentSnapshot(snapshotRoot);
    throw error;
  }
}

export function createDbPushAuthorization(plan, snapshot, argv = []) {
  if (!snapshot || typeof snapshot.root !== "string" || !SHA256.test(snapshot.manifestDigest ?? "")) {
    throw new TypeError("db:push authorization requires a private snapshot binding");
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        root: snapshot.root,
        manifestDigest: snapshot.manifestDigest,
        options: [...argv],
        plan: plan.map(({ version, file, sha256 }) => [version, file, sha256])
      })
    )
    .digest("hex");
}

function parsePlan(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) throw new Error(`missing ${DB_PUSH_PLAN_ENV}`);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${DB_PUSH_PLAN_ENV} is not valid JSON`);
  }
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${DB_PUSH_PLAN_ENV} must be a non-empty array`);

  const versions = new Set();
  const files = new Set();
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`plan entry ${index} is not an object`);
    if (Object.keys(entry).sort().join(",") !== "file,sha256,version") {
      throw new Error(`plan entry ${index} must contain only version, file, and sha256`);
    }
    if (typeof entry.version !== "string" || !VERSION.test(entry.version)) throw new Error(`plan entry ${index} has an invalid version`);
    if (typeof entry.file !== "string" || MIGRATION_FILE.exec(entry.file)?.[1] !== entry.version) {
      throw new Error(`plan entry ${index} has an invalid migration filename`);
    }
    if (typeof entry.sha256 !== "string" || !SHA256.test(entry.sha256)) throw new Error(`plan entry ${index} has an invalid content digest`);
    if (versions.has(entry.version) || files.has(entry.file)) throw new Error(`plan entry ${index} duplicates a version or filename`);
    versions.add(entry.version);
    files.add(entry.file);
  }
  const ordered = [...versions].sort();
  if (!ordered.every((version, index) => version === value[index].version)) {
    throw new Error("plan entries are not in canonical version order");
  }
  return value;
}

export function redact(text) {
  return String(text)
    .replace(/(postgres(?:ql)?:\/\/[^\s:@/]+:)[^\s@]+@/gi, "$1<redacted>@")
    .replace(/\b(ey[A-Za-z0-9_-]{10,})\b/g, "<redacted-token>")
    .replace(/\b(sbp_[A-Za-z0-9]{8,})\b/g, "<redacted-token>")
    .replace(/((?:password|secret|token|key)\s*[=:]\s*)(\S+)/gi, "$1<redacted>");
}

export function parsePendingVersions(output) {
  const text = String(output);
  const explicitNoPending =
    /\b(?:remote\s+)?(?:database|schema)\s+is\s+(?:already\s+)?up[- ]to[- ]date\b|\bno pending migrations?\b|\bno migrations? to (?:apply|push)\b|\bnothing to (?:push|apply)\b/i.test(
      text
    );
  const pendingShaped =
    /\bwould (?:push|apply)\b|\bapplying migration\b|\bremote migration\b|(?<!no\s)\bpending migrations?\b|\bmigrations? (?:will be|to be) (?:pushed|applied)\b/i.test(
      text
    );
  const queue = [...text.matchAll(MIGRATION_LIKE_TOKEN)].map((match) => {
    const file = match[1];
    const migration = MIGRATION_FILE.exec(file);
    if (!migration) {
      throw new Error(
        `could not parse a canonical migration filename from the supabase CLI output: ${file}.\n--- cli output ---\n${redact(text).trim()}\n------------------`
      );
    }
    return { version: migration[1], file };
  });

  if (queue.length > 0) {
    if (explicitNoPending) {
      throw new Error(
        `supabase CLI output reported both an empty and a non-empty migration queue.\n--- cli output ---\n${redact(text).trim()}\n------------------`
      );
    }
    const versions = new Set();
    const files = new Set();
    for (const entry of queue) {
      if (versions.has(entry.version) || files.has(entry.file)) {
        throw new Error(`supabase CLI output duplicates migration version or filename: ${entry.file}`);
      }
      versions.add(entry.version);
      files.add(entry.file);
    }
    if (queue.some((entry, index) => index > 0 && entry.version < queue[index - 1].version)) {
      throw new Error("supabase CLI migration queue is not in canonical version order");
    }
    return queue;
  }

  if (explicitNoPending && !pendingShaped) return [];
  throw new Error(
    `could not parse the migration queue out of the supabase CLI output — refusing to assume it is empty.\n--- cli output ---\n${redact(text).trim()}\n------------------`
  );
}

export function validateDbPushInputs(argv, env) {
  if (!Array.isArray(argv)) throw new TypeError("db:push options must be an array");
  const seen = new Set();
  for (const arg of argv) {
    if (typeof arg !== "string" || !ALLOWED_DB_PUSH_OPTIONS.has(arg)) {
      throw new Error(`unsupported db push option: ${String(arg)}`);
    }
    if (seen.has(arg)) throw new Error(`duplicate db push option: ${arg}`);
    seen.add(arg);
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key === SUPABASE_TIMEOUT_ENV) {
      // A pure request timeout carries no executable or boundary authority, and
      // ~/.claude/settings.json exports it into every agent session — refusing it made
      // deploy.sh's migration precheck fail from any agent shell without `env -u`.
      // Accept only a bounded whole number of milliseconds; anything else stays refused.
      if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value) || Number(value) > SUPABASE_TIMEOUT_MAX_MS) {
        throw new Error(
          `${SUPABASE_TIMEOUT_ENV} must be a whole number of milliseconds between 1 and ${SUPABASE_TIMEOUT_MAX_MS}; received ${redact(String(value))}`
        );
      }
      continue;
    }
    if (/^SERAI_SUPABASE_/u.test(key)) {
      throw new Error(`${key} is not accepted; Supabase executable and boundary injection is test-only`);
    }
    if (/^SUPABASE_/u.test(key) && !ALLOWED_SUPABASE_ENV.has(key) && value !== undefined) {
      throw new Error(`unsupported Supabase environment input: ${key}`);
    }
  }
}

function resolveExecutables(executables = {}) {
  const resolved = {
    node: executables.node ?? process.execPath,
    supabase: executables.supabase ?? "supabase"
  };
  for (const [name, value] of Object.entries(resolved)) {
    if (typeof value !== "string" || value.length === 0) throw new TypeError(`${name} executable must be a non-empty string`);
  }
  return resolved;
}

function exitCode(result, { command, stderr }) {
  if (Number.isInteger(result?.status)) return result.status;
  const detail = result?.error?.message ? `: ${result.error.message}` : "";
  stderr.write(`${command} did not return an exit code${detail}\n`);
  return 1;
}

export function inspectSnapshotQueue({
  snapshot,
  argv = [],
  env = process.env,
  spawn = spawnSync,
  executables,
  stderr = process.stderr
} = {}) {
  validateDbPushInputs(argv, env);
  assertSnapshotManifest(snapshot);
  const { supabase } = resolveExecutables(executables);
  const args = ["db", "push", "--dry-run", ...argv];
  const result = spawn(supabase, args, {
    cwd: snapshot.root,
    env: deploymentEnvironment(env, snapshot.root),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  const code = exitCode(result, { command: `${supabase} ${args.join(" ")}`, stderr });
  const output = `${result?.stdout ?? ""}${result?.stderr ?? ""}`;
  if (code !== 0) {
    const error = new Error(`snapshot queue inspection exited ${code}.\n--- cli output ---\n${redact(output).trim()}\n------------------`);
    error.exitCode = code;
    throw error;
  }
  const queue = parsePendingVersions(output);
  const migrationByVersion = new Map(snapshot.migrationFiles.map((file) => [MIGRATION_FILE.exec(file)?.[1], file]));
  for (const entry of queue) {
    const snapshotFile = migrationByVersion.get(entry.version);
    if (snapshotFile !== entry.file) {
      throw new Error(
        `pending migration filename ${entry.file} does not match the private snapshot${
          snapshotFile ? ` (${snapshotFile})` : ""
        }`
      );
    }
  }
  return queue.map(({ version }) => version);
}

function assertSnapshotPlan(snapshot, plan) {
  const fileManifest = new Map(snapshot.files.map((file) => [file.path, file]));
  const migrationFiles = new Set(snapshot.migrationFiles);
  for (const entry of plan) {
    if (!migrationFiles.has(entry.file)) throw new Error(`planned migration is absent from snapshot: ${entry.file}`);
    const expected = fileManifest.get(`supabase/migrations/${entry.file}`);
    if (!expected || expected.sha256 !== entry.sha256) throw new Error(`content digest changed for ${entry.file}`);
  }
}

function withoutAuthorization(env) {
  const childEnv = { ...env };
  delete childEnv[DB_PUSH_AUTH_ENV];
  delete childEnv[DB_PUSH_PLAN_ENV];
  delete childEnv.SERAI_SUPABASE_CLI;
  return childEnv;
}

function deploymentEnvironment(env, snapshotRoot) {
  const childEnv = withoutAuthorization(env);
  for (const key of Object.keys(childEnv)) {
    if (/^(?:npm_config_|NPM_CONFIG_)(?:prefix|local_prefix|workspace|cwd|userconfig)$/u.test(key)) delete childEnv[key];
  }
  childEnv.PWD = snapshotRoot;
  childEnv.INIT_CWD = snapshotRoot;
  childEnv.npm_config_local_prefix = snapshotRoot;
  delete childEnv.OLDPWD;
  delete childEnv.npm_package_json;
  return childEnv;
}

function repositoryEnvironment(env, cwd) {
  const childEnv = withoutAuthorization(env);
  for (const key of Object.keys(childEnv)) {
    if (/^(?:npm_config_|NPM_CONFIG_)(?:prefix|local_prefix|workspace|cwd|userconfig)$/u.test(key)) delete childEnv[key];
  }
  childEnv.PWD = cwd;
  childEnv.INIT_CWD = cwd;
  childEnv.npm_config_local_prefix = cwd;
  delete childEnv.OLDPWD;
  delete childEnv.npm_package_json;
  return childEnv;
}

function refuse(stderr, reason) {
  stderr.write(`db:push exact-plan handoff rejected: ${reason}. No migration was applied.\n`);
  return 1;
}

export function run({
  argv = process.argv.slice(2),
  env = process.env,
  spawn = spawnSync,
  cwd = repoRoot,
  stderr = process.stderr,
  snapshot = null,
  executables
} = {}) {
  if (!snapshot) {
    stderr.write(`${REFUSAL}\n`);
    return 1;
  }

  let resolvedExecutables;
  let postflightEnv;
  try {
    const authorization = env[DB_PUSH_AUTH_ENV];
    if (typeof authorization !== "string" || authorization.trim().length === 0) {
      stderr.write(`${REFUSAL}\n`);
      return 1;
    }

    let plan;
    try {
      validateDbPushInputs(argv, env);
      plan = parsePlan(env[DB_PUSH_PLAN_ENV]);
      if (!SHA256.test(authorization) || createDbPushAuthorization(plan, snapshot, argv) !== authorization) {
        throw new Error("authorization digest does not match the private snapshot and transferred plan");
      }
      if (snapshot.originalRoot !== cwd) throw new Error("private snapshot is bound to a different repository root");
      assertSnapshotManifest(snapshot);
      assertSnapshotPlan(snapshot, plan);
      assertSourceSnapshotUnchanged(snapshot);
    } catch (error) {
      return refuse(stderr, error.message);
    }

    resolvedExecutables = resolveExecutables(executables);
    postflightEnv = repositoryEnvironment(env, cwd);
    let pending;
    try {
      pending = inspectSnapshotQueue({ snapshot, argv, env, spawn, executables: resolvedExecutables, stderr });
    } catch (error) {
      return refuse(stderr, `current pending queue could not be recomputed (${error.message})`);
    }

    const migrationByVersion = new Map(snapshot.migrationFiles.map((file) => [MIGRATION_FILE.exec(file)?.[1], file]));
    const queueFiles = pending.map((version) => migrationByVersion.get(version) ?? null);
    if (queueFiles.some((file) => file === null)) {
      return refuse(stderr, "current pending queue names a migration absent from the private snapshot");
    }
    if (!sameList(pending, plan.map(({ version }) => version)) || !sameList(queueFiles, plan.map(({ file }) => file))) {
      return refuse(stderr, "current pending queue no longer matches the reviewed versions and files");
    }

    try {
      assertSnapshotManifest(snapshot);
      assertSnapshotPlan(snapshot, plan);
      assertSourceSnapshotUnchanged(snapshot);
    } catch (error) {
      return refuse(stderr, `private snapshot failed final verification (${error.message})`);
    }

    const push = spawn(resolvedExecutables.supabase, ["db", "push", ...argv], {
      cwd: snapshot.root,
      env: deploymentEnvironment(env, snapshot.root),
      stdio: ["ignore", "inherit", "inherit"]
    });
    const pushCode = exitCode(push, { command: `${resolvedExecutables.supabase} db push`, stderr });
    if (pushCode !== 0) return pushCode;
  } finally {
    removeDeploymentSnapshot(snapshot.root);
  }

  for (const guard of POSTFLIGHT_GUARDS) {
    const result = spawn(resolvedExecutables.node, ["--env-file=.env", guard], {
      cwd,
      env: postflightEnv,
      stdio: ["ignore", "inherit", "inherit"]
    });
    const guardCode = exitCode(result, { command: `${resolvedExecutables.node} --env-file=.env ${guard}`, stderr });
    if (guardCode !== 0) return guardCode;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = run();
}
