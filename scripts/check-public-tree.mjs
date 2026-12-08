import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectPublicTree, exportPublicTree, sha256 } from './lib/public-tree.mjs';

export function runPublicTreeCli(argv, { exportMode = false } = {}) {
  const options = { repo: process.cwd(), ref: 'HEAD', policy: 'public-export.json' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, '');
    if (!argv[index]?.startsWith('--') || !['repo', 'ref', 'policy', ...(exportMode ? ['output'] : [])].includes(key) ||
        seen.has(key) || !argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('Expected unique --repo, --ref, --policy or export --output with a value.');
    seen.add(key);
    options[key] = argv[index + 1];
  }
  if (exportMode && !options.output) throw new Error('Export requires a new --output directory outside the checkout.');
  const inspection = inspectPublicTree({ ...options, policyPath: options.policy });
  if (exportMode && inspection.ok) exportPublicTree({ repo: options.repo, destination: options.output, inspection });
  // Never print source snippets or potential secret values.
  process.stdout.write(JSON.stringify({ ok: inspection.ok, findings: inspection.findings, manifest: inspection.manifest }, null, 2) + '\n');
  return inspection.ok ? 0 : 1;
}

// W-41-15 — a refused check used to print one untyped sentence to stderr and NOTHING to
// stdout, so a caller reading the report could not separate "the policy is not in this ref"
// from "that ref does not resolve" from a genuine crash, and a machine consumer got an empty
// document instead of a verdict. The catch now emits the SAME envelope shape as the success
// path with `ok: false` and a typed rule.
//
// The exception's own message is never echoed. Git and filesystem errors embed the absolute
// repository path — which is an `operator-home` finding under this tool's own rule set — and
// a `--policy` value can itself be secret-shaped. Only the class and a leak-safe path
// reference escape.
export const PUBLIC_TREE_FAILURE_RULES = Object.freeze([
  'invalid-arguments',
  'policy-not-in-ref',
  'invalid-selector',
  'bounds',
  'bad-ref',
  'unknown'
]);

const DEFAULT_POLICY = 'public-export.json';
const failureEnvelope = (finding) => ({ ok: false, findings: [finding], manifest: null });

/** The policy the run was about, recovered from argv because the throw can happen before the
 *  options object exists. Falls back to the default rather than guessing. */
export function policyPathFromArgv(argv = []) {
  const index = argv.lastIndexOf('--policy');
  const value = index >= 0 ? argv[index + 1] : undefined;
  return typeof value === 'string' && value !== '' && !value.startsWith('--') ? value : DEFAULT_POLICY;
}

export function publicTreeFailureEnvelope(error, argv = []) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const policyPath = policyPathFromArgv(argv);

  // inspectPublicTree() runs the policy-path safety/sensitivity gate FIRST, before it reads
  // anything. So this class — and only this class — is known to name a path that must not be
  // printed. Report its digest, the representation lib/public-tree.mjs already uses for a
  // sensitive path finding.
  if (message === 'Policy must be a safe repository-relative committed file.') {
    return failureEnvelope({ rule: 'invalid-selector', pathHash: sha256(policyPath) });
  }
  // Past that gate the policy path is proven safe and non-sensitive, so it can be named.
  if (message === 'Policy must be a bounded regular blob in the selected commit.') {
    return failureEnvelope({ rule: 'policy-not-in-ref', path: policyPath });
  }
  if (/^(?:Invalid public-export|Content review exceptions|Duplicate reviewed-content|Unsupported Git tree record|Git blob framing|Truncated Git blob|Unexpected trailing Git blob)/.test(message)) {
    return failureEnvelope({ rule: 'invalid-selector', path: policyPath });
  }
  // A committed policy whose BYTES are not JSON. `JSON.parse` is reached only after the policy
  // path has cleared the safety gate and the blob has been read, and the policy blob is the only
  // JSON this CLI parses — so a SyntaxError here means exactly "the selected policy is malformed",
  // which is the second-likeliest real refusal after policy-not-in-ref (someone edits the policy
  // and breaks a comma). Matched on the error TYPE, never its message: V8 spells that message
  // differently across versions and embeds the byte offset. (REV-L9 non-blocking §2.)
  if (error instanceof SyntaxError || error?.name === 'SyntaxError') {
    return failureEnvelope({ rule: 'invalid-selector', path: policyPath });
  }
  if (/\bbound\.$/.test(message)) {
    return failureEnvelope({ rule: 'bounds', path: policyPath });
  }
  if (message.startsWith('Expected unique --repo') || message.startsWith('Export requires a new --output')) {
    // No path: the arguments never parsed, so naming one would be a guess.
    return failureEnvelope({ rule: 'invalid-arguments' });
  }
  // A child-process or filesystem failure: a missing checkout, a ref that does not resolve,
  // git unavailable. Their messages carry the absolute path and the full argv, so only the
  // class escapes.
  if (typeof error?.status === 'number' || Array.isArray(error?.spawnargs) || typeof error?.code === 'string') {
    return failureEnvelope({ rule: 'bad-ref' });
  }
  return failureEnvelope({ rule: 'unknown' });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runPublicTreeCli(process.argv.slice(2)); }
  catch (error) {
    process.stdout.write(JSON.stringify(publicTreeFailureEnvelope(error, process.argv.slice(2)), null, 2) + '\n');
    process.stderr.write('Public tree check failed; verify policy, source ref and bounds.\n');
    process.exitCode = 1;
  }
}
