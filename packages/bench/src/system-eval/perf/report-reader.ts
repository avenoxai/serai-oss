import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const MAX_REPORT_BYTES = 16 * 1024 * 1024;

export interface ContainedJsonObservation {
  canonicalRoot: string;
  path: string;
  relativePath: string;
  bytes: number;
  mtimeMs: number;
  sha256: string;
  value: unknown;
}

export function stableJsonValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJsonValue).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJsonValue(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function nodeIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

function fileIdentity(stat: Stats): string {
  return `${nodeIdentity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function insideRelative(root: string, candidate: string): string | undefined {
  const path = relative(root, candidate);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return path;
}

function canonicalSelectedRoot(rootInput: string): { selected: string; canonical: string; identity: string } {
  const selected = resolve(rootInput);
  const selectedStat = lstatSync(selected);
  if (selectedStat.isSymbolicLink() || !selectedStat.isDirectory()) {
    throw new Error("report root must be a directory, not a symlink");
  }
  const canonical = realpathSync(selected);
  const canonicalStat = lstatSync(canonical);
  if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory() || realpathSync(canonical) !== canonical) {
    throw new Error("report root must resolve to one canonical directory");
  }
  return { selected, canonical, identity: nodeIdentity(canonicalStat) };
}

function resolveReportPath(selected: string, canonical: string, pathInput: string): { absolute: string; relativePath: string } {
  if (!pathInput) throw new Error("report path is required");
  const selectedCandidate = resolve(selected, pathInput);
  let relativePath: string | undefined;
  if (isAbsolute(pathInput)) {
    relativePath = insideRelative(selected, selectedCandidate) ?? insideRelative(canonical, selectedCandidate);
  } else {
    relativePath = insideRelative(selected, selectedCandidate);
  }
  if (!relativePath) throw new Error("report path resolves outside the selected root");
  const absolute = resolve(canonical, relativePath);
  if (!insideRelative(canonical, absolute)) throw new Error("report path resolves outside the canonical root");
  return { absolute, relativePath };
}

function captureAncestorIdentities(canonicalRoot: string, absolute: string): Array<[string, string]> {
  const parent = dirname(absolute);
  const parentRelative = insideRelative(canonicalRoot, parent);
  const identities: Array<[string, string]> = [];
  const rootStat = lstatSync(canonicalRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("report root identity is invalid");
  identities.push([canonicalRoot, nodeIdentity(rootStat)]);
  if (parent !== canonicalRoot) {
    if (!parentRelative) throw new Error("report parent resolves outside the canonical root");
    let current = canonicalRoot;
    for (const segment of parentRelative.split(sep)) {
      current = resolve(current, segment);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(current) !== current) {
        throw new Error("report ancestor must be a canonical non-symlink directory");
      }
      identities.push([current, nodeIdentity(stat)]);
    }
  }
  return identities;
}

function assertAncestorIdentities(identities: Array<[string, string]>): void {
  for (const [path, expected] of identities) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(path) !== path || nodeIdentity(stat) !== expected) {
      throw new Error("report ancestor identity changed during read");
    }
  }
}

function deepFreeze(value: unknown): unknown {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

export function readContainedStableJson(rootInput: string, pathInput: string): ContainedJsonObservation {
  const root = canonicalSelectedRoot(rootInput);
  const report = resolveReportPath(root.selected, root.canonical, pathInput);
  const ancestors = captureAncestorIdentities(root.canonical, report.absolute);
  const before = lstatSync(report.absolute);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error("report must be a regular non-symlink file");
  if (before.size > MAX_REPORT_BYTES) throw new Error(`report exceeds ${MAX_REPORT_BYTES} bytes`);
  const expectedFileIdentity = fileIdentity(before);
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const descriptor = openSync(report.absolute, constants.O_RDONLY | noFollow);
  try {
    const openedBefore = fstatSync(descriptor);
    if (!openedBefore.isFile() || fileIdentity(openedBefore) !== expectedFileIdentity) {
      throw new Error("report changed before it could be opened");
    }
    if (openedBefore.size > MAX_REPORT_BYTES) throw new Error(`report exceeds ${MAX_REPORT_BYTES} bytes`);
    const bytes = Buffer.allocUnsafe(openedBefore.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const openedAfter = fstatSync(descriptor);
    const after = lstatSync(report.absolute);
    if (
      offset !== openedBefore.size ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      fileIdentity(openedBefore) !== fileIdentity(openedAfter) ||
      fileIdentity(after) !== expectedFileIdentity
    ) throw new Error("report identity changed during read");
    assertAncestorIdentities(ancestors);
    const rootAfter = lstatSync(root.canonical);
    if (rootAfter.isSymbolicLink() || !rootAfter.isDirectory() || nodeIdentity(rootAfter) !== root.identity) {
      throw new Error("report root identity changed during read");
    }
    const value = JSON.parse(bytes.subarray(0, offset).toString("utf8")) as unknown;
    return Object.freeze({
      canonicalRoot: root.canonical,
      path: report.absolute,
      relativePath: report.relativePath.split(sep).join("/"),
      bytes: offset,
      mtimeMs: before.mtimeMs,
      sha256: createHash("sha256").update(bytes.subarray(0, offset)).digest("hex"),
      value: deepFreeze(value)
    });
  } finally {
    closeSync(descriptor);
  }
}
