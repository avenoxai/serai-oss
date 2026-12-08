import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { exportPublicTree, exportedModeMatches, inspectPublicTree, parsePublicPolicy, sha256 } from './lib/public-tree.mjs';
import { PUBLIC_TREE_FAILURE_RULES, policyPathFromArgv, publicTreeFailureEnvelope } from './check-public-tree.mjs';

const basePolicy = { schemaVersion: 1, include: ['README.md', 'src/'], exclude: [], required: ['README.md'], reviewedContent: [] };

// Only an unprivileged Windows host (no Developer Mode, not elevated) may lack symlink
// creation. Everywhere else it is taken as given and never probed, so on Linux/macOS a
// symlink failure fails these guards loudly instead of skipping them.
const SYMLINKS_UNAVAILABLE = process.platform === 'win32' && (() => {
  const probeDir = mkdtempSync(join(tmpdir(), 'serai-symlink-probe-'));
  try {
    writeFileSync(join(probeDir, 'target'), 'probe');
    symlinkSync(join(probeDir, 'target'), join(probeDir, 'link'));
    return false;
  } catch {
    return true;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();
const SYMLINK_SKIP_REASON = 'Windows host does not permit unprivileged symlinks';

function fixture(t, files = { 'README.md': 'A public fixture.\n', 'src/main.mjs': 'export const value = 1;\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'serai-public-export-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo); mkdirSync(join(root, 'home'));
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q');
  for (const [name, body] of Object.entries(files)) { mkdirSync(dirname(join(repo, name)), { recursive: true }); writeFileSync(join(repo, name), body); }
  writeFileSync(join(repo, 'public-export.json'), JSON.stringify(basePolicy));
  const commit = () => { git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  const head = commit();
  return { repo, root, git, commit, head, inspect: (policy = basePolicy, ref = head) => {
    if (git('show', `${ref}:public-export.json`) !== JSON.stringify(policy)) {
      writeFileSync(join(repo, 'public-export.json'), JSON.stringify(policy)); ref = commit();
    }
    return inspectPublicTree({ repo, ref });
  } };
}

test('exports a reproducible immutable snapshot, excluding working changes, untracked files and Git history', (t) => {
  const f = fixture(t); const first = f.inspect();
  writeFileSync(join(f.repo, 'src/main.mjs'), 'changed after commit');
  writeFileSync(join(f.repo, 'src/untracked.mjs'), 'private');
  const second = f.inspect(); assert.deepEqual(second.manifest, first.manifest); assert.equal(first.ok, true);
  const output = join(f.root, 'export'); exportPublicTree({ repo: f.repo, destination: output, inspection: first });
  assert.equal(readFileSync(join(output, 'src/main.mjs'), 'utf8'), 'export const value = 1;\n');
  assert.equal(existsSync(join(output, '.git')), false); assert.equal(existsSync(join(output, 'src/untracked.mjs')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'PUBLIC_EXPORT_MANIFEST.json'), 'utf8')), first.manifest);
});

test('forbidden runtime paths stay blocked even if explicitly allowlisted', (t) => {
  const f = fixture(t, { 'README.md': 'ok', '.serai/config.json': '{}', 'src/.env': 'hidden', 'src/AGENTS.md': 'private instructions' });
  const result = f.inspect({ ...basePolicy, include: ['README.md', '.serai/', 'src/'] });
  assert.equal(result.ok, false);
  assert.equal(result.findings.filter((item) => item.rule === 'forbidden-path').length, 3);
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: result }), /resolve all/);
  assert.equal(existsSync(join(f.root, 'out')), false);
});

test('the repository-root .agents/skills tree is the only .agents path a policy can admit', (t) => {
  const f = fixture(t, {
    'README.md': 'ok',
    '.agents/skills/demo/SKILL.md': '---\nname: demo\n---\n',
    '.agents/skills/demo/references/notes.md': 'notes\n',
    '.agents/operator-local-skills.json': '[]',
    '.agents/skills-extra/x.md': 'x',
    '.agents/skills/demo/AGENTS.md': 'private instructions',
    '.agents/skills/demo/.claude/settings.json': '{}',
    'src/.agents/skills/nested/SKILL.md': 'nested'
  });
  const result = f.inspect({ ...basePolicy, include: ['README.md', '.agents/', 'src/'] });
  const forbidden = result.findings.filter((item) => item.rule === 'forbidden-path').map((item) => item.path).sort();
  assert.deepEqual(forbidden, [
    '.agents/operator-local-skills.json',
    '.agents/skills-extra/x.md',
    '.agents/skills/demo/.claude/settings.json',
    '.agents/skills/demo/AGENTS.md',
    'src/.agents/skills/nested/SKILL.md'
  ]);
  const admitted = result.manifest.files.map((entry) => entry.path).filter((path) => path.startsWith('.agents/'));
  assert.deepEqual(admitted.sort(), ['.agents/skills/demo/SKILL.md', '.agents/skills/demo/references/notes.md']);
});

test('private client/config paths and case variants cannot be admitted or waived', (t) => {
  const names = ['.codex/config.toml', '.mcp.json', 'mcp.json', '.SeRaI/config.json', '.CLAUDE/credentials.json', '.cursor/settings.json', '.npmrc', '.ssh/config'];
  const files = Object.fromEntries(names.map((name) => ['src/' + name, '{}']));
  const f = fixture(t, { 'README.md': 'ok', ...files });
  const result = f.inspect({ ...basePolicy, reviewedContent: Object.keys(files).map((path) => ({ path, sha256: sha256('{}'), reason: 'Cannot waive a runtime config path.' })) });
  assert.equal(result.ok, false);
  assert.equal(result.findings.filter((item) => item.rule === 'forbidden-path').length, names.length);
  assert.equal(result.manifest.files.length, 1);
});

test('required files cannot be waived by exclusion or a nonexistent selector', (t) => {
  const f = fixture(t);
  const result = f.inspect({ ...basePolicy, exclude: ['README.md'], required: ['README.md', 'LICENSE'] });
  assert.deepEqual(result.findings.map((entry) => entry.rule), ['required-file-missing', 'required-file-missing']);
});

test('refuses traversal, control characters, empty selector and unsupported policy fields', () => {
  for (const path of ['../outside', '/outside', 'src/../outside', 'src//x', 'src\\x', 'src/\nx', '']) {
    assert.throws(() => parsePublicPolicy({ ...basePolicy, include: [path] }));
  }
  assert.throws(() => parsePublicPolicy({ ...basePolicy, ignoreSecrets: true }), /schema/);
});

test('symlink target bytes are never read or exported', (t) => {
  if (SYMLINKS_UNAVAILABLE) { t.skip(SYMLINK_SKIP_REASON); return; }
  const f = fixture(t); writeFileSync(join(f.root, 'outside'), 'operator-only fixture');
  symlinkSync('../outside', join(f.repo, 'src/link')); const head = f.commit();
  const result = f.inspect(basePolicy, head);
  assert.deepEqual(result.findings, [{ path: 'src/link', rule: 'non-regular-file' }]);
});

test('reports secret and operator-path matches without matched values', (t) => {
  const synthetic = 'sk-' + 'Q'.repeat(30); const privatePath = '/' + 'Users' + '/fixture-private/work';
  const f = fixture(t, { 'README.md': 'ok', 'src/bad.txt': synthetic + '\n' + privatePath });
  const result = f.inspect(); assert.equal(result.ok, false);
  assert.deepEqual(result.findings.map((item) => item.rule).sort(), ['operator-home', 'provider-token']);
  const report = JSON.stringify({ findings: result.findings, manifest: result.manifest });
  assert.equal(report.includes(synthetic), false); assert.equal(report.includes(privatePath), false);
});

test('binary content requires exact review, and changed bytes invalidate it', (t) => {
  const binary = Buffer.from([0, 255, 1]); const f = fixture(t, { 'README.md': 'ok', 'src/logo.bin': binary });
  assert.equal(f.inspect().findings[0].rule, 'binary-content-needs-review');
  const policy = { ...basePolicy, reviewedContent: [{ path: 'src/logo.bin', sha256: sha256(binary), reason: 'Independent review of this synthetic fixture.' }] };
  assert.equal(f.inspect(policy).ok, true);
  writeFileSync(join(f.repo, 'src/logo.bin'), Buffer.from([0, 255, 2])); const next = f.commit();
  assert.ok(f.inspect(policy, next).findings.some((entry) => entry.rule === 'review-digest-mismatch'));
});

test('stale or malformed review exceptions fail rather than silently widening policy', (t) => {
  const f = fixture(t);
  assert.throws(() => parsePublicPolicy({ ...basePolicy, reviewedContent: [{ path: 'src/main.mjs', reason: 'blank digest' }] }));
  const result = f.inspect({ ...basePolicy, reviewedContent: [{ path: 'absent', sha256: 'a'.repeat(64), reason: 'Expired review.' }] });
  assert.equal(result.findings[0].rule, 'unused-content-review');
});

test('rejects preexisting destinations, in-checkout output, and symlink parents', (t) => {
  const f = fixture(t); const result = f.inspect();
  const existing = join(f.root, 'existing'); mkdirSync(existing); writeFileSync(join(existing, 'keep'), 'untouched');
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: existing, inspection: result }), /already exists/);
  assert.equal(readFileSync(join(existing, 'keep'), 'utf8'), 'untouched');
  // In-checkout output is refused on every platform; this containment guard is never skipped.
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.repo, 'out'), inspection: result }), /outside/);
  if (SYMLINKS_UNAVAILABLE) { t.diagnostic(`symlink-parent refusal not exercised: ${SYMLINK_SKIP_REASON}`); return; }
  symlinkSync(existing, join(f.root, 'alias'));
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'alias/out'), inspection: result }), /symlink/);
});

test('readback mode check stays exact off Windows and is skipped only on win32', () => {
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.equal(exportedModeMatches(0o100644, '100644', platform), true);
    assert.equal(exportedModeMatches(0o100755, '100755', platform), true);
    assert.equal(exportedModeMatches(0o100666, '100644', platform), false);
    assert.equal(exportedModeMatches(0o100664, '100644', platform), false);
    assert.equal(exportedModeMatches(0o100755, '100644', platform), false);
    assert.equal(exportedModeMatches(0o100644, '100755', platform), false);
  }
  // NTFS reports 0666 whatever was requested; size and sha256 are still verified by the caller.
  assert.equal(exportedModeMatches(0o100666, '100644', 'win32'), true);
  assert.equal(exportedModeMatches(0o100666, '100755', 'win32'), true);
  assert.equal(exportedModeMatches(0o100644, '100644'), exportedModeMatches(0o100644, '100644', process.platform));
});

test('refuses changed inspection bytes, manifests, file selection and fabricated clean verdicts', (t) => {
  const f = fixture(t);
  for (const change of [
    (value) => { value.files[0].content[0] = 0; },
    (value) => { value.manifest.sourceCommit = 'f'.repeat(40); },
    (value) => { value.files.pop(); },
  ]) {
    const result = f.inspect(); change(result);
    assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: result }), /changed/);
    assert.equal(existsSync(join(f.root, 'out')), false);
  }
  const blocked = f.inspect({ ...basePolicy, required: ['missing'] }); blocked.ok = true;
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: blocked }), /resolve all/);
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: { ...f.inspect() } }), /resolve all/);
});

test('rejects oversized blobs and reserves the output manifest name', (t) => {
  const f = fixture(t, { 'README.md': 'ok', 'src/large.txt': Buffer.alloc(8 * 1024 * 1024 + 1, 65), 'PUBLIC_EXPORT_MANIFEST.json': '{}' });
  const result = f.inspect({ ...basePolicy, include: [...basePolicy.include, 'PUBLIC_EXPORT_MANIFEST.json'] });
  assert.deepEqual(result.findings.map((entry) => entry.rule).sort(), ['file-size-limit', 'forbidden-path']);
});

test('sensitive filenames are represented only by a hash', (t) => {
  const privateName = 'src/sk-' + 'Z'.repeat(30);
  const f = fixture(t, { 'README.md': 'ok', [privateName]: 'fixture' });
  const result = f.inspect();
  assert.deepEqual(result.findings, [{ pathHash: sha256(privateName), rule: 'sensitive-path' }]);
  assert.equal(JSON.stringify(result.manifest).includes(privateName), false);
});

test('Git replacement refs cannot change the bytes attributed to the original commit', (t) => {
  const f = fixture(t); const original = f.inspect();
  writeFileSync(join(f.repo, 'README.md'), 'replacement bytes'); const next = f.commit();
  f.git('replace', f.head, next);
  assert.deepEqual(f.inspect().manifest, original.manifest);
});

const cliPath = fileURLToPath(new URL('./check-public-tree.mjs', import.meta.url));
function checkCli(repo, extra = []) {
  try { return { code: 0, stdout: execFileSync(process.execPath, [cliPath, '--repo', repo, ...extra], { encoding: 'utf8', env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (error) { return { code: error.status, stdout: String(error.stdout ?? '') }; }
}

test('CLI never leaks sensitive required or unused-review filenames through secondary findings', (t) => {
  const synthetic = 'sk-' + 'R'.repeat(30); const path = 'src/' + synthetic;
  const f = fixture(t, { 'README.md': 'ok', [path]: 'fixture' });
  f.inspect({ ...basePolicy, required: [path], reviewedContent: [{ path: 'absent/' + synthetic, sha256: 'f'.repeat(64), reason: 'Synthetic expired fixture review.' }] });
  const result = checkCli(f.repo);
  assert.equal(result.code, 1); assert.equal(result.stdout.includes(synthetic), false);
  assert.deepEqual(JSON.parse(result.stdout).findings.map((x) => x.rule).sort(), ['required-file-missing', 'sensitive-path', 'unused-content-review']);
});

test('CLI policy bytes come from the selected commit, ignoring dirty exclusions and external paths', (t) => {
  const f = fixture(t, { 'README.md': 'ok', 'src/bad': 'sk-' + 'T'.repeat(30) });
  const first = checkCli(f.repo, ['--ref', f.head]); assert.equal(first.code, 1);
  writeFileSync(join(f.repo, 'public-export.json'), JSON.stringify({ ...basePolicy, exclude: ['src/bad'] }));
  const second = checkCli(f.repo, ['--ref', f.head]); assert.deepEqual(second, first);
  assert.equal(checkCli(f.repo, ['--policy', join(f.repo, 'public-export.json')]).code, 1);
});

test('sensitive custom policy filenames are refused without a manifest path leak', (t) => {
  const f = fixture(t); const synthetic = 'sk-' + 'P'.repeat(30); const policyPath = 'src/policy-' + synthetic + '.json';
  writeFileSync(join(f.repo, policyPath), JSON.stringify(basePolicy)); f.commit();
  const result = checkCli(f.repo, ['--policy', policyPath]);
  // W-41-15: this used to assert stdout was EMPTY, which pinned the defect — a machine
  // consumer got no verdict at all. The refusal is now a typed envelope, and the leak-safety
  // invariant is the real assertion: the secret-shaped policy name appears only as a digest.
  assert.equal(result.code, 1); assert.equal(result.stdout.includes(synthetic), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false); assert.equal(report.manifest, null);
  assert.deepEqual(report.findings, [{ rule: 'invalid-selector', pathHash: sha256(policyPath) }]);
});

test('a refused check emits the success envelope shape with a typed rule, not a bare sentence', (t) => {
  const f = fixture(t);
  rmSync(join(f.repo, 'public-export.json')); const head = f.commit();
  const result = checkCli(f.repo, ['--ref', head]);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report).sort(), ['findings', 'manifest', 'ok']);
  assert.equal(report.ok, false); assert.equal(report.manifest, null);
  assert.deepEqual(report.findings, [{ rule: 'policy-not-in-ref', path: 'public-export.json' }]);
  // The policy IS present at the earlier commit, so the class is about the selected ref only.
  const atFirstCommit = checkCli(f.repo, ['--ref', f.head]);
  assert.equal(atFirstCommit.code, 0);
  assert.equal(JSON.parse(atFirstCommit.stdout).ok, true);
});

test('refusal classes are distinguishable and never echo an exception message', (t) => {
  const f = fixture(t);
  const cases = [
    [['--ref', 'no-such-ref-fixture'], 'bad-ref'],
    [['--not-a-flag', 'x'], 'invalid-arguments'],
    [['--policy', 'absent/policy.json'], 'policy-not-in-ref'],
  ];
  for (const [extra, rule] of cases) {
    const result = checkCli(f.repo, extra);
    assert.equal(result.code, 1, `${rule} must exit 1`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.findings[0].rule, rule);
    assert.equal(PUBLIC_TREE_FAILURE_RULES.includes(report.findings[0].rule), true);
    // No absolute operator path, no git argv, no raw message.
    assert.equal(result.stdout.includes(f.repo), false);
    assert.equal(result.stdout.includes('Command failed'), false);
    assert.equal(/\/(?:Users|home|private|tmp|var)\//.test(result.stdout), false);
  }
  // An unparseable committed policy is a selector problem, not a missing one.
  writeFileSync(join(f.repo, 'public-export.json'), JSON.stringify({ ...basePolicy, ignoreSecrets: true })); f.commit();
  const malformed = JSON.parse(checkCli(f.repo).stdout);
  assert.deepEqual(malformed.findings, [{ rule: 'invalid-selector', path: 'public-export.json' }]);
});

test('a syntactically malformed committed policy is a typed selector failure, not unknown', (t) => {
  // REV-L9 §2. After policy-not-in-ref this is the likeliest real refusal — someone edits the
  // committed policy and breaks a comma — and it used to report `unknown` with no path at all.
  const f = fixture(t);
  writeFileSync(join(f.repo, 'public-export.json'), '{ "schemaVersion": 1, "include": ["README.md",] }');
  f.commit();
  const result = checkCli(f.repo);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false); assert.equal(report.manifest, null);
  assert.deepEqual(report.findings, [{ rule: 'invalid-selector', path: 'public-export.json' }]);
  // The parser's own message carries a byte offset and V8-version-specific wording. Neither escapes.
  assert.equal(/position \d+/.test(result.stdout), false);
  assert.equal(result.stdout.includes('Unexpected'), false);
  assert.equal(result.stdout.includes('in JSON'), false);
});

test('a malformed policy names the selected --policy path, not the default', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'docs-policy.json'), 'not json at all');
  f.commit();
  const report = JSON.parse(checkCli(f.repo, ['--policy', 'docs-policy.json']).stdout);
  assert.deepEqual(report.findings, [{ rule: 'invalid-selector', path: 'docs-policy.json' }]);
});

test('publicTreeFailureEnvelope classifies without reading the filesystem', () => {
  const cases = [
    [new Error('Policy must be a bounded regular blob in the selected commit.'), [], 'policy-not-in-ref'],
    [new Error('Invalid public-export include paths.'), [], 'invalid-selector'],
    [new Error('Invalid public-export policy schema.'), [], 'invalid-selector'],
    [new Error('Content review exceptions require an exact path, SHA-256 and nonempty reason.'), [], 'invalid-selector'],
    [new Error('Duplicate reviewed-content path.'), [], 'invalid-selector'],
    [new Error('Source tree exceeds file-count bound.'), [], 'bounds'],
    [new Error('Selected tree exceeds total-byte bound.'), [], 'bounds'],
    [new Error('Expected unique --repo, --ref, --policy or export --output with a value.'), [], 'invalid-arguments'],
    [Object.assign(new Error('Command failed: git rev-parse'), { status: 128 }), [], 'bad-ref'],
    [Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }), [], 'bad-ref'],
    // REV-L9 §2: this case used to pin 'unknown'. The policy blob is the only JSON this CLI
    // parses, so a SyntaxError IS a malformed selected policy and must say so.
    [new SyntaxError('Unexpected token } in JSON at position 5'), [], 'invalid-selector'],
    [new SyntaxError("Expected ',' or '}' after property value in JSON at position 41"), [], 'invalid-selector'],
    [new Error('Something nobody modelled.'), [], 'unknown'],
    [undefined, [], 'unknown'],
  ];
  for (const [error, argv, rule] of cases) {
    const envelope = publicTreeFailureEnvelope(error, argv);
    assert.deepEqual(Object.keys(envelope).sort(), ['findings', 'manifest', 'ok']);
    assert.equal(envelope.ok, false); assert.equal(envelope.manifest, null);
    assert.equal(envelope.findings.length, 1);
    assert.equal(envelope.findings[0].rule, rule, `expected ${rule}`);
    assert.equal(JSON.stringify(envelope).includes(error?.message ?? 'never'), false);
  }
  // Argument failures name no path at all rather than guessing one.
  assert.deepEqual(
    publicTreeFailureEnvelope(new Error('Expected unique --repo, --ref, --policy or export --output with a value.'), ['--policy', 'x.json']).findings,
    [{ rule: 'invalid-arguments' }]
  );
  // The unsafe-policy class is the ONLY one whose path is hashed: it is the one class whose
  // path is known to have failed the safety/sensitivity gate.
  const unsafe = publicTreeFailureEnvelope(new Error('Policy must be a safe repository-relative committed file.'), ['--policy', '/absolute/policy.json']);
  assert.deepEqual(unsafe.findings, [{ rule: 'invalid-selector', pathHash: sha256('/absolute/policy.json') }]);
  assert.equal(JSON.stringify(unsafe).includes('/absolute/'), false);
});

test('policyPathFromArgv recovers the selected policy and refuses to invent one', () => {
  assert.equal(policyPathFromArgv([]), 'public-export.json');
  assert.equal(policyPathFromArgv(['--repo', '/x']), 'public-export.json');
  assert.equal(policyPathFromArgv(['--policy', 'docs/policy.json']), 'docs/policy.json');
  assert.equal(policyPathFromArgv(['--repo', '/x', '--policy', 'a.json', '--ref', 'HEAD']), 'a.json');
  // A dangling or empty --policy has no value to report.
  assert.equal(policyPathFromArgv(['--policy']), 'public-export.json');
  assert.equal(policyPathFromArgv(['--policy', '']), 'public-export.json');
  assert.equal(policyPathFromArgv(['--policy', '--ref']), 'public-export.json');
  assert.equal(policyPathFromArgv(), 'public-export.json');
});

test('nested repo input resolves the whole checkout and cannot export back inside it', (t) => {
  const f = fixture(t); const nested = join(f.repo, 'src');
  const result = inspectPublicTree({ repo: nested });
  assert.deepEqual(result.manifest, f.inspect().manifest);
  assert.throws(() => exportPublicTree({ repo: nested, destination: join(f.repo, 'inside-export'), inspection: result }), /outside/);
  assert.equal(existsSync(join(f.repo, 'inside-export')), false);
});

test('relative and lexically noncanonical output paths are refused before any write', (t) => {
  const f = fixture(t); const result = f.inspect();
  for (const destination of ['relative-output', f.root + '/discard/../out', f.root + '//out', f.root + '/out/']) {
    assert.throws(() => exportPublicTree({ repo: f.repo, destination, inspection: result }), /canonical/);
  }
  assert.equal(existsSync(join(f.root, 'out')), false);
});

function interceptManifestWrite(t, inject) {
  const original = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function (path, ...rest) {
    original(path, ...rest);
    if (/[/\\]PUBLIC_EXPORT_MANIFEST\.json$/.test(String(path))) inject(String(path), original);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('manifest corruption and unexpected tree entries fail runtime readback and clean the owned staging directory', (t) => {
  const f = fixture(t); const result = f.inspect(); let stage;
  interceptManifestWrite(t, (path, write) => { stage = dirname(path); write(path, '{}'); });
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: result }), /manifest readback/);
  assert.equal(existsSync(stage), false); assert.equal(existsSync(join(f.root, 'out')), false);
});

test('full-tree readback rejects an unexpected empty directory', (t) => {
  const f = fixture(t); const result = f.inspect(); let stage;
  interceptManifestWrite(t, (path) => { stage = dirname(path); mkdirSync(join(stage, 'unexpected')); });
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: result }), /unexpected directory/);
  assert.equal(existsSync(stage), false);
});

test('Windows removes the destination reservation before publishing the staged tree', (t) => {
  const f = fixture(t); const result = f.inspect(); const output = join(f.root, 'out'); const operations = [];
  const originalRmdir = fs.rmdirSync; const originalRename = fs.renameSync;
  t.mock.method(fs, 'rmdirSync', function (path, ...rest) {
    if (path === output) operations.push('remove-reservation');
    return originalRmdir(path, ...rest);
  });
  t.mock.method(fs, 'renameSync', function (source, destination, ...rest) {
    if (destination === output) operations.push('publish-staging');
    return originalRename(source, destination, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.deepEqual(exportPublicTree({ repo: f.repo, destination: output, inspection: result, platform: 'win32' }), result.manifest);
  assert.deepEqual(operations, ['remove-reservation', 'publish-staging']);
  assert.equal(readFileSync(join(output, 'README.md'), 'utf8'), 'A public fixture.\n');
});

test('failure cleanup never removes a replacement directory with another inode', (t) => {
  const f = fixture(t); const result = f.inspect(); let replacement;
  interceptManifestWrite(t, (path, write) => {
    replacement = dirname(path); fs.renameSync(replacement, replacement + '-moved');
    mkdirSync(replacement); write(join(replacement, 'keep'), 'foreign fixture bytes');
  });
  assert.throws(() => exportPublicTree({ repo: f.repo, destination: join(f.root, 'out'), inspection: result }), /ownership changed/);
  assert.equal(readFileSync(join(replacement, 'keep'), 'utf8'), 'foreign fixture bytes');
  assert.equal(existsSync(join(f.root, 'out')), false);
});

// OSS-W1.1/1.2. `required[]` is the export gate's floor: a file listed there and absent from the
// tree is a `required-file-missing` finding, and three of them (NOTICE, SECURITY.md,
// .github/CODEOWNERS) sat unwritten for weeks. The fixture tests above prove the RULE fires; this
// one proves THIS repository satisfies it, which is the half that actually rotted.
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('every required[] file in this repository\'s own policy exists in the tree', () => {
  const policy = JSON.parse(readFileSync(join(repoRoot, 'public-export.json'), 'utf8'));
  assert.ok(policy.required.length > 0, 'public-export.json declares no required files');
  const missing = policy.required.filter((path) => !existsSync(join(repoRoot, path)));
  assert.deepEqual(missing, [], 'required[] names files that do not exist: ' + missing.join(', '));
});

test('the private reviewed-Hermes-history fixture stays out of the public export', () => {
  // Its two commit objects carry an upstream author identity; the CLI tests that need them skip
  // when the file is absent, so excluding it must never be traded for a weaker production pin.
  const policy = JSON.parse(readFileSync(join(repoRoot, 'public-export.json'), 'utf8'));
  assert.ok(policy.exclude.includes('apps/cli/test/fixtures/hermes-reviewed-history.private.json'));
});

test('mined dogfood candidates stay out of the public export', () => {
  // Notes mined from real scratchpads and tool receipts; nothing in the exported tree reads them.
  const policy = JSON.parse(readFileSync(join(repoRoot, 'public-export.json'), 'utf8'));
  assert.ok(policy.exclude.includes('packages/bench/battery/candidates/'));
  assert.ok(policy.exclude.includes('scripts/fleet-assets.private-guard.json'));
});

test('host-operations scripts for the private deployment stay out of the public export', () => {
  // They describe how the hosted server is laid out and only run there; tests that read them
  // skip when they are absent.
  const policy = JSON.parse(readFileSync(join(repoRoot, 'public-export.json'), 'utf8'));
  for (const path of [
    'scripts/deploy.sh',
    'scripts/host-pull-sync.sh',
    'scripts/fleet-host-selfsync.sh',
    'scripts/host-write-deploy-metadata.sh',
    'scripts/rollback.sh',
    'scripts/systemeval-backup.sh',
    'scripts/host/'
  ]) {
    assert.ok(policy.exclude.includes(path), `${path} must be excluded`);
  }
  // The self-hosting surface stays exported.
  for (const path of ['docker-compose.yml', 'Dockerfile', 'scripts/serai-sync-daemon.sh', 'scripts/run-due-schedules.sh']) {
    assert.ok(policy.include.some((selector) => selector.endsWith('/') ? path.startsWith(selector) : path === selector), `${path} must be included`);
    assert.ok(!policy.exclude.some((selector) => selector.endsWith('/') ? path.startsWith(selector) : path === selector), `${path} must not be excluded`);
  }
});

test('the license, security and ownership files carry real content, not a placeholder', () => {
  // A required file that exists but says nothing passes the checker and fails the reader, so the
  // three OSS-W1 files are pinned on the one claim each of them has to make.
  const read = (name) => readFileSync(join(repoRoot, name), 'utf8');
  assert.match(read('NOTICE'), /Apache License, Version 2\.0/);
  assert.match(read('SECURITY.md'), /security advisor/i);
  assert.equal(/\b\S+@\S+\.\S+\b/.test(read('SECURITY.md')), false, 'SECURITY.md must not route reports to a personal address');
  assert.match(read('.github/CODEOWNERS'), /^\*\s+@avenoxai$/m);
});

test('the public export ships exactly the installed product skills and the host-command example', () => {
  // hub connect / hub update install the router, the domain sub-skills and the closeout skill from
  // .agents/skills, so the export must carry each of them. The roster is read from the manifest
  // source so this list cannot drift from what the installer copies.
  const policy = JSON.parse(readFileSync(join(repoRoot, 'public-export.json'), 'utf8'));
  const selects = (path, selector) => selector.endsWith('/') ? path.startsWith(selector) : path === selector;
  const exported = (path) => policy.include.some((s) => selects(path, s)) && !policy.exclude.some((s) => selects(path, s));
  const manifest = readFileSync(join(repoRoot, 'packages/core/src/skills-manifest.ts'), 'utf8');
  const subSkills = [...(/EXPECTED_SUBSKILLS = \[([\s\S]*?)\] as const/.exec(manifest)?.[1] ?? '').matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
  const router = /ROUTER_SKILL = "([a-z0-9-]+)"/.exec(manifest)?.[1];
  const closeout = /CLOSEOUT_SKILL = "([a-z0-9-]+)"/.exec(manifest)?.[1];
  assert.equal(subSkills.length, 17, 'could not read EXPECTED_SUBSKILLS from the manifest');
  const product = [router, ...subSkills, closeout];
  for (const slug of product) {
    // Explicit per-skill selectors: a new private skill directory stays out of the export by default.
    assert.ok(policy.include.includes(`.agents/skills/${slug}/`), `${slug} must be included by its own selector`);
    assert.ok(exported(`.agents/skills/${slug}/SKILL.md`), `${slug}/SKILL.md must be exported`);
  }
  assert.ok(!policy.include.some((selector) => selector === '.agents/' || selector === '.agents/skills/'), 'no blanket .agents selector');
  for (const selector of policy.include.filter((entry) => entry.startsWith('.agents/'))) {
    assert.ok(product.some((slug) => selector === `.agents/skills/${slug}/`), `${selector} is not a product skill`);
  }
  // Private skills and the operator-local roster stay out; the dated campaign log is excluded.
  for (const slug of ['fable-orchestration', 'serai-remote-codex', 'serai-growth-cycle', 'source-command-commit', 'source-command-merge']) {
    assert.ok(!exported(`.agents/skills/${slug}/SKILL.md`), `${slug} must not be exported`);
  }
  assert.ok(!exported('.agents/operator-local-skills.json'));
  assert.ok(policy.exclude.includes('.agents/skills/serai-codex-fleet/references/campaign-log-2026-06-to-07.md'));
  // Every exported skill file exists in this checkout (a renamed reference would otherwise vanish).
  for (const slug of product) assert.ok(existsSync(join(repoRoot, '.agents/skills', slug, 'SKILL.md')), `${slug} source missing`);
  // README points at the placeholder host-command config; it ships.
  assert.ok(exported('host-command.config.example.json'));
  assert.ok(existsSync(join(repoRoot, 'host-command.config.example.json')));
  for (const path of ['.agents/skills/serai-agent-bootstrap/SKILL.md', '.agents/skills/serai-skill-forge/SKILL.md']) {
    assert.ok(policy.required.includes(path), `${path} must be required`);
  }
});
