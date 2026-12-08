import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 128 * 1024 * 1024;
const MAX_FILES = 20_000;
const RESERVED = new Set(['public_export_manifest.json']);
const inspections = new WeakMap();
const FORBIDDEN = /(^|\/)(?:\.git|\.serai|\.agent-hub|\.agents|\.codex|\.claude|\.hermes|\.cursor|\.ssh|\.aws|\.config|\.vscode|\.idea|node_modules|reports|loops|prds|adrs|oss-research|coverage|dist|\.next)(?:\/|$)|(^|\/)(?:AGENTS\.md|CLAUDE\.md|auth\.json|agent\.json|credentials\.json|\.?mcp\.json|\.npmrc|\.pypirc|\.netrc|\.envrc|scrub-replacements\.txt|\.env(?:\.(?!example$)[^/]*)?)(?:\/|$)/i;
// The repository-root `.agents/skills/` tree is the product's shipped skill source (`hub connect`
// installs from it), so it is the one `.agents` path a policy may select. Everything below it is
// still checked against FORBIDDEN, and any other `.agents` path (nested, or beside `skills/`) stays
// forbidden.
const PRODUCT_SKILLS_PREFIX = '.agents/skills/';
const isForbiddenPath = (path) => path.startsWith(PRODUCT_SKILLS_PREFIX)
  ? FORBIDDEN.test(path.slice(PRODUCT_SKILLS_PREFIX.length))
  : FORBIDDEN.test(path);
const PATTERNS = [
  ['private-key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g],
  ['provider-token', /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['credential-url', /\b(?:https?|postgres(?:ql)?):\/\/[^\s/@:]+:[^\s/@]+@/g],
  ['operator-home', /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//g],
];

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sortedJson = (value) => JSON.stringify(value, null, 2) + '\n';
const sensitivePath = (path) => PATTERNS.some(([, regex]) => { regex.lastIndex = 0; return regex.test(path); });
const reportPath = (path) => sensitivePath(path) ? { pathHash: sha256(path) } : { path };

function git(repo, args, options = {}) {
  return execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], { maxBuffer: MAX_TOTAL + 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

function safePath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 1024 &&
    !isAbsolute(path) && !path.includes('\\') && !/[\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..');
}

export function parsePublicPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 ||
      Object.keys(value).some((key) => !['schemaVersion', 'include', 'exclude', 'required', 'reviewedContent'].includes(key))) {
    throw new Error('Invalid public-export policy schema.');
  }
  const lists = {};
  for (const key of ['include', 'exclude', 'required']) {
    const list = value[key];
    if (!Array.isArray(list) || list.length > MAX_FILES || (key !== 'exclude' && !list.length) ||
        list.some((path) => !safePath(path.replace(/\/$/, ''))) || new Set(list).size !== list.length) {
      throw new Error(`Invalid public-export ${key} paths.`);
    }
    lists[key] = [...list].sort();
  }
  const reviewedContent = value.reviewedContent ?? [];
  if (!Array.isArray(reviewedContent) || reviewedContent.length > 1000 || reviewedContent.some((entry) =>
    !entry || Object.keys(entry).sort().join(',') !== 'path,reason,sha256' || !safePath(entry.path) ||
    !/^[a-f0-9]{64}$/.test(entry.sha256) || typeof entry.reason !== 'string' || !entry.reason.trim() || entry.reason.length > 500)) {
    throw new Error('Content review exceptions require an exact path, SHA-256 and nonempty reason.');
  }
  if (new Set(reviewedContent.map((entry) => entry.path)).size !== reviewedContent.length) {
    throw new Error('Duplicate reviewed-content path.');
  }
  return { schemaVersion: 1, ...lists, reviewedContent: [...reviewedContent].sort((a, b) => a.path.localeCompare(b.path)) };
}

const matches = (path, selector) => selector.endsWith('/') ? path.startsWith(selector) : path === selector;

/** Read immutable Git objects, never working-tree files or symlink targets. No network. */
export function inspectPublicTree({ repo, ref = 'HEAD', policyPath = 'public-export.json' }) {
  repo = realpathSync(git(repo, ['rev-parse', '--show-toplevel']).toString().trim());
  if (!safePath(policyPath) || sensitivePath(policyPath)) throw new Error('Policy must be a safe repository-relative committed file.');
  const sourceCommit = git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString().trim();
  const policyRow = git(repo, ['ls-tree', '--full-tree', '-z', '-l', sourceCommit, '--', policyPath]).toString('utf8');
  const parsedPolicyRow = /^(100644|100755) blob ([a-f0-9]+) +(\d+)\t([^\0]+)\0$/.exec(policyRow);
  if (!parsedPolicyRow || parsedPolicyRow[4] !== policyPath || Number(parsedPolicyRow[3]) > 1024 * 1024) throw new Error('Policy must be a bounded regular blob in the selected commit.');
  const policyBytes = git(repo, ['cat-file', 'blob', parsedPolicyRow[2]]);
  const policy = parsePublicPolicy(JSON.parse(policyBytes.toString('utf8')));
  const tree = git(repo, ['ls-tree', '--full-tree', '-r', '-z', '-l', sourceCommit]).toString('utf8').split('\0').filter(Boolean);
  if (tree.length > MAX_FILES) throw new Error('Source tree exceeds file-count bound.');
  const findings = [];
  const selected = [];
  const portablePaths = new Set();
  let total = 0;
  for (const row of tree) {
    const match = /^(\d+) (blob|commit) ([a-f0-9]+) +(-|\d+)\t([\s\S]+)$/.exec(row);
    if (!match) throw new Error('Unsupported Git tree record.');
    const [, mode, kind, objectId, rawSize, path] = match;
    if (!safePath(path)) { findings.push({ pathHash: sha256(path), rule: 'unsafe-path' }); continue; }
    if (!policy.include.some((s) => matches(path, s)) || policy.exclude.some((s) => matches(path, s))) continue;
    if (sensitivePath(path)) {
      findings.push({ pathHash: sha256(path), rule: 'sensitive-path' }); continue;
    }
    const portablePath = path.normalize('NFC').toLowerCase();
    if (portablePaths.has(portablePath)) { findings.push({ path, rule: 'portable-path-collision' }); continue; }
    portablePaths.add(portablePath);
    if (isForbiddenPath(path) || RESERVED.has(path.toLowerCase())) { findings.push({ path, rule: 'forbidden-path' }); continue; }
    if (kind !== 'blob' || !['100644', '100755'].includes(mode)) { findings.push({ path, rule: 'non-regular-file' }); continue; }
    const bytes = Number(rawSize);
    if (bytes > MAX_FILE) { findings.push({ path, rule: 'file-size-limit' }); continue; }
    total += bytes;
    if (total > MAX_TOTAL) throw new Error('Selected tree exceeds total-byte bound.');
    selected.push({ path, mode, objectId, bytes });
  }
  const present = new Set(selected.map((entry) => entry.path));
  for (const path of policy.required) {
    if (!present.has(path)) findings.push({ ...reportPath(path), rule: 'required-file-missing' });
  }
  // One bounded batch reads blobs by immutable object IDs, avoiding thousands of processes.
  const batch = selected.length ? git(repo, ['cat-file', '--batch'], { input: selected.map((entry) => entry.objectId).join('\n') + '\n' }) : Buffer.alloc(0);
  const files = [];
  let offset = 0;
  const usedReviews = new Set();
  for (const entry of selected) {
    const end = batch.indexOf(10, offset);
    if (end < 0 || batch.subarray(offset, end).toString() !== `${entry.objectId} blob ${entry.bytes}`) throw new Error('Git blob framing mismatch.');
    const content = batch.subarray(end + 1, end + 1 + entry.bytes);
    offset = end + 2 + entry.bytes;
    if (content.length !== entry.bytes || batch[offset - 1] !== 10) throw new Error('Truncated Git blob.');
    const digest = sha256(content);
    const review = policy.reviewedContent.find((item) => item.path === entry.path);
    if (review) usedReviews.add(entry.path);
    const approved = review?.sha256 === digest;
    if (review && !approved) findings.push({ path: entry.path, rule: 'review-digest-mismatch' });
    const text = content.toString('utf8');
    for (const [rule, regex] of PATTERNS) {
      regex.lastIndex = 0;
      let count = 0;
      while (regex.exec(text)) count += 1;
      if (count && !approved) findings.push({ path: entry.path, rule, count });
    }
    // Binary assets require a hash-pinned review; bytes cannot be assessed as prose.
    if ((content.includes(0) || !Buffer.from(text).equals(content)) && !approved) {
      findings.push({ path: entry.path, rule: 'binary-content-needs-review' });
    }
    files.push({ ...entry, sha256: digest, content });
  }
  if (offset !== batch.length) throw new Error('Unexpected trailing Git blob data.');
  for (const review of policy.reviewedContent) {
    if (!usedReviews.has(review.path)) findings.push({ ...reportPath(review.path), rule: 'unused-content-review' });
  }
  const manifestFiles = files.map(({ content: _content, ...entry }) => entry).sort((a, b) => a.path.localeCompare(b.path));
  const manifest = {
    schemaVersion: 1, sourceCommit, policyPath, policySha256: sha256(policyBytes),
    treeSha256: sha256(sortedJson(manifestFiles)), fileCount: files.length, totalBytes: total,
    files: manifestFiles,
    limitations: ['Pattern scanning is not proof of absence of secrets or personal data.', 'Dependency licenses and installation/runtime acceptance require separate checks.'],
  };
  const result = { ok: findings.length === 0, findings, manifest, files };
  inspections.set(result, { ok: result.ok, manifestJson: sortedJson(manifest), sourceRoot: realpathSync(repo) });
  return result;
}

/** Output must be a new sibling outside the source checkout, with no symlink ancestor. */
/**
 * Readback check for an exported file's permission bits. NTFS reports a fixed mode that
 * chmod cannot change, so on win32 there is nothing to compare (size and sha256 are still
 * verified by the caller); every other platform must match the tracked Git mode exactly.
 */
export function exportedModeMatches(statMode, gitMode, platform = process.platform) {
  if (platform === 'win32') return true;
  return (statMode & 0o777) === (gitMode === '100755' ? 0o755 : 0o644);
}

export function exportPublicTree({ repo, destination, inspection, platform = process.platform }) {
  const proof = inspections.get(inspection);
  if (!proof?.ok || !inspection.ok) throw new Error('Public export refused: resolve all inspection findings first.');
  const fileMetadata = inspection.files.map(({ content: _content, ...entry }) => entry).sort((a, b) => a.path.localeCompare(b.path));
  if (sortedJson(inspection.manifest) !== proof.manifestJson || sortedJson(fileMetadata) !== sortedJson(inspection.manifest.files)) {
    throw new Error('Export evidence changed after inspection.');
  }
  const sourceRoot = realpathSync(git(repo, ['rev-parse', '--show-toplevel']).toString().trim());
  if (sourceRoot !== proof.sourceRoot) throw new Error('Export source differs from inspected checkout.');
  if (!isAbsolute(destination) || resolve(destination) !== destination) throw new Error('Export destination must be absolute and lexically canonical.');
  const output = destination;
  const parent = dirname(output);
  if (realpathSync(parent) !== parent) throw new Error('Export parent must be canonical and contain no symlink ancestors.');
  const rel = relative(sourceRoot, output);
  if (!rel || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) throw new Error('Export destination must be outside the source checkout.');
  try { lstatSync(output); throw new Error('Export destination already exists.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = join(parent, `.${basename(output)}.staging-${process.pid}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(staging, { mode: 0o700 });
  const stageIdentity = lstatSync(staging);
  let published = false;
  const isOwned = (path, identity) => {
    try { const now = lstatSync(path); return now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino; }
    catch { return false; }
  };
  const verifyTree = (root) => {
    if (!isOwned(root, stageIdentity)) throw new Error('Export directory ownership changed.');
    const expected = new Map(inspection.manifest.files.map((entry) => [entry.path, entry]));
    const expectedDirectories = new Set(inspection.manifest.files.flatMap((entry) => {
      const parts = entry.path.split('/'); return parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join('/'));
    }));
    const seen = new Set();
    const visit = (directory, prefix = '') => {
      for (const name of readdirSync(directory)) {
        const path = prefix + name; const target = join(directory, name); const stat = lstatSync(target);
        if (stat.isDirectory()) {
          if (!expectedDirectories.has(path)) throw new Error('Export contains an unexpected directory.');
          visit(target, path + '/'); continue;
        }
        if (!stat.isFile()) throw new Error('Export contains a non-regular file.');
        if (path === 'PUBLIC_EXPORT_MANIFEST.json') {
          if (readFileSync(target, 'utf8') !== proof.manifestJson) throw new Error('Export manifest readback mismatch.');
        } else {
          const entry = expected.get(path);
          if (!entry || stat.size !== entry.bytes || !exportedModeMatches(stat.mode, entry.mode) ||
              sha256(readFileSync(target)) !== entry.sha256) throw new Error('Export tree readback mismatch.');
        }
        seen.add(path);
      }
    };
    visit(root);
    if (seen.size !== expected.size + 1 || !seen.has('PUBLIC_EXPORT_MANIFEST.json')) throw new Error('Export file coverage mismatch.');
  };
  try {
    for (const entry of inspection.files) {
      if (!safePath(entry.path) || isForbiddenPath(entry.path) || RESERVED.has(entry.path.toLowerCase()) ||
          !['100644', '100755'].includes(entry.mode) || sha256(entry.content) !== entry.sha256) throw new Error('Export evidence changed after inspection.');
      const target = join(staging, entry.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      writeFileSync(target, entry.content, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
      chmodSync(target, entry.mode === '100755' ? 0o755 : 0o644);
      if (sha256(readFileSync(target)) !== entry.sha256) throw new Error('Export readback mismatch.');
    }
    writeFileSync(join(staging, 'PUBLIC_EXPORT_MANIFEST.json'), sortedJson(inspection.manifest), { flag: 'wx', mode: 0o644 });
    verifyTree(staging);
    // Reserve final directory first: rename alone could replace another empty directory.
    mkdirSync(output, { mode: 0o700 });
    const reservation = lstatSync(output);
    try {
      if (!isOwned(output, reservation)) throw new Error('Export destination reservation changed.');
      if (platform === 'win32') rmdirSync(output);
      renameSync(staging, output); published = true;
    } catch (error) {
      if (isOwned(output, reservation)) rmdirSync(output);
      throw error;
    }
    verifyTree(output);
    return inspection.manifest;
  } catch (error) {
    const ownedPath = published ? output : staging;
    if (isOwned(ownedPath, stageIdentity)) rmSync(ownedPath, { recursive: true, force: true });
    throw error;
  }
}
