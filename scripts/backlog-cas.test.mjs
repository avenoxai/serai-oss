import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";

import {
  appendBacklogCas,
  closeBacklogItemCas,
  hashBacklogContent,
  readBacklogHash,
  resolveDefaultBacklogPath,
  runBacklogCasCli
} from "./backlog-cas.mjs";

let root;
let backlogPath;
const backlogTemplatePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "templates",
  "backlog.md"
);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-backlog-cas-"));
  backlogPath = join(root, "backlog.md");
  writeFileSync(backlogPath, "# Backlog\n\n- [ ] existing\n", "utf8");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("hash reports the exact current backlog digest", () => {
  const current = readFileSync(backlogPath, "utf8");
  assert.deepEqual(readBacklogHash(backlogPath), {
    path: backlogPath,
    sha256: hashBacklogContent(current)
  });
});

test("hash bootstraps a missing ignored backlog from the tracked seed", () => {
  rmSync(backlogPath);
  const template = readFileSync(backlogTemplatePath, "utf8");

  assert.deepEqual(readBacklogHash(backlogPath), {
    path: backlogPath,
    sha256: hashBacklogContent(template)
  });
  assert.equal(readFileSync(backlogPath, "utf8"), template);
});

test("append bootstraps a missing backlog without overwriting the seed", () => {
  rmSync(backlogPath);
  const template = readFileSync(backlogTemplatePath, "utf8");
  const expectedSha256 = hashBacklogContent(template);

  appendBacklogCas({
    path: backlogPath,
    expectedSha256,
    content: "- [ ] first clean-checkout item"
  });

  assert.equal(
    readFileSync(backlogPath, "utf8"),
    `${template}- [ ] first clean-checkout item\n`
  );
});

test("append atomically adds one newline-terminated payload and returns the next digest", () => {
  const before = readBacklogHash(backlogPath);
  const result = appendBacklogCas({
    path: backlogPath,
    expectedSha256: before.sha256,
    content: "- [ ] appended"
  });

  const current = readFileSync(backlogPath, "utf8");
  assert.equal(current, "# Backlog\n\n- [ ] existing\n- [ ] appended\n");
  assert.equal(result.previousSha256, before.sha256);
  assert.equal(result.sha256, hashBacklogContent(current));
  assert.equal(result.bytesAppended, Buffer.byteLength("- [ ] appended\n"));
});

test("stale compare-and-swap input cannot overwrite a newer append", () => {
  const stale = readBacklogHash(backlogPath).sha256;
  appendBacklogCas({ path: backlogPath, expectedSha256: stale, content: "- [ ] winner" });
  const afterWinner = readFileSync(backlogPath, "utf8");

  assert.throws(
    () => appendBacklogCas({ path: backlogPath, expectedSha256: stale, content: "- [ ] stale writer" }),
    /backlog CAS mismatch.*Re-run pnpm backlog:hash/
  );
  assert.equal(readFileSync(backlogPath, "utf8"), afterWinner);
});

test("close atomically checks exactly one named open item", () => {
  writeFileSync(backlogPath, "# Backlog\n\n- [ ] **O-16. stale claim** details\n", "utf8");
  const before = readBacklogHash(backlogPath);

  const result = closeBacklogItemCas({
    path: backlogPath,
    expectedSha256: before.sha256,
    item: "O-16"
  });

  const current = readFileSync(backlogPath, "utf8");
  assert.equal(current, "# Backlog\n\n- [x] **O-16. stale claim** details\n");
  assert.equal(result.previousSha256, before.sha256);
  assert.equal(result.sha256, hashBacklogContent(current));
});

test("close refuses missing, already-closed, ambiguous, and unsafe item identifiers", () => {
  const original = "# Backlog\n\n- [ ] **A1. first**\n- [ ] **A1. duplicate**\n- [x] **O-16. done**\n";
  writeFileSync(backlogPath, original, "utf8");
  const expectedSha256 = hashBacklogContent(original);

  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256, item: "A1" }),
    /exactly one open A1 item, found 2/
  );
  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256, item: "O-16" }),
    /exactly one open O-16 item, found 0/
  );
  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256, item: "A1.*" }),
    /safe --item identifier/
  );
  assert.equal(readFileSync(backlogPath, "utf8"), original);
});

test("CLI close emits a machine-readable result", () => {
  writeFileSync(backlogPath, "- [ ] **HUBREV-P11. close me**\n", "utf8");
  const expectedSha256 = readBacklogHash(backlogPath).sha256;
  const result = runBacklogCasCli([
    "close", "--path", backlogPath, "--expected-sha256", expectedSha256, "--item", "HUBREV-P11"
  ]);

  assert.equal(result.item, "HUBREV-P11");
  assert.equal(readFileSync(backlogPath, "utf8"), "- [x] **HUBREV-P11. close me**\n");
});

test("close flips only the named row when the row text holds replacement patterns", () => {
  const row = "- [ ] **RAKE-7 (S)** pid `$$`, quote `$'x'`, match `$&`, before `$``";
  const original = `# Backlog\n\n- [ ] **KEEP-1** stays open\n${row}\n- [ ] **KEEP-2** stays open\n`;
  writeFileSync(backlogPath, original, "utf8");

  closeBacklogItemCas({ path: backlogPath, expectedSha256: hashBacklogContent(original), item: "RAKE-7" });

  assert.equal(readFileSync(backlogPath, "utf8"), original.replace("- [ ] **RAKE-7", () => "- [x] **RAKE-7"));
});

test("close flips the row itself, not an earlier line that quotes it", () => {
  const original = "# Backlog\n\n> - [ ] **A1. first**\n- [ ] **A1. first**\n";
  writeFileSync(backlogPath, original, "utf8");

  closeBacklogItemCas({ path: backlogPath, expectedSha256: hashBacklogContent(original), item: "A1" });

  assert.equal(readFileSync(backlogPath, "utf8"), "# Backlog\n\n> - [ ] **A1. first**\n- [x] **A1. first**\n");
});

test("close never treats a dotted sub-item as its parent", () => {
  const original = "- [x] **SEC-1. parent, already closed**\n- [ ] **SEC-1.b child, still open**\n- [ ] **OSS-W1.8 sibling**\n- [ ] **OSS-W1.8b other sibling**\n";
  writeFileSync(backlogPath, original, "utf8");
  const expectedSha256 = hashBacklogContent(original);

  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256, item: "SEC-1" }),
    /exactly one open SEC-1 item, found 0/
  );
  assert.equal(readFileSync(backlogPath, "utf8"), original);

  closeBacklogItemCas({ path: backlogPath, expectedSha256, item: "OSS-W1.8" });
  assert.equal(readFileSync(backlogPath, "utf8"), original.replace("- [ ] **OSS-W1.8 ", "- [x] **OSS-W1.8 "));
});

for (const [label, row, item] of [
  ["a bare bold id", "- [ ] **P0-4** dead half", "P0-4"],
  ["an id closed by a period", "- [ ] **A7.** title", "A7"],
  ["an id closed by a colon", "- [ ] **CD-2-FU-1:** title", "CD-2-FU-1"],
  ["an id followed by a size note", "- [ ] **GIT-BARE-0918 (S · repo hygiene).** text", "GIT-BARE-0918"],
  ["an id with lowercase letters", "- [ ] **B134-b (S)** text", "B134-b"],
  ["a row that ends in a carriage return", "- [ ] **CR-1** text\r", "CR-1"]
]) {
  test(`close accepts ${label}`, () => {
    const original = `# Backlog\n\n${row}\n- [ ] **OTHER-1** untouched\n`;
    writeFileSync(backlogPath, original, "utf8");

    closeBacklogItemCas({ path: backlogPath, expectedSha256: hashBacklogContent(original), item });

    assert.equal(
      readFileSync(backlogPath, "utf8"),
      `# Backlog\n\n${row.replace("- [ ]", "- [x]")}\n- [ ] **OTHER-1** untouched\n`
    );
  });
}

test("close refuses identifiers that are empty or carry pattern or path characters", () => {
  const original = readFileSync(backlogPath, "utf8");
  const expectedSha256 = hashBacklogContent(original);
  for (const item of ["", "-A1", ".A1", "A 1", "A1*", "A1/../x", "A1\n- [ ] **B2", "[A1"]) {
    assert.throws(
      () => closeBacklogItemCas({ path: backlogPath, expectedSha256, item }),
      /safe --item identifier/,
      JSON.stringify(item)
    );
  }
  assert.equal(readFileSync(backlogPath, "utf8"), original);
});

test("a stale hash cannot close a row after another writer changed the backlog", () => {
  const original = "# Backlog\n\n- [ ] **O-16** stale claim\n";
  writeFileSync(backlogPath, original, "utf8");
  const stale = hashBacklogContent(original);
  appendBacklogCas({ path: backlogPath, expectedSha256: stale, content: "- [ ] **O-17** winner" });
  const afterWinner = readFileSync(backlogPath, "utf8");

  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256: stale, item: "O-16" }),
    /backlog CAS mismatch.*Re-run pnpm backlog:hash/
  );
  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256: "not-a-digest", item: "O-16" }),
    /--expected-sha256 must be a 64-character hexadecimal SHA-256 digest/
  );
  assert.equal(readFileSync(backlogPath, "utf8"), afterWinner);
});

test("an active writer lock rejects a close without changing content", () => {
  const original = "- [ ] **O-16** held\n";
  writeFileSync(backlogPath, original, "utf8");
  const lockFd = openSync(`${backlogPath}.lock`, "wx", 0o600);
  try {
    assert.throws(
      () => closeBacklogItemCas({ path: backlogPath, expectedSha256: hashBacklogContent(original), item: "O-16" }),
      (error) => {
        assert.match(error.message, /^backlog close already in progress: .*backlog\.md\.lock$/);
        assert.doesNotMatch(error.message, /append already in progress/);
        return true;
      }
    );
    assert.equal(readFileSync(backlogPath, "utf8"), original);
  } finally {
    closeSync(lockFd);
    rmSync(`${backlogPath}.lock`, { force: true });
  }
});

test("a refused close leaves no lock or temp file behind", () => {
  const original = "- [x] **O-16** done\n";
  writeFileSync(backlogPath, original, "utf8");

  assert.throws(
    () => closeBacklogItemCas({ path: backlogPath, expectedSha256: hashBacklogContent(original), item: "O-16" }),
    /found 0/
  );
  assert.deepEqual(readdirSync(root), ["backlog.md"]);
});

test("an active canonical writer lock rejects a second writer without changing content", () => {
  const before = readFileSync(backlogPath, "utf8");
  const lockFd = openSync(`${backlogPath}.lock`, "wx", 0o600);
  try {
    assert.throws(
      () => appendBacklogCas({
        path: backlogPath,
        expectedSha256: hashBacklogContent(before),
        content: "- [ ] blocked"
      }),
      /backlog append already in progress/
    );
    assert.equal(readFileSync(backlogPath, "utf8"), before);
  } finally {
    closeSync(lockFd);
    rmSync(`${backlogPath}.lock`, { force: true });
  }
});

test("CLI contract accepts content files and emits a machine-readable result", () => {
  const payloadPath = join(root, "payload.txt");
  writeFileSync(payloadPath, "- [ ] from file\n", "utf8");
  const expected = readBacklogHash(backlogPath).sha256;

  const result = runBacklogCasCli([
    "append",
    "--",
    "--path",
    backlogPath,
    "--expected-sha256",
    expected,
    "--content-file",
    payloadPath
  ]);

  assert.equal(result.previousSha256, expected);
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.match(readFileSync(backlogPath, "utf8"), /- \[ \] from file\n$/);
});

// ------------------------------------------------ default path across linked worktrees

const backlogCasScriptPath = fileURLToPath(new URL("./backlog-cas.mjs", import.meta.url));

/** Ambient GIT_* (e.g. GIT_DIR leaked from a hook) would override cwd-based discovery. */
function isolatedGitEnv(ceiling) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_CEILING_DIRECTORIES: ceiling };
}

function git(cwd, env, ...args) {
  execFileSync(
    "git",
    ["-c", "user.name=backlog-cas-test", "-c", "user.email=backlog-cas@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env, stdio: "ignore" }
  );
}

/** A main checkout that tracks reports/backlog.md plus a linked worktree checked out from it. */
function mainCheckoutWithLinkedWorktree() {
  const base = realpathSync(root);
  const env = isolatedGitEnv(base);
  const main = join(base, "main");
  const worktree = join(base, "wt");
  mkdirSync(join(main, "reports"), { recursive: true });
  git(main, env, "init", "-q");
  writeFileSync(join(main, "reports", "backlog.md"), "# Backlog\n\n- [ ] committed\n", "utf8");
  git(main, env, "add", "reports/backlog.md");
  git(main, env, "commit", "-q", "-m", "track backlog");
  git(main, env, "worktree", "add", "-q", "--detach", worktree);
  return { base, env, main, worktree, liveBacklog: join(main, "reports", "backlog.md") };
}

test("the default backlog path resolves to the main checkout from a linked worktree", () => {
  const { env, worktree, liveBacklog } = mainCheckoutWithLinkedWorktree();
  assert.equal(resolveDefaultBacklogPath(worktree, env), liveBacklog);
});

test("the default backlog path resolves to the main checkout root from a subdirectory", () => {
  const { env, main, liveBacklog } = mainCheckoutWithLinkedWorktree();
  const nested = join(main, "scripts", "deep");
  mkdirSync(nested, { recursive: true });
  assert.equal(resolveDefaultBacklogPath(nested, env), liveBacklog);
});

test("outside a git checkout the default backlog path stays cwd-relative", () => {
  const base = realpathSync(root);
  const plain = join(base, "plain");
  mkdirSync(plain);
  assert.equal(
    resolveDefaultBacklogPath(plain, isolatedGitEnv(base)),
    join(plain, "reports", "backlog.md")
  );
});

test("a CLI append from a linked worktree lands in the live backlog, never the stale copy", () => {
  const { env, worktree, liveBacklog } = mainCheckoutWithLinkedWorktree();
  const staleCopy = join(worktree, "reports", "backlog.md");
  writeFileSync(liveBacklog, "# Backlog\n\n- [ ] committed\n- [ ] live claim\n", "utf8");
  const staleBefore = readFileSync(staleCopy, "utf8");

  const run = spawnSync(
    process.execPath,
    [
      backlogCasScriptPath,
      "append",
      "--expected-sha256",
      hashBacklogContent(readFileSync(liveBacklog, "utf8")),
      "--content",
      "- [ ] from worktree"
    ],
    { cwd: worktree, env, encoding: "utf8" }
  );

  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).path, liveBacklog);
  assert.equal(
    readFileSync(liveBacklog, "utf8"),
    "# Backlog\n\n- [ ] committed\n- [ ] live claim\n- [ ] from worktree\n"
  );
  assert.equal(readFileSync(staleCopy, "utf8"), staleBefore);
});

test("a CLI close from a linked worktree flips the live backlog row, never the stale copy", () => {
  const { env, worktree, liveBacklog } = mainCheckoutWithLinkedWorktree();
  const staleCopy = join(worktree, "reports", "backlog.md");
  writeFileSync(liveBacklog, "# Backlog\n\n- [ ] committed\n- [ ] **LIVE-1** live claim\n", "utf8");
  const staleBefore = readFileSync(staleCopy, "utf8");

  const run = spawnSync(
    process.execPath,
    [
      backlogCasScriptPath,
      "close",
      "--expected-sha256",
      hashBacklogContent(readFileSync(liveBacklog, "utf8")),
      "--item",
      "LIVE-1"
    ],
    { cwd: worktree, env, encoding: "utf8" }
  );

  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).item, "LIVE-1");
  assert.equal(readFileSync(liveBacklog, "utf8"), "# Backlog\n\n- [ ] committed\n- [x] **LIVE-1** live claim\n");
  assert.equal(readFileSync(staleCopy, "utf8"), staleBefore);
});
