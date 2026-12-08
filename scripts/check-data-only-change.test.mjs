import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  DATA_FILE_CHECKS, DATA_SECRET_PATTERNS, MUST_NOT_BE_IGNORED, MUST_STAY_IGNORED,
  addedLines, checkDataOnlyChange, checkerGitEnv, committedAdditions, conflictMarkerLineNumbers, conflictMarkerLines,
  gitignoreEditViolations, isObviousFixture, parseArguments, resolveBaseTree, secretFindings,
} from "./check-data-only-change.mjs";
import { DATA_ONLY_FILES } from "./verify-fast.mjs";

const SCRIPT = fileURLToPath(new URL("./check-data-only-change.mjs", import.meta.url));
const CHECKOUT = fileURLToPath(new URL("..", import.meta.url));

// Credential-shaped strings are assembled at runtime from obviously synthetic parts, so no
// scanner (ours, GitHub push protection) ever sees a token-shaped literal in this file.
const SHAPES = [
  ["provider-token", "sk-" + "a1".repeat(15)],
  ["provider-token", "gh" + "p_" + "A1".repeat(18)],
  ["stripe-secret-key", "sk_" + "live_" + "Z9".repeat(10)],
  ["supabase-access-token", "sb" + "p_" + "0f".repeat(20)],
  ["aws-access-key", "AK" + "IA" + "Z".repeat(16)],
  ["jwt", "ey" + "J" + "a".repeat(12) + "." + "b".repeat(12) + "." + "c".repeat(12)],
  ["credential-url", "postgres://fixture:" + "pw" + "@db.example.invalid/app"],
  ["private-key", "-----BEGIN " + "RSA PRIVATE KEY-----"],
  ["serai-token", "sa" + "t_" + "Q".repeat(43)],
  ["supabase-secret-key", "sb_" + "secret_" + "Qz".repeat(12)],
  ["google-api-key", "AI" + "za" + "Qz9".repeat(12)],
  ["provider-token", "hf" + "_" + "Qz".repeat(17)],
  ["stripe-secret-key", "wh" + "sec_" + "Qz".repeat(14)],
];
const shape = type => SHAPES.find(([candidate]) => candidate === type)[1];
const secretProblem = (label, line, type) => `${label}:${line}: added line matches the ${type} credential shape (text withheld)`;
const markerProblem = (label, line) => `${label}:${line}: added line is a leftover conflict marker`;
// The shape of the fixture the committed backlog quotes (its line 1853 on 2026-09-24): the
// CLAUDE.md-style marker right after the prefix, followed by ordinary characters.
const QUOTED_FIXTURE = "sk-" + "FAKE_" + "Ab12_" + "Cd34Ef5_" + "Gh67_" + "ijk";

// Unprivileged Windows cannot create symlinks, so the symlink cases skip there
// with a stated reason. The probe is consulted on win32 ONLY: a POSIX host always
// runs them, so a broken symlink there is a loud failure and never a silent skip.
function symlinkSkipReason(platform = process.platform, probe = probeSymlink) {
  if (platform !== "win32") return false;
  return probe() ? false : "symlink creation is not permitted on this Windows host";
}

function probeSymlink() {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "serai-symlink-probe-"));
    const target = join(dir, "target");
    writeFileSync(target, "x");
    symlinkSync(target, join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const SYMLINK_SKIP = symlinkSkipReason();

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: checkerGitEnv(process.env) });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// The fixture repository ignores files exactly as this checkout does: its root .gitignore is this
// checkout's committed one, so every sentinel holds at the base and each test changes one rule.
const REAL_GITIGNORE = (() => {
  const committed = spawnSync("git", ["show", "HEAD:.gitignore"], { cwd: CHECKOUT, encoding: "utf8", env: checkerGitEnv(process.env) });
  return committed.status === 0 ? committed.stdout : readFileSync(join(CHECKOUT, ".gitignore"), "utf8");
})();
const LINES_IN_GITIGNORE = REAL_GITIGNORE.split("\n").length - (REAL_GITIGNORE.endsWith("\n") ? 1 : 0);
const lineOf = rule => { const index = REAL_GITIGNORE.split("\n").indexOf(rule); assert.notEqual(index, -1, rule); return index + 1; };
const notAdditive = violation => `.gitignore: not purely additive: ${violation}`;
function replaceLine(content, line, replacement) {
  const lines = content.split("\n");
  const index = lines.indexOf(line);
  assert.notEqual(index, -1, `the committed .gitignore no longer has the line ${JSON.stringify(line)}; update this test`);
  lines.splice(index, 1, ...(replacement === null ? [] : [replacement]));
  return lines.join("\n");
}

function commitAll(root, message = "fixture") {
  git(root, "add", "-A");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

// A small repository shaped like this one: the real root .gitignore, the tracked backlog, a tracked
// icons asset, a nested .gitignore that re-includes SQL files, and a base commit to diff from.
function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), "serai-data-check-"));
  try {
    git(root, "init", "-q");
    const write = (path, content) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), content); };
    write(".gitignore", REAL_GITIGNORE);
    write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n");
    write("apps/web/public/icons/logo.webp", "webp");
    write("supabase/.gitignore", "!*.sql\n");
    write("supabase/migrations/0001_init.sql", "select 1;\n");
    write("top.sql", "select 2;\n");
    write("README.md", "# Fixture\n");
    const base = commitAll(root, "base");
    return fn({ root, base, write });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const check = (root, base, ...paths) => checkDataOnlyChange({ root, base, paths });
const short = sha => sha.slice(0, 12);

describe("DATA_FILE_CHECKS", () => {
  it("covers exactly the paths the verify:fast planner routes to the data lane", () => {
    assert.deepEqual(Object.keys(DATA_FILE_CHECKS).sort(), Object.keys(DATA_ONLY_FILES).sort());
  });
});

describe("secretFindings", () => {
  it("names every credential shape it knows, one finding per shape", () => {
    const covered = new Set(SHAPES.map(([type]) => type));
    assert.deepEqual([...covered].sort(), DATA_SECRET_PATTERNS.map(([type]) => type).sort(), "every pattern has a fixture above");
    for (const [type, value] of SHAPES) {
      assert.deepEqual(secretFindings([{ line: 7, text: `note: ${value} end` }]), [{ line: 7, type }], type);
    }
  });

  it("carries the commit through when the added line has one", () => {
    assert.deepEqual(secretFindings([{ line: 2, text: shape("aws-access-key"), commit: "abc123" }]), [{ line: 2, type: "aws-access-key", commit: "abc123" }]);
  });

  it("lets a fixture through when the marker opens the secret part", () => {
    for (const text of [
      "use `" + "sk-" + "FAKE_TEST_TOKEN_" + "x".repeat(21) + "` in tests",
      `- [x] the CLAUDE.md-prescribed fake fixture \`${QUOTED_FIXTURE}\``,
      "sk-" + "TEST" + "a1".repeat(12),
      "gh" + "p_" + "EXAMPLE" + "A1".repeat(14),
      "sb" + "p_" + "x".repeat(40),
      "postgres://user:" + "FAKE" + "@db.example.invalid/app",
      "postgres://postgres:" + "[YOUR-PASSWORD]" + "@db.example.invalid:5432/postgres",
      "postgres://app:" + "${PGPASSWORD}" + "@db.example.invalid/app",
      "postgres://app:" + "$PGPASSWORD" + "@db.example.invalid/app",
      "postgres://app:" + "<password>" + "@db.example.invalid/app",
    ]) assert.deepEqual(secretFindings([{ line: 1, text }]), [], text);
  });

  it("still flags a real-looking token padded with markers anywhere but the start", () => {
    for (const [type, text] of [
      ["provider-token", shape("provider-token") + "EXAMPLE"],
      ["provider-token", "sk-" + "a1B2".repeat(6) + "x".repeat(24)],
      ["supabase-access-token", "sb" + "p_" + "0f".repeat(20) + "FAKE".repeat(10)],
      ["provider-token", "sk-" + "proj-" + "a1B2".repeat(8) + "_FAKE"],
      ["credential-url", "postgres://" + "EXAMPLE" + ":" + "a1B2".repeat(6) + "@db.example.invalid/app"],
      // The AWS documentation key starts with random characters, so it counts as real on purpose.
      ["aws-access-key", "AK" + "IA" + "IOSFODNN7EXAMPLE"],
      // Markers count only in the exact upper case CLAUDE.md uses (review R2-3).
      ["provider-token", "sk-" + "Test" + "Qx9a".repeat(6)],
      ["provider-token", "sk-" + "fake" + "Qx9a".repeat(6)],
      // A URL password is a template only when the WHOLE password is one.
      ["credential-url", "postgres://app:" + "$Qx9a" + "Bc12" + "@db.example.invalid/app"],
      ["credential-url", "postgres://app:" + "test" + "Qx9aBc12" + "@db.example.invalid/app"],
      ["credential-url", "postgres://app:" + "${PGPASSWORD}" + "Qx9a" + "@db.example.invalid/app"],
      ["credential-url", "postgres://app:" + "<a>" + "Qx9a" + "@db.example.invalid/app"],
    ]) assert.deepEqual(secretFindings([{ line: 2, text }]), [{ line: 2, type }], text);
  });

  it("isObviousFixture judges only the start of the secret part", () => {
    assert.equal(isObviousFixture("provider-token", QUOTED_FIXTURE), true);
    assert.equal(isObviousFixture("provider-token", "sk-" + "proj-" + "FAKE" + "a1".repeat(10)), true);
    assert.equal(isObviousFixture("provider-token", "sk-" + "proj-" + "fake" + "a1".repeat(10)), false);
    assert.equal(isObviousFixture("credential-url", "https://u:" + "$PGPASSWORD" + "@"), true);
    assert.equal(isObviousFixture("credential-url", "https://u:" + "$pgpassword" + "@"), false);
    assert.equal(isObviousFixture("provider-token", "sk-" + "a1B2".repeat(8) + "FAKE"), false);
    assert.equal(isObviousFixture("provider-token", "sk-" + "a1B2".repeat(6) + "x".repeat(24)), false);
    assert.equal(isObviousFixture("credential-url", "https://FAKE" + ":" + "a1B2".repeat(4) + "@"), false);
    assert.equal(isObviousFixture("credential-url", "https://a1B2c3" + ":" + "x".repeat(8) + "@"), true);
    assert.equal(isObviousFixture("jwt", shape("jwt")), false);
  });

  it("still flags a real-looking token that shares a line with a fixture", () => {
    const text = QUOTED_FIXTURE + " and " + shape("provider-token");
    assert.deepEqual(secretFindings([{ line: 3, text }]), [{ line: 3, type: "provider-token" }]);
  });

  it("returns nothing for prose, paths and hashes", () => {
    assert.deepEqual(secretFindings([
      { line: 1, text: "- [ ] fix /Users/example/serai/scripts/verify-fast.mjs:850 (sha 4200eb5b3765f52a)" },
      { line: 2, text: "https://app.serai.run/agents and postgres://db.example.invalid/app" },
      { line: 3, text: "" },
    ]), []);
  });
});

describe("conflictMarkerLineNumbers", () => {
  it("flags a whole conflict block, including the separator and the diff3 base marker", () => {
    const text = "# Title\n\n<<<<<<< HEAD\nours\n||||||| merged common ancestors\nbase\n=======\ntheirs\n>>>>>>> origin/main\nafter\n";
    assert.deepEqual([...conflictMarkerLineNumbers(text)].sort((a, b) => a - b), [3, 5, 7, 9]);
  });

  it("does not flag a lone ======= line, such as a markdown setext underline", () => {
    assert.deepEqual([...conflictMarkerLineNumbers("Heading\n=======\n\ntext\n=======\n")], []);
  });

  it("flags an opener or a closer on its own, but a separator only between the two", () => {
    assert.deepEqual([...conflictMarkerLineNumbers("<<<<<<< HEAD\nx\n=======\ny\n")], [1]);
    assert.deepEqual([...conflictMarkerLineNumbers("=======\n>>>>>>> theirs\n")], [2]);
  });

  it("ignores lookalikes that are not markers", () => {
    assert.deepEqual([...conflictMarkerLineNumbers("<<<<<<<\n<<<<<<<<\na <<<<<<< b\n  <<<<<<< HEAD\n========\n==== x\n> quote\n")], []);
  });

  it("reads CRLF files like LF files", () => {
    assert.deepEqual([...conflictMarkerLineNumbers("<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n")].sort((a, b) => a - b), [1, 3, 5]);
  });

  it("conflictMarkerLines reports only markers among the added lines", () => {
    const text = "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n";
    assert.deepEqual(conflictMarkerLines([{ line: 3, text: "=======" }, { line: 4, text: "y" }], text), [3]);
  });
});

describe("addedLines", () => {
  it("reports added lines with their new line numbers, committed and uncommitted alike", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] committed row\n");
      commitAll(root);
      write("reports/backlog.md", "# Backlog\n\nintro\n- [ ] first row\n- [ ] committed row\n- [ ] local row\n");
      const tree = resolveBaseTree(root, base);
      assert.deepEqual(addedLines(root, tree, "reports/backlog.md"), [
        { line: 3, text: "intro" },
        { line: 5, text: "- [ ] committed row" },
        { line: 6, text: "- [ ] local row" },
      ]);
    });
  });

  it("returns nothing for an unchanged file", () => {
    withRepo(({ root, base }) => assert.deepEqual(addedLines(root, resolveBaseTree(root, base), "reports/backlog.md"), []));
  });

  it("keeps an added line that starts with ++, and strips a CRLF ending", () => {
    withRepo(({ root, base, write }) => {
      const text = `# Backlog\n\n- [ ] first row\n++ ${shape("supabase-access-token")}\n<<<<<<< HEAD\r\n`;
      write("reports/backlog.md", text);
      const added = addedLines(root, resolveBaseTree(root, base), "reports/backlog.md");
      assert.deepEqual(added.map(entry => entry.line), [4, 5]);
      assert.deepEqual(secretFindings(added), [{ line: 4, type: "supabase-access-token" }]);
      assert.deepEqual(conflictMarkerLines(added, text), [5]);
    });
  });

  it("numbers lines exactly even when the user merges nearby hunks", () => {
    withRepo(({ root, write }) => {
      write("reports/backlog.md", "a\nb\nc\nd\ne\n");
      const base = commitAll(root);
      git(root, "config", "diff.interHunkContext", "10");
      write("reports/backlog.md", "a\nNEW1\nb\nc\nd\nNEW2\ne\n");
      assert.deepEqual(addedLines(root, resolveBaseTree(root, base), "reports/backlog.md"), [{ line: 2, text: "NEW1" }, { line: 6, text: "NEW2" }]);
    });
  });
});

describe("committedAdditions", () => {
  it("lists what each commit in the range added, even lines a later commit removed", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] second\n");
      const first = commitAll(root);
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n");
      commitAll(root);
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] third\n");
      const third = commitAll(root);
      assert.deepEqual(committedAdditions(root, base, "HEAD", "reports/backlog.md"), [
        { commit: third, line: 4, text: "- [ ] third" },
        { commit: first, line: 4, text: "- [ ] second" },
      ]);
    });
  });

  it("includes a line that only a merge commit introduced (first-parent diff)", () => {
    withRepo(({ root, base, write }) => {
      git(root, "checkout", "-q", "-b", "side");
      write("README.md", "# Fixture\nside\n");
      commitAll(root);
      git(root, "checkout", "-q", "-");
      git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "--no-commit", "-q", "side");
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] added in the merge\n");
      const merge = commitAll(root, "merge side");
      assert.deepEqual(committedAdditions(root, base, "HEAD", "reports/backlog.md"), [{ commit: merge, line: 4, text: "- [ ] added in the merge" }]);
    });
  });

  it("walks a merged side branch even when the merge is TREESAME to its first parent (review R2-2)", () => {
    withRepo(({ root, base, write }) => {
      git(root, "checkout", "-q", "-b", "side");
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("serai-token")}\n`);
      const leaked = commitAll(root, "side adds");
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n");
      commitAll(root, "side removes");
      git(root, "checkout", "-q", "-");
      git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "-q", "-m", "merge side", "side");
      assert.deepEqual(committedAdditions(root, base, "HEAD", "reports/backlog.md").map(entry => entry.commit), [leaked]);
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [secretProblem(`reports/backlog.md@${short(leaked)}`, 4, "serai-token")]);
    });
  });

  it("treats a tree-only base (Git's empty tree) as the whole reachable history", () => {
    withRepo(({ root }) => {
      const all = committedAdditions(root, null, "HEAD", "reports/backlog.md");
      assert.deepEqual(all.map(entry => entry.text), ["# Backlog", "", "- [ ] first row"]);
    });
  });
});

describe("resolveBaseTree", () => {
  it("accepts a commit and git's empty tree, and refuses a missing or unknown base", () => {
    withRepo(({ root, base }) => {
      assert.equal(resolveBaseTree(root, base), git(root, "rev-parse", `${base}^{tree}`));
      const empty = git(root, "hash-object", "-t", "tree", "/dev/null");
      assert.equal(resolveBaseTree(root, empty), empty);
      for (const bad of [undefined, "", "  "]) assert.throws(() => resolveBaseTree(root, bad), /no comparison base/u);
      for (const bad of ["no-such-ref", "0".repeat(40), "--output=/tmp/x"]) assert.throws(() => resolveBaseTree(root, bad), /does not resolve to a tree/u);
    });
  });
});

describe("checkDataOnlyChange: reports/backlog.md", () => {
  it("passes an ordinary appended row and says how much it scanned", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] second row  \n");
      commitAll(root);
      const outcome = check(root, base, "reports/backlog.md");
      assert.equal(outcome.ok, true, outcome.problems.join("\n"));
      assert.deepEqual(outcome.results.map(result => result.summary), ["1 added line(s) scanned"]);
    });
  });

  it("passes closing a row that quotes the CLAUDE.md fake fixture (review F1)", () => {
    withRepo(({ root, write }) => {
      write("reports/backlog.md", `# Backlog\n\n- [ ] tests use \`${QUOTED_FIXTURE}\` as the fake fixture\n`);
      const base = commitAll(root);
      write("reports/backlog.md", `# Backlog\n\n- [x] tests use \`${QUOTED_FIXTURE}\` as the fake fixture\n`);
      commitAll(root);
      const outcome = check(root, base, "reports/backlog.md");
      assert.equal(outcome.ok, true, outcome.problems.join("\n"));
    });
  });

  it("fails an added credential with the commit, line and class, never the text", () => {
    withRepo(({ root, base, write }) => {
      const token = shape("supabase-access-token");
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n- [ ] rotate ${token} now\n`);
      const commit = commitAll(root);
      const outcome = check(root, base, "reports/backlog.md");
      assert.equal(outcome.ok, false);
      assert.deepEqual(outcome.problems, [secretProblem(`reports/backlog.md@${short(commit)}`, 4, "supabase-access-token")]);
      assert.ok(!JSON.stringify(outcome).includes(token));
    });
  });

  it("fails a credential that one commit added and a later commit removed (review F3)", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("serai-token")}\n`);
      const leaked = commitAll(root);
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] cleaned up\n");
      commitAll(root);
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [secretProblem(`reports/backlog.md@${short(leaked)}`, 4, "serai-token")]);
    });
  });

  it("does not re-flag a credential-shaped line that the base already had", () => {
    withRepo(({ root, write }) => {
      write("reports/backlog.md", `# Backlog\n\nold ${shape("provider-token")}\n`);
      const base = commitAll(root);
      write("reports/backlog.md", `# Backlog\n\nold ${shape("provider-token")}\n- [ ] new row\n`);
      commitAll(root);
      assert.equal(check(root, base, "reports/backlog.md").ok, true);
    });
  });

  it("catches an uncommitted edit, since the suites would see the working tree", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("aws-access-key")}\n`);
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [secretProblem("reports/backlog.md", 4, "aws-access-key")]);
    });
  });

  it("a local clean filter cannot hide a committed credential (review F5)", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("supabase-access-token")}\n`);
      const commit = commitAll(root);
      writeFileSync(join(root, ".git/info/attributes"), "reports/backlog.md filter=scrub\n");
      git(root, "config", "filter.scrub.clean", "sed s/sbp_/xxxx_/");
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [secretProblem(`reports/backlog.md@${short(commit)}`, 4, "supabase-access-token")]);
    });
  });

  it("fails a leftover conflict block in the final content", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n<<<<<<< HEAD\n- [ ] first row\n=======\n- [ ] other row\n>>>>>>> origin/main\n");
      commitAll(root);
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [3, 5, 7].map(line => markerProblem("reports/backlog.md", line)));
    });
  });

  it("passes a markdown setext underline, and a conflict that a later commit in the range resolved (review F7)", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n<<<<<<< HEAD\n- [ ] a\n=======\n- [ ] b\n>>>>>>> side\n");
      commitAll(root);
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] a\n- [ ] b\n\nNew section\n=======\n");
      commitAll(root);
      const outcome = check(root, base, "reports/backlog.md");
      assert.equal(outcome.ok, true, outcome.problems.join("\n"));
    });
  });

  it("every line of this checkout's tracked backlog survives being rewritten (closing any row)", () => {
    const tracked = spawnSync("git", ["show", "HEAD:reports/backlog.md"], { cwd: CHECKOUT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: checkerGitEnv(process.env) });
    if (tracked.status !== 0) return;
    const lines = tracked.stdout.split("\n").map((text, index) => ({ line: index + 1, text: text.replace(/\r$/u, "") }));
    assert.deepEqual(secretFindings(lines), [], "a closeout that rewrites these lines would fail the data lane");
    assert.deepEqual(conflictMarkerLines(lines, tracked.stdout), []);
  });

  for (const [label, prepare, expected] of [
    ["invalid UTF-8", ({ root }) => writeFileSync(join(root, "reports/backlog.md"), Buffer.from([0x23, 0x20, 0xc3, 0x28, 0x0a])), "reports/backlog.md: not valid UTF-8"],
    ["a NUL byte", ({ root }) => writeFileSync(join(root, "reports/backlog.md"), Buffer.from("# a\0b\n")), "reports/backlog.md: contains a NUL byte"],
    ["a deleted file", ({ root }) => rmSync(join(root, "reports/backlog.md")), "reports/backlog.md: missing from the working tree"],
    ["a symlink", ({ root }) => { rmSync(join(root, "reports/backlog.md")); symlinkSync(join(root, "README.md"), join(root, "reports/backlog.md")); }, "reports/backlog.md: not a regular file"],
  ]) {
    it(`fails ${label}`, { skip: label === "a symlink" ? SYMLINK_SKIP : false }, () => {
      withRepo(context => {
        prepare(context);
        const outcome = check(context.root, context.base, "reports/backlog.md");
        assert.equal(outcome.ok, false);
        assert.deepEqual(outcome.problems, [expected]);
      });
    });
  }
});

describe("checkDataOnlyChange: the committed file a push ships is judged too", () => {
  it("flags a committed credential even after the working tree dropped it", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("supabase-access-token")}\n`);
      const commit = commitAll(root);
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n");
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, [secretProblem(`reports/backlog.md@${short(commit)}`, 4, "supabase-access-token")]);
    });
  });

  it("flags a committed .gitignore that stopped ignoring .env even when the working tree restored it", () => {
    withRepo(({ root, base, write }) => {
      write(".gitignore", replaceLine(REAL_GITIGNORE, ".env", null));
      commitAll(root);
      write(".gitignore", REAL_GITIGNORE);
      assert.deepEqual(check(root, base, ".gitignore").problems, [
        notAdditive(`removes or edits the rule on base line ${lineOf(".env")}`),
        ...[".env", "apps/web/.env", "supabase/.env"].map(path => `.gitignore@HEAD: ${path} is no longer ignored`),
      ]);
    });
  });

  it("refuses a data file committed as a symlink or deleted at HEAD, whatever is on disk", { skip: SYMLINK_SKIP }, () => {
    withRepo(({ root, base }) => {
      rmSync(join(root, ".gitignore"));
      symlinkSync("README.md", join(root, ".gitignore"));
      commitAll(root);
      rmSync(join(root, ".gitignore"));
      writeFileSync(join(root, ".gitignore"), REAL_GITIGNORE);
      assert.deepEqual(check(root, base, ".gitignore").problems, [".gitignore@HEAD: not a regular file (mode 120000)"]);
    });
    withRepo(({ root, base }) => {
      git(root, "rm", "-q", "reports/backlog.md");
      commitAll(root);
      mkdirSync(join(root, "reports"), { recursive: true });
      writeFileSync(join(root, "reports/backlog.md"), "# Backlog\n\n- [ ] untracked copy\n");
      assert.deepEqual(check(root, base, "reports/backlog.md").problems, ["reports/backlog.md@HEAD: missing from the commit"]);
    });
  });

  it("judges the range up to an explicit --head", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] clean\n");
      const clean = commitAll(root);
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n- [ ] clean\n${shape("aws-access-key")}\n`);
      const risky = commitAll(root);
      git(root, "checkout", "-q", "--detach", clean);
      assert.equal(checkDataOnlyChange({ root, base, head: clean, paths: ["reports/backlog.md"] }).ok, true);
      assert.deepEqual(checkDataOnlyChange({ root, base, head: risky, paths: ["reports/backlog.md"] }).problems.filter(problem => problem.includes("credential")), [secretProblem(`reports/backlog.md@${short(risky)}`, 5, "aws-access-key")]);
      assert.deepEqual(checkDataOnlyChange({ root, base, head: "no-such-ref", paths: ["reports/backlog.md"] }).problems, ["head no-such-ref does not resolve to a commit"]);
    });
  });
});

describe("gitignoreEditViolations", () => {
  const diff = body => `diff --git a/.gitignore b/.gitignore\nindex 1111111..2222222 100644\n--- a/.gitignore\n+++ b/.gitignore\n${body}`;

  it("accepts added rules, comments and blank lines, and removed comments and blank lines", () => {
    assert.deepEqual(gitignoreEditViolations(diff("@@ -3,0 +4,3 @@\n+scratch/\n+# why\n+\n@@ -9,2 +12,0 @@\n-# old comment\n-\n")), []);
    assert.deepEqual(gitignoreEditViolations(diff("@@ -2,0 +3 @@\n+\\!literal-bang\n")), [], "an escaped \\! is a literal rule, not a negation");
    assert.deepEqual(gitignoreEditViolations(""), []);
  });

  it("flags a removed rule, an edited rule and an added negation, by line only", () => {
    assert.deepEqual(gitignoreEditViolations(diff("@@ -5 +4,0 @@\n-.env\n")), ["removes or edits the rule on base line 5"]);
    assert.deepEqual(gitignoreEditViolations(diff("@@ -7 +7 @@\n-.env.*\n+.env.local\n")), ["removes or edits the rule on base line 7"]);
    assert.deepEqual(gitignoreEditViolations(diff("@@ -10,0 +11,2 @@\n+ok/\n+!.env.staging\n")), ["adds a ! negation on line 12"]);
    assert.deepEqual(gitignoreEditViolations(diff("@@ -4 +4 @@\n-dist/\r\n+build/\r\n\\ No newline at end of file\n")), ["removes or edits the rule on base line 4"]);
  });

  it("reads a negation behind a UTF-8 byte-order mark the way git does", () => {
    assert.deepEqual(gitignoreEditViolations(diff("@@ -0,0 +1 @@\n+\uFEFF!*.pem\n")), ["adds a ! negation on line 1"]);
    assert.deepEqual(gitignoreEditViolations(diff("@@ -0,0 +1 @@\n+\uFEFF# a comment\n")), [], "a comment behind a byte-order mark is still a comment");
  });
});

describe("checkDataOnlyChange: .gitignore", () => {
  const withGitignore = (content, fn) => withRepo(context => {
    context.write(".gitignore", content);
    const commit = commitAll(context.root);
    return fn({ ...context, commit, outcome: check(context.root, context.base, ".gitignore") });
  });
  const lostPaths = outcome => outcome.problems.filter(problem => problem.endsWith(" is no longer ignored"))
    .map(problem => problem.replace(/^\.gitignore: /u, "").replace(/ is no longer ignored$/u, "")).sort();

  it("passes purely additive edits: new rules, and a comment-only change", () => {
    withGitignore(`${REAL_GITIGNORE}# local scratch\nscratch/\n`, ({ outcome }) => assert.equal(outcome.ok, true, outcome.problems.join("\n")));
    const comment = REAL_GITIGNORE.split("\n").find(line => line.startsWith("#"));
    withGitignore(replaceLine(REAL_GITIGNORE, comment, "# reworded comment"), ({ outcome }) => assert.equal(outcome.ok, true, outcome.problems.join("\n")));
  });

  it("passes a rule that only ignores untracked paths, with no note", () => {
    withGitignore(`${REAL_GITIGNORE}*.bak\nscratch/\n`, ({ outcome }) => {
      assert.equal(outcome.ok, true, outcome.problems.join("\n"));
      assert.deepEqual(outcome.notes, []);
      assert.match(outcome.results[0].summary, /2 added line\(s\) scanned; 7 tracked path\(s\) re-evaluated/u);
    });
  });

  it("notes, without failing, a tracked file that newly matches a rule; nested re-includes are honoured", () => {
    withGitignore(`${REAL_GITIGNORE}logo.webp\n*.sql\n`, ({ outcome }) => {
      assert.equal(outcome.ok, true, outcome.problems.join("\n"));
      assert.equal(outcome.notes.length, 1);
      assert.match(outcome.notes[0], /2 tracked file\(s\) now match an ignore rule/u);
      assert.match(outcome.notes[0], /apps\/web\/public\/icons\/logo\.webp/u);
      assert.match(outcome.notes[0], /top\.sql/u);
      assert.doesNotMatch(outcome.notes[0], /supabase\/migrations/u, "supabase/.gitignore re-includes *.sql below it");
    });
  });

  // Each row edits ONE rule of the real .gitignore and names every sentinel that edit un-ignores.
  const envAll = [".env", ".env.local", ".env.production", ".env.production.local", ".env.staging", "apps/web/.env", "apps/web/.env.local", "apps/web/.env.production.local", "supabase/.env"];
  for (const [label, edit, lost] of [
    ["dropping .env", content => replaceLine(content, ".env", null), [".env", "apps/web/.env", "supabase/.env"]],
    ["re-including .env.staging", content => `${content}!.env.staging\n`, [".env.staging"]],
    ["re-including reports/*.csv", content => `${content}!reports/*.csv\n`, ["reports/x.csv"]],
    ["dropping a fleet campaign re-exclusion", content => replaceLine(content, "/fleets/e2e-0805/*", null), ["fleets/e2e-0805/transcript.jsonl"]],
    ["dropping the nested CLAUDE.md rule", content => replaceLine(content, "CLAUDE.md", null), ["apps/cli/CLAUDE.md"]],
    ["anchoring .env to the root", content => replaceLine(content, ".env", "/.env"), ["apps/web/.env", "supabase/.env"]],
    ["dropping .env.*", content => replaceLine(content, ".env.*", null), [".env.local", ".env.production", ".env.production.local", ".env.staging", "apps/web/.env.local", "apps/web/.env.production.local"]],
    ["narrowing .env.* to .env.local", content => replaceLine(content, ".env.*", ".env.local"), [".env.production", ".env.production.local", ".env.staging", "apps/web/.env.production.local"]],
    ["upper-casing the env rules", content => replaceLine(replaceLine(content, ".env", ".ENV"), ".env.*", ".ENV.*"), envAll],
    ["re-including .env.production", content => `${content}!.env.production\n`, [".env.production"]],
    ["re-including a nested .env.production.local", content => `${content}!apps/web/.env.production.local\n`, ["apps/web/.env.production.local"]],
    ["re-including reports/*.json", content => `${content}!reports/*.json\n`, ["reports/x.json"]],
    ["dropping reports/*", content => replaceLine(content, "reports/*", null), ["reports/sub/x.md", "reports/x.csv", "reports/x.json", "reports/x.md", "reports/x.xlsx"]],
    ["dropping node_modules/", content => replaceLine(content, "node_modules/", null), ["apps/web/node_modules/x", "node_modules/x"]],
    ["dropping dist/", content => replaceLine(content, "dist/", null), ["dist/x", "packages/core/dist/x.js"]],
    ["dropping .next/", content => replaceLine(content, ".next/", null), ["apps/web/.next/x"]],
    ["dropping .serai/cache/", content => replaceLine(content, ".serai/cache/", null), [".serai/cache/x"]],
    ["dropping scrub-replacements.txt", content => replaceLine(content, "scrub-replacements.txt", null), ["scrub-replacements.txt"]],
    ["dropping docs/PRE-PUBLIC-SCRUB.md", content => replaceLine(content, "docs/PRE-PUBLIC-SCRUB.md", null), ["docs/PRE-PUBLIC-SCRUB.md"]],
  ]) {
    it(`fails ${label}: not additive, and the second layer names exactly the sentinels it un-ignores`, () => {
      withGitignore(edit(REAL_GITIGNORE), ({ outcome }) => {
        assert.equal(outcome.ok, false);
        assert.ok(outcome.problems.some(problem => problem.startsWith(notAdditive(""))), outcome.problems.join("\n"));
        assert.deepEqual(lostPaths(outcome), [...lost].sort());
      });
    });
  }

  it("catches a !.ENV negation that only a case-insensitive filesystem honours (review F4)", () => {
    withGitignore(`${REAL_GITIGNORE}!.ENV\n`, ({ outcome }) => {
      assert.deepEqual(outcome.problems, [
        notAdditive(`adds a ! negation on line ${LINES_IN_GITIGNORE + 1}`),
        ...[".env", "apps/web/.env", "supabase/.env"].map(path => `.gitignore: ${path} is no longer ignored (with core.ignoreCase=true)`),
      ]);
    });
  });

  it("fails when the tracked backlog or a re-included path becomes ignored", () => {
    withGitignore(`${REAL_GITIGNORE}reports/backlog.md\n`, ({ outcome }) => {
      assert.deepEqual(outcome.problems, [".gitignore: reports/backlog.md is now ignored"]);
    });
    // Without the icons re-include, `Icon?` swallows every icons/ directory, but only where
    // core.ignoreCase is on (macOS): the historical incident this list exists for.
    withGitignore(replaceLine(replaceLine(REAL_GITIGNORE, "!**/icons/", null), "!**/icons/**", null), ({ outcome }) => {
      assert.deepEqual(outcome.problems, [
        notAdditive(`removes or edits the rule on base line ${lineOf("!**/icons/")}`),
        notAdditive(`removes or edits the rule on base line ${lineOf("!**/icons/**")}`),
        ".gitignore: apps/web/public/agent-logos/small/icons/x.webp is now ignored (with core.ignoreCase=true)",
      ]);
    });
  });

  it("cannot be masked by .git/info/exclude or the repository's core.excludesFile", () => {
    withRepo(({ root, base, write }) => {
      mkdirSync(join(root, ".git/info"), { recursive: true });
      writeFileSync(join(root, ".git/info/exclude"), ".env\n");
      writeFileSync(join(root, "local-excludes"), ".env\n");
      git(root, "config", "core.excludesFile", join(root, "local-excludes"));
      write(".gitignore", replaceLine(REAL_GITIGNORE, ".env", null));
      commitAll(root);
      assert.deepEqual(check(root, base, ".gitignore").problems, [
        notAdditive(`removes or edits the rule on base line ${lineOf(".env")}`),
        ...[".env", "apps/web/.env", "supabase/.env"].map(path => `.gitignore: ${path} is no longer ignored`),
      ]);
    });
  });

  it("keeps the conflict-marker and credential checks too", () => {
    withGitignore(`${REAL_GITIGNORE}<<<<<<< HEAD\n# ${shape("provider-token")}\n`, ({ outcome, commit }) => {
      assert.deepEqual(outcome.problems, [
        secretProblem(`.gitignore@${short(commit)}`, LINES_IN_GITIGNORE + 2, "provider-token"),
        markerProblem(".gitignore", LINES_IN_GITIGNORE + 1),
      ]);
    });
  });

  it("this repository's own committed .gitignore satisfies both sentinel lists", () => {
    const outcome = checkDataOnlyChange({ root: CHECKOUT, base: "HEAD", paths: [".gitignore"] });
    assert.deepEqual(outcome.problems, [], `the live .gitignore broke a sentinel; lists: ${[...MUST_STAY_IGNORED, ...MUST_NOT_BE_IGNORED].length} paths`);
  });
});

describe("checkDataOnlyChange: refusals fail closed", () => {
  it("refuses an unknown path, a case variant, an empty list and an unresolvable base", () => {
    withRepo(({ root, base }) => {
      assert.deepEqual(check(root, base, "reports/other.md").problems, ["reports/other.md: no data-only check is defined for this path"]);
      assert.deepEqual(check(root, base, "Reports/backlog.md").problems, ["Reports/backlog.md: no data-only check is defined for this path"]);
      assert.deepEqual(check(root, base, "reports/backlog.md", "package.json").problems, ["package.json: no data-only check is defined for this path"]);
      assert.deepEqual(checkDataOnlyChange({ root, base, paths: [] }).problems, ["no data files named"]);
      assert.deepEqual(check(root, "no-such-ref", "reports/backlog.md").problems, ["comparison base no-such-ref does not resolve to a tree"]);
      for (const outcome of [check(root, base, "reports/other.md"), check(root, undefined, ".gitignore")]) assert.equal(outcome.ok, false);
    });
  });
});

describe("parseArguments", () => {
  it("reads --base, --head and the paths after --", () => {
    assert.deepEqual(parseArguments(["--base", "abc", "--", "reports/backlog.md", ".gitignore"]), { base: "abc", head: "HEAD", paths: ["reports/backlog.md", ".gitignore"] });
    assert.deepEqual(parseArguments(["--base", "abc", "--head", "def"]), { base: "abc", head: "def", paths: [] });
  });

  it("throws on an unknown flag or a dangling --base / --head", () => {
    assert.throws(() => parseArguments(["--fix", "--", "x"]), /unknown argument: --fix/u);
    assert.throws(() => parseArguments(["--base"]), /unknown argument: --base/u);
    assert.throws(() => parseArguments(["--base", "abc", "--head"]), /unknown argument: --head/u);
  });
});

describe("command line", () => {
  const run = (cwd, args, env = process.env, script = SCRIPT) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env });

  it("exits 0 on a clean change and 1 on a finding, from any subdirectory, without printing the token", () => {
    withRepo(({ root, base, write }) => {
      write("reports/backlog.md", "# Backlog\n\n- [ ] first row\n- [ ] new row\n");
      commitAll(root);
      const clean = run(join(root, "apps/web"), ["--base", base, "--", "reports/backlog.md"]);
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, /check-data-only-change: reports\/backlog\.md: ok \(1 added line\(s\) scanned\)/u);

      const token = shape("serai-token");
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n- [ ] new row\n${token}\n`);
      const dirty = run(root, ["--base", base, "--", "reports/backlog.md"]);
      assert.equal(dirty.status, 1);
      assert.match(dirty.stderr, /reports\/backlog\.md:5: added line matches the serai-token credential shape \(text withheld\)/u);
      assert.ok(!`${dirty.stdout}${dirty.stderr}`.includes(token));
    });
  });

  it("runs its checks when invoked through a symlinked path instead of silently exiting 0", { skip: SYMLINK_SKIP }, () => {
    withRepo(({ root, base, write }) => {
      const link = join(realpathSync(root), "linked-scripts");
      symlinkSync(join(CHECKOUT, "scripts"), link);
      write("reports/backlog.md", `# Backlog\n\n- [ ] first row\n${shape("aws-access-key")}\n`);
      const result = run(root, ["--base", base, "--", "reports/backlog.md"], process.env, join(link, "check-data-only-change.mjs"));
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /aws-access-key credential shape/u);
    });
  });

  it("exits 1 on bad arguments", () => {
    withRepo(({ root, base }) => {
      assert.equal(run(root, ["--base", base, "--", "reports/other.md"]).status, 1);
      assert.equal(run(root, ["--", "reports/backlog.md"]).status, 1);
      assert.equal(run(root, ["--wat"]).status, 1);
    });
  });

  it("an inherited GIT_DIR can neither redirect the checks nor re-initialise another repository", () => {
    withRepo(({ root, base, write }) => {
      const other = mkdtempSync(join(tmpdir(), "serai-data-check-other-"));
      try {
        git(other, "init", "-q");
        const before = git(other, "config", "--get", "core.bare");
        write(".gitignore", replaceLine(REAL_GITIGNORE, ".env", null));
        commitAll(root);
        const result = run(root, ["--base", base, "--", ".gitignore"], { ...process.env, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /\.gitignore: \.env is no longer ignored/u);
        assert.equal(git(other, "config", "--get", "core.bare"), before);
      } finally { rmSync(other, { recursive: true, force: true }); }
    });
  });
});

describe("symlink capability skip", () => {
  const brokenProbe = () => false;
  const workingProbe = () => true;

  for (const platform of ["linux", "darwin", "freebsd"]) {
    it(`never skips on ${platform}, even when the probe reports no symlink support`, () => {
      assert.equal(symlinkSkipReason(platform, brokenProbe), false);
      assert.equal(symlinkSkipReason(platform, workingProbe), false);
    });
  }

  it("does not consult the probe off win32", () => {
    let calls = 0;
    symlinkSkipReason("linux", () => { calls += 1; return false; });
    assert.equal(calls, 0);
  });

  it("skips with a stated reason on win32 only when the probe fails", () => {
    assert.match(symlinkSkipReason("win32", brokenProbe), /not permitted on this Windows host/);
    assert.equal(symlinkSkipReason("win32", workingProbe), false);
  });

  it("is not skipping on this host unless it is unprivileged Windows", () => {
    if (process.platform !== "win32") assert.equal(SYMLINK_SKIP, false);
  });
});
