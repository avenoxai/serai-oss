// Consent identity/format is mirrored from apps/cli/src/bypass-marker.ts and
// apps/cli/bin/dev-hook.mjs; keep in lockstep. MCP additionally bounds metadata
// reads. This surface verifies owner consent only; it never writes grants.
import * as bypassFs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

type BypassRegistry = { version: 1; grants: Record<string, { root: string; remoteFingerprint: string }> };
type Metadata = Map<string, string>;
type GitRunner = (args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
const MAX_METADATA_BYTES = 1024 * 1024;

function fingerprint(stat: bypassFs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function metadataStat(path: string, metadata: Metadata): bypassFs.BigIntStats | undefined {
  let stat: bypassFs.BigIntStats | undefined;
  try { stat = bypassFs.lstatSync(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const signature = stat ? fingerprint(stat) : "missing";
  if (metadata.has(path) && metadata.get(path) !== signature) throw new Error("Repository metadata changed during verification.");
  metadata.set(path, signature);
  return stat;
}

function metadataUnchanged(metadata: Metadata): boolean {
  try {
    for (const [path, expected] of metadata) {
      const current = new Map<string, string>();
      metadataStat(path, current);
      if (current.get(path) !== expected) return false;
    }
    return true;
  } catch { return false; }
}

/** Never open a repository-controlled FIFO/device, follow a leaf symlink, or read unbounded data. */
export function readBoundedRepoFile(path: string, metadata: Metadata = new Map()): string | undefined {
  const before = metadataStat(path, metadata);
  if (!before) return undefined;
  if (!before.isFile() || before.size > BigInt(MAX_METADATA_BYTES)) throw new Error("Unsafe repository metadata file.");
  const fd = bypassFs.openSync(path, bypassFs.constants.O_RDONLY | bypassFs.constants.O_NOFOLLOW | bypassFs.constants.O_NONBLOCK);
  try {
    const opened = bypassFs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || fingerprint(opened) !== fingerprint(before)) throw new Error("Repository metadata changed during verification.");
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const count = bypassFs.readSync(fd, buffer, 0, Math.min(buffer.length, MAX_METADATA_BYTES + 1 - total), null);
      if (!count) break;
      total += count;
      if (total > MAX_METADATA_BYTES) throw new Error("Repository metadata exceeds the size limit.");
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    if (fingerprint(bypassFs.fstatSync(fd, { bigint: true })) !== fingerprint(opened)) throw new Error("Repository metadata changed during verification.");
    return Buffer.concat(chunks).toString("utf8");
  } finally { bypassFs.closeSync(fd); }
}

function readBypassRegistry(boundary: string, metadata: Metadata): BypassRegistry {
  const dir = join(boundary, ".serai");
  const parent = metadataStat(dir, metadata);
  const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
  if (!parent?.isDirectory() || parent.uid !== uid || (parent.mode & 0o022n) !== 0n) throw new Error("Unsafe bypass registry directory.");
  const path = join(dir, "bypass.json");
  const stat = metadataStat(path, metadata);
  if (!stat?.isFile() || stat.uid !== uid || (stat.mode & 0o777n) !== 0o600n || stat.nlink !== 1n) throw new Error("Bypass registry must be owner-only (0600).");
  const registry = JSON.parse(readBoundedRepoFile(path, metadata) ?? "") as BypassRegistry;
  if (registry.version !== 1 || !registry.grants || typeof registry.grants !== "object" || Array.isArray(registry.grants)) throw new Error("Invalid bypass registry.");
  return registry;
}

function requireDirectory(path: string, metadata: Metadata): void {
  if (!metadataStat(path, metadata)?.isDirectory()) throw new Error("Unsafe repository metadata directory.");
}

function metadataPath(value: string): string {
  if (!/^[^\0\r\n]+\r?\n?$/.test(value)) throw new Error("Invalid repository metadata path.");
  return value.trim();
}

function canonicalBypassIdentity(root: string, boundary: string, metadata: Metadata, execGit: GitRunner, checkDeadline: (reserveMs?: number) => void): { key: string; remoteFingerprint: string } {
  const git = join(root, ".git");
  const gitStat = metadataStat(git, metadata);
  if (!gitStat) throw new Error("Missing repository metadata.");
  const originalGitDir = gitStat.isDirectory() ? git
    : resolve(root, metadataPath((readBoundedRepoFile(git, metadata) ?? "").replace(/^gitdir:\s*/, "")));
  requireDirectory(originalGitDir, metadata);
  const common = readBoundedRepoFile(join(originalGitDir, "commondir"), metadata);
  const gitDir = common === undefined ? originalGitDir : resolve(originalGitDir, metadataPath(common));
  requireDirectory(gitDir, metadata);
  // Git may consult HEAD for includeIf.onbranch; validate it before spawning.
  let reference = readBoundedRepoFile(join(originalGitDir, "HEAD"), metadata);
  for (let depth = 0; reference?.startsWith("ref: "); depth += 1) {
    if (depth > 10) throw new Error("Git symbolic reference depth exceeded.");
    const name = metadataPath(reference.slice(5));
    if (!name.startsWith("refs/") || name.split("/").includes("..")) throw new Error("Invalid Git symbolic reference.");
    reference = readBoundedRepoFile(join(gitDir, name), metadata);
  }
  const config = join(gitDir, "config");
  readBoundedRepoFile(config, metadata);
  // Keep Git's original context and filenames: Git alone resolves include paths,
  // pathname expansions and conditional includes, exactly as on the CLI surface.
  const queryConfig = (file: string, args: string[]): string | undefined => {
    checkDeadline(2000);
    try {
      const result = execGit(["--git-dir", originalGitDir, "config", "--file", file, "--includes", ...args], {
        encoding: "utf8", timeout: 2000, maxBuffer: 1024 * 1024,
        env: { PATH: "/usr/bin:/bin", HOME: boundary, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdio: ["ignore", "pipe", "ignore"]
      });
      checkDeadline();
      return result;
    } catch (error) {
      checkDeadline();
      if ((error as { status?: number }).status === 1) return undefined;
      throw new Error("Cannot resolve repository remote identity.");
    }
  };
  const remoteArgs = ["--null", "--get-regexp", "^remote\\..*\\.url$"];
  let remotes = queryConfig(config, remoteArgs);
  if (!remotes && queryConfig(config, ["--type=bool", "--get", "extensions.worktreeConfig"])?.trim() === "true") {
    const worktreeConfig = join(originalGitDir, "config.worktree");
    readBoundedRepoFile(worktreeConfig, metadata);
    remotes = queryConfig(worktreeConfig, remoteArgs);
  }
  const first = (remotes ?? "").split("\0", 1)[0] ?? "";
  const remote = first.slice(first.indexOf("\n") + 1);
  const remoteFingerprint = createHash("sha256").update(remote).digest("hex");
  return { remoteFingerprint, key: createHash("sha256").update(root + "\0" + remoteFingerprint).digest("hex") };
}

/** Runner/monotonic clock are internal test seams; production pins /usr/bin/git. */
export function createOwnerBypassGrantVerifier(
  execGit: GitRunner = (args, options) => execFileSync("/usr/bin/git", args, options),
  now: () => number = () => performance.now()
) {
  return (rootPath: string, markerPath: string, boundary: string = homedir()): boolean => {
    const deadline = now() + 4000;
    const checkDeadline = (reserveMs = 0) => {
      if (now() + reserveMs > deadline) throw new Error("Bypass verification deadline exceeded.");
    };
    try {
      const bound = bypassFs.realpathSync(boundary);
      const metadata: Metadata = new Map();
      // Owner consent comes first: no registry/entries/root candidate means no
      // repository identity reads and no Git process, even with hostile metadata.
      const registry = readBypassRegistry(bound, metadata);
      checkDeadline();
      if (Object.keys(registry.grants).length === 0) return false;
      const root = bypassFs.realpathSync(rootPath);
      if (!isWithinBoundary(root, bound)) return false;
      const possible = Object.entries(registry.grants).some(([key, grant]) =>
        grant?.root === root && /^[a-f0-9]{64}$/.test(grant.remoteFingerprint)
        && key === createHash("sha256").update(root + "\0" + grant.remoteFingerprint).digest("hex"));
      if (!possible) return false;
      const markerRoot = bypassFs.realpathSync(dirname(markerPath));
      if (!isWithinBoundary(markerRoot, bound) || !isWithinBoundary(markerRoot, root)) return false;
      for (let cursor = markerRoot; cursor !== root; cursor = dirname(cursor)) {
        if (metadataStat(join(cursor, ".git"), metadata)) return false;
      }
      if (readBoundedRepoFile(markerPath, metadata) === undefined) return false;
      const identity = canonicalBypassIdentity(root, bound, metadata, execGit, checkDeadline);
      const grant = registry.grants[identity.key];
      if (!metadataUnchanged(metadata)) return false;
      checkDeadline();
      return grant?.root === root && grant.remoteFingerprint === identity.remoteFingerprint;
    } catch { return false; }
  };
}

export const hasOwnerBypassGrant = createOwnerBypassGrantVerifier();

function isWithinBoundary(dir: string, bound: string): boolean {
  if (dir === bound) return true;
  return dir.startsWith(bound.endsWith(sep) ? bound : bound + sep);
}
