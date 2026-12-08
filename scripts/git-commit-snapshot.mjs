import { spawnSync } from "./lib/portable-spawn.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const excluded = new Set(["node_modules", "dist", ".next"]);
export const isObjectId = value => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);

const SNAPSHOT_TIMEOUT_MS = 30_000;
function git(root, args, { env = process.env, input, deadline = Date.now() + SNAPSHOT_TIMEOUT_MS } = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Commit snapshot deadline exceeded");
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root, env: { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    timeout: Math.ceil(remaining), killSignal: "SIGKILL",
    input, maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Commit snapshot: git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout;
}

// Only full immutable object IDs cross this boundary; no revisions or path expressions.
export function resolveCommit(root, oid, env, deadline = Date.now() + SNAPSHOT_TIMEOUT_MS) {
  if (!isObjectId(oid) || /^0+$/u.test(oid)) throw new Error("Commit snapshot requires a nonzero full object ID");
  const commit = git(root, ["rev-parse", "--verify", "--end-of-options", `${oid}^{commit}`], { env, deadline }).toString().trim();
  if (!isObjectId(commit)) throw new Error("Commit snapshot returned an invalid commit ID");
  return commit;
}

// Reads Git objects only. No checkout, index, filters, stash or temporary worktree is involved.
export function readCommitSnapshot(root, oid, { roots, files = [], env = process.env, timeoutMs = SNAPSHOT_TIMEOUT_MS } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid commit snapshot timeout");
  // All object reads share one deadline; multiple subprocesses cannot each reset the budget.
  const deadline = Date.now() + Math.min(timeoutMs, SNAPSHOT_TIMEOUT_MS);
  const commit = resolveCommit(root, oid, env, deadline);
  const bytes = git(root, ["ls-tree", "-r", "-t", "-z", "--full-tree", commit], { env, deadline });
  const selected = [];
  const foundRoots = new Set();
  const foundFiles = new Set();
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset);
    if (end < 0) throw new Error("Unterminated Git tree record");
    const entry = bytes.subarray(offset, end); offset = end + 1;
    const tab = entry.indexOf(9);
    if (tab < 0) throw new Error("Malformed Git tree record");
    const rawPath = entry.subarray(tab + 1);
    // ASCII root prefixes survive this preliminary decoding; reject lossy names in scope,
    // even when they would otherwise be ignored by a source extension predicate.
    const approximate = rawPath.toString("utf8");
    const root = roots.find(candidate => approximate === candidate || approximate.startsWith(`${candidate}/`));
    const ancestor = [...roots, ...files].some(candidate => candidate.startsWith(`${approximate}/`));
    const exact = files.includes(approximate);
    if (!root && !ancestor && !exact) continue;
    if (root && approximate.slice(root.length + 1).split("/").some(part => excluded.has(part))) continue;
    let path;
    try { path = utf8.decode(rawPath); } catch { throw new Error("Non-UTF8 path in commit snapshot scope"); }
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]+)$/u.exec(entry.subarray(0, tab).toString("ascii"));
    if (!match || !isObjectId(match[3])) throw new Error("Malformed Git tree metadata");
    const [, mode, type, id] = match;
    if (ancestor || roots.includes(path)) {
      if (mode !== "040000" || type !== "tree") throw new Error(`Commit snapshot root/ancestor is not a directory: ${JSON.stringify(path)}`);
      if (roots.includes(path)) foundRoots.add(path);
      continue;
    }
    if (type === "tree") continue;
    if (type !== "blob" || !["100644", "100755"].includes(mode)) throw new Error(`Commit snapshot refuses non-regular entry: ${JSON.stringify(path)}`);
    if (exact) foundFiles.add(path);
    if (exact || /\.tsx?$/u.test(path)) selected.push({ path, id });
  }
  for (const path of roots) if (!foundRoots.has(path)) throw new Error(`Commit snapshot missing root: ${path}`);
  for (const path of files) if (!foundFiles.has(path)) throw new Error(`Commit snapshot missing file: ${path}`);
  const ids = [...new Set(selected.map(entry => entry.id))];
  const blobs = new Map();
  if (ids.length) {
    const data = git(root, ["cat-file", "--batch"], { env, deadline, input: `${ids.join("\n")}\n` });
    let cursor = 0;
    for (const id of ids) {
      const end = data.indexOf(10, cursor);
      const header = data.subarray(cursor, end).toString("ascii");
      const match = /^([0-9a-f]+) blob (\d+)$/u.exec(header);
      if (end < 0 || !match || match[1] !== id) throw new Error("Invalid Git batch blob header");
      const size = Number(match[2]);
      cursor = end + 1;
      if (!Number.isSafeInteger(size) || cursor + size >= data.length || data[cursor + size] !== 10) throw new Error("Truncated Git batch blob");
      blobs.set(id, data.subarray(cursor, cursor + size));
      cursor += size + 1;
    }
    if (cursor !== data.length) throw new Error("Unexpected Git batch data");
  }
  return { commit, files: new Map(selected.map(({ path, id }) => [path, blobs.get(id)])) };
}

export function pushedObjectIds(updates) {
  for (const update of updates) {
    if (!isObjectId(update.localSha) || !isObjectId(update.remoteSha)) throw new Error("Malformed pre-push object ID");
  }
  return [...new Set(updates.map(update => update.localSha).filter(sha => !/^0+$/u.test(sha)))];
}

export function pushMatchesHead(root, updates, env) {
  const ids = pushedObjectIds(updates);
  if (ids.length !== 1) return false;
  try {
    const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
    const head = git(root, ["rev-parse", "--verify", "HEAD"], { env, deadline }).toString().trim();
    return ids[0] === head && resolveCommit(root, ids[0], env, deadline) === head;
  } catch { return false; }
}
