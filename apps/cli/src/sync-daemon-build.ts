import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * LOAD-REGRESSION-0925 review F4 — the installed CLI/core build a long-lived sync daemon runs.
 *
 * The daemon loads its code once and then lives for days, so a rebuild or a source change leaves it
 * draining with the old code: when a hook starts depending on a new drain-side contract (the
 * observed-closeout session-row sidecar), every mirror Stop reads incomplete until something
 * restarts it. The daemon compares this stamp each cycle against the one it booted with and hands
 * over to a successor on the new code once a change settles; `hub update` restarts a live daemon
 * only when its recorded stamp differs from this one.
 *
 * The stamp is a digest of the runtime CONTENT a fresh launch from this checkout could execute, not
 * of git state (delta review D5): a docs-only or backlog-sync commit moves HEAD without changing
 * a byte of code, and must not restart the daemon. It covers, for the CLI and for the core package
 * the CLI resolves:
 *   - the built JavaScript under `dist/` (and the CLI's single-file `hub-cli.bundle.mjs`, with the
 *     build commit it bakes in masked out, so a rebuild at a docs-only commit stays the same);
 *   - the TypeScript under `src/` when the checkout carries it, because the dev launcher runs
 *     tsx + src whenever src is newer than dist;
 *   - the package manifests.
 * The set depends only on the checkout, never on how this process was launched, so a daemon and a
 * `hub update` started through different entry points compute the same stamp for the same code.
 *
 * Each file's digest is memoized on its nanosecond stat identity, so a cycle whose files
 * did not change costs one stat per file, and a file rewritten with identical bytes (a rebuild of
 * unchanged source) digests to the same value.
 */

/** The CLI package root: this module sits directly under `src/` (tsx) or `dist/` (built or bundled). */
export function syncDaemonCliRoot(moduleUrl: string = import.meta.url): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), "..");
}

export type SyncDaemonBuildDigestCache = Map<string, { signature: string; digest: string }>;

const defaultDigestCache: SyncDaemonBuildDigestCache = new Map();
// Linux inode timestamps may come from a 1-4 ms coarse clock. A same-size rewrite in that tick can
// preserve the complete stat signature, so a digest is reusable only after this safety window.
const FILE_IDENTITY_SETTLE_NS = 10_000_000n;

/** The CLI bundle bakes its build commit in; masking it keeps a rebuild of identical code stable. */
const BUNDLE_COMMIT_PATTERN = /SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{7,64}/g;

function fileDigest(path: string, cache: SyncDaemonBuildDigestCache): string | undefined {
  let signature: string;
  let settled: boolean;
  try {
    const stat = statSync(path, { bigint: true });
    signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const newestTimestamp = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
    settled = BigInt(Date.now()) * 1_000_000n - newestTimestamp > FILE_IDENTITY_SETTLE_NS;
  } catch {
    cache.delete(path);
    return undefined;
  }
  const cached = cache.get(path);
  if (settled && cached && cached.signature === signature) return cached.digest;
  let digest: string;
  try {
    const hash = createHash("sha256");
    if (path.endsWith(".bundle.mjs")) hash.update(readFileSync(path, "utf8").replace(BUNDLE_COMMIT_PATTERN, "SERAI_HUB_CLI_BUNDLE_COMMIT:*"));
    else hash.update(readFileSync(path));
    digest = hash.digest("hex");
  } catch {
    cache.delete(path);
    return undefined;
  }
  if (settled) cache.set(path, { signature, digest });
  else cache.delete(path);
  return digest;
}

function collectFiles(dir: string, include: (name: string) => boolean, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(path, include, out);
    else if (entry.isFile() && include(entry.name)) out.push(path);
  }
}

const isBuiltScript = (name: string): boolean => name.endsWith(".js") || name === "hub-cli.bundle.mjs";
const isSourceScript = (name: string): boolean => name.endsWith(".ts") && !name.endsWith(".d.ts");

/** The runtime files of one package root: built scripts, source scripts and the manifest. */
function packageRuntimeFiles(root: string): string[] {
  const files: string[] = [join(root, "package.json")];
  collectFiles(join(root, "dist"), isBuiltScript, files);
  collectFiles(join(root, "src"), isSourceScript, files);
  return files;
}

function resolveCoreRoot(cliRoot: string): string | undefined {
  try {
    return realpathSync(join(cliRoot, "node_modules", "@serai", "core"));
  } catch {
    return undefined;
  }
}

export interface SyncDaemonBuildStampOptions {
  /** Digest memo; defaults to one per process, so repeated stamps only re-stat unchanged files. */
  cache?: SyncDaemonBuildDigestCache;
}

/**
 * A short stable digest of the runtime content described above, or `undefined` when no runtime
 * file could be read (the daemon then never hands over on a build change it cannot see).
 */
export function computeSyncDaemonBuildStamp(
  cliRoot: string = syncDaemonCliRoot(),
  options: SyncDaemonBuildStampOptions = {}
): string | undefined {
  const cache = options.cache ?? defaultDigestCache;
  const roots: Array<[label: string, root: string]> = [["cli", cliRoot]];
  const coreRoot = resolveCoreRoot(cliRoot);
  if (coreRoot) roots.push(["core", coreRoot]);
  const lines: string[] = [];
  for (const [label, root] of roots) {
    for (const file of packageRuntimeFiles(root)) {
      const digest = fileDigest(file, cache);
      if (digest !== undefined) lines.push(`${label}/${relative(root, file)}\t${digest}`);
    }
  }
  if (lines.length === 0) return undefined;
  lines.sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}
