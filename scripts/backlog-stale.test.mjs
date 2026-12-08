import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";

import { findBacklogStaleCandidates, runBacklogStaleCli } from "./backlog-stale.mjs";

const scriptPath = fileURLToPath(new URL("./backlog-stale.mjs", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

let root;
let backlogPath;
let env;

test("documents the read-only backlog stale check for maintainers and agents", () => {
  for (const file of ["README.md", "AGENTS.md"]) {
    const content = readFileSync(join(repositoryRoot, file), "utf8");
    assert.match(content, /`pnpm backlog:stale`/);
    assert.match(content, /read-only/i);
  }
});

/**
 * No inherited GIT_* reaches a fixture command or the script under test: a hook exports GIT_DIR and
 * GIT_INDEX_FILE, and with those a fixture `git init` / `git add` / `git commit` lands in the
 * developer's repository. The ceiling keeps discovery inside the fixture when TMPDIR itself sits
 * in a checkout.
 */
function isolatedGitEnv(ceiling) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...clean, GIT_CEILING_DIRECTORIES: ceiling };
}

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=backlog-stale-test", "-c", "user.email=backlog-stale@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
  );
}

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "serai-backlog-stale-")));
  env = isolatedGitEnv(base);
  root = join(base, "checkout");
  mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "core", "src", "present.ts"), "one\ntwo\n", "utf8");
  backlogPath = join(root, "backlog.md");
});

afterEach(() => rmSync(join(root, ".."), { recursive: true, force: true }));

test("reports only missing files and out-of-range lines from open backlog items", () => {
  writeFileSync(backlogPath, [
    "- [ ] **OK** inspect `packages/core/src/present.ts:2`",
    "- [ ] **MISSING** inspect `packages/core/src/gone.ts`",
    "- [ ] **RANGE** inspect `packages/core/src/present.ts:99-101`",
    "- [x] **CLOSED** inspect `packages/core/src/closed-gone.ts`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "MISSING", type: "missing-file", evidence: "packages/core/src/gone.ts" },
    {
      id: "RANGE",
      type: "line-out-of-range",
      evidence: "packages/core/src/present.ts:99-101 (file has 2 lines)"
    }
  ]);
});

test("--json emits a machine-readable candidate array", () => {
  writeFileSync(backlogPath, "- [ ] **JSON-1** inspect `packages/core/src/nope.ts`\n", "utf8");
  const result = runBacklogStaleCli(["--backlog", backlogPath, "--json"], root, env);

  assert.deepEqual(JSON.parse(result.output), result.candidates);
  assert.deepEqual(result.candidates, [
    { id: "JSON-1", type: "missing-file", evidence: "packages/core/src/nope.ts" }
  ]);
});

test("reports an explicitly landed commit only when it is an ancestor of the checked-out HEAD", () => {
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  const hash = git(root, "rev-parse", "--short", "HEAD").trim();
  writeFileSync(backlogPath, `- [ ] **LANDED-1** DONE (\`${hash}\`)\n`, "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "LANDED-1", type: "self-reported-landed", evidence: hash }
  ]);
});

test("does not read 'not landed' as landed and checks every later commit token", () => {
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  const ancestor = git(root, "rev-parse", "--short", "HEAD").trim();
  const absent = "deadbee";
  writeFileSync(backlogPath, [
    `- [ ] **NEGATED** not landed \`${ancestor}\``,
    `- [ ] **NEGATED-YET** NOT yet landed \`${ancestor}\``,
    `- [ ] **NEGATED-NEVER** never landed (${ancestor})`,
    `- [ ] **NEGATED-STATUS** is not DONE, see ${ancestor}`,
    `- [ ] **SECOND** landed \`${absent}\`, then \`${ancestor}\``,
    `- [ ] **LATER-CLAIM** first half not landed; second half landed \`${ancestor}\``,
    `- [ ] **REPEATED** landed \`${ancestor}\` and again ${ancestor}`,
    `- [ ] **BEFORE-CLAIM** \`${ancestor}\` is the base; nothing landed`,
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "SECOND", type: "self-reported-landed", evidence: ancestor },
    { id: "LATER-CLAIM", type: "self-reported-landed", evidence: ancestor },
    { id: "REPEATED", type: "self-reported-landed", evidence: ancestor }
  ]);
});

test("ignores historical source citations outside the tracked roots and tag-like ids", () => {
  writeFileSync(backlogPath, [
    "- [ ] **SRC-1** Source: `reports/wave-0924/REVIEW.md`, briefs/L4-REDRIVE.md:12",
    "- [ ] **[MIGRATION** inspect `packages/core/src/gone.ts`",
    "- [ ] **CODE-1** inspect `scripts/gone.mjs`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "CODE-1", type: "missing-file", evidence: "scripts/gone.mjs" }
  ]);
});

// ------------------------------------------------------------------ read-only contract

function directoryState(directory) {
  return readdirSync(directory).sort().map((name) => {
    const stat = statSync(join(directory, name));
    return `${name}:${stat.isDirectory() ? "dir" : `${stat.size}:${stat.mtimeMs}`}`;
  });
}

test("leaves the backlog and its directory byte-for-byte untouched in every output mode", () => {
  const content = [
    "- [ ] **GONE-1** inspect `packages/core/src/gone.ts`",
    "- [ ] **RANGE-1** inspect `packages/core/src/present.ts:9`",
    ""
  ].join("\n");
  writeFileSync(backlogPath, content, "utf8");
  const before = directoryState(root);

  assert.equal(findBacklogStaleCandidates({ backlogPath, cwd: root, env }).length, 2);
  assert.match(runBacklogStaleCli(["--backlog", backlogPath], root, env).output, /^GONE-1\tmissing-file\t/);
  const spawned = spawnSync(process.execPath, [scriptPath, "--backlog", backlogPath, "--json"], { cwd: root, env, encoding: "utf8" });
  assert.equal(spawned.status, 0);
  assert.equal(JSON.parse(spawned.stdout).length, 2);

  assert.equal(readFileSync(backlogPath, "utf8"), content);
  assert.deepEqual(directoryState(root), before);
});

test("a missing backlog is an error and is never seeded, unlike the compare-and-set verbs", () => {
  const before = directoryState(root);

  assert.throws(() => findBacklogStaleCandidates({ backlogPath, cwd: root, env }), /ENOENT/);
  const spawned = spawnSync(process.execPath, [scriptPath, "--backlog", backlogPath], { cwd: root, env, encoding: "utf8" });

  assert.equal(spawned.status, 1);
  assert.equal(spawned.stdout, "");
  assert.match(spawned.stderr, /ENOENT/);
  assert.equal(existsSync(backlogPath), false);
  assert.deepEqual(directoryState(root), before);
});

test("the default path is the main checkout's live backlog, also from a linked worktree", () => {
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, "reports", "backlog.md"), "# Backlog\n", "utf8");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  const linked = join(root, "..", "linked");
  git(root, "worktree", "add", "-q", "-b", "lane", linked);
  // Uncommitted in the main checkout: the linked worktree's own copy still has no rows.
  writeFileSync(join(root, "reports", "backlog.md"), "# Backlog\n\n- [ ] **LIVE-1** inspect `scripts/gone.mjs`\n", "utf8");

  for (const cwd of [root, linked]) {
    assert.deepEqual(runBacklogStaleCli([], cwd, env).candidates, [
      { id: "LIVE-1", type: "missing-file", evidence: "scripts/gone.mjs" }
    ]);
  }
  assert.equal(readFileSync(join(linked, "reports", "backlog.md"), "utf8"), "# Backlog\n");
});

// ------------------------------------------------------------------ moved vs deleted

test("reports a file that was moved as moved-file with its new path, not as a deletion", () => {
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, "packages", "core", "src", "store"), { recursive: true });
  writeFileSync(join(root, "packages", "core", "src", "store", "sqlite-schema.ts"), "x\ny\n", "utf8");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  // The row still cites the pre-move path: the finding is live, only the citation is stale.
  writeFileSync(backlogPath, "- [ ] **MOVED-1** error text `packages/core/src/sqlite-schema.ts:2`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "MOVED-1", type: "moved-file", evidence: "packages/core/src/sqlite-schema.ts -> packages/core/src/store/sqlite-schema.ts" }
  ]);
});

test("reports a genuinely deleted file as missing-file", () => {
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  writeFileSync(backlogPath, "- [ ] **GONE-1** divergent literal `apps/web/lib/control-plane-data.ts:10`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "GONE-1", type: "missing-file", evidence: "apps/web/lib/control-plane-data.ts" }
  ]);
});

test("refuses to guess when the moved file's name is ambiguous, and names the candidates", () => {
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, "packages", "bench", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "core", "src", "tool-router"), { recursive: true });
  writeFileSync(join(root, "packages", "bench", "src", "orchestrator.ts"), "b\n", "utf8");
  writeFileSync(join(root, "packages", "core", "src", "tool-router", "orchestrator.ts"), "c\n", "utf8");
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  writeFileSync(backlogPath, "- [ ] **AMBIG-1** fence `packages/core/src/orchestrator.ts`\n", "utf8");

  const [candidate] = findBacklogStaleCandidates({ backlogPath, cwd: root, env });
  assert.equal(candidate.type, "ambiguous-file");
  assert.equal(candidate.id, "AMBIG-1");
  assert.match(candidate.evidence, /^packages\/core\/src\/orchestrator\.ts -> /u);
  assert.match(candidate.evidence, /packages\/bench\/src\/orchestrator\.ts/u);
  assert.match(candidate.evidence, /packages\/core\/src\/tool-router\/orchestrator\.ts/u);
});

test("a tracked file ending with the whole cited path outranks files that only share its name", () => {
  git(root, "init", "-q", "-b", "main");
  for (const dir of [["packages", "core", "src", "supabase"], ["apps", "mcp-server", "src"], ["apps", "cli", "src"]]) {
    mkdirSync(join(root, ...dir), { recursive: true });
    writeFileSync(join(root, ...dir, "refresh.ts"), "r\n", "utf8");
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  writeFileSync(backlogPath, "- [ ] **TAIL-1** stale read `supabase/refresh.ts:1`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "TAIL-1", type: "moved-file", evidence: "supabase/refresh.ts -> packages/core/src/supabase/refresh.ts" }
  ]);
});

test("two tracked files ending with the cited path stay ambiguous between just those two", () => {
  git(root, "init", "-q", "-b", "main");
  for (const dir of [["packages", "core", "src", "supabase"], ["apps", "web", "lib", "supabase"], ["apps", "cli", "src"]]) {
    mkdirSync(join(root, ...dir), { recursive: true });
    writeFileSync(join(root, ...dir, "refresh.ts"), "r\n", "utf8");
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  writeFileSync(backlogPath, "- [ ] **TAIL-2** stale read `supabase/refresh.ts`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    {
      id: "TAIL-2",
      type: "ambiguous-file",
      evidence: "supabase/refresh.ts -> apps/web/lib/supabase/refresh.ts, packages/core/src/supabase/refresh.ts"
    }
  ]);
});

test("a common file name lists five candidates and counts the rest", () => {
  git(root, "init", "-q", "-b", "main");
  for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
    mkdirSync(join(root, "apps", "web", "app", name), { recursive: true });
    writeFileSync(join(root, "apps", "web", "app", name, "route.ts"), "r\n", "utf8");
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "fixture");
  writeFileSync(backlogPath, "- [ ] **COMMON-1** handler `apps/web/app/gone/route.ts`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    {
      id: "COMMON-1",
      type: "ambiguous-file",
      evidence: "apps/web/app/gone/route.ts -> apps/web/app/a/route.ts, apps/web/app/b/route.ts, "
        + "apps/web/app/c/route.ts, apps/web/app/d/route.ts, apps/web/app/e/route.ts, +2 more"
    }
  ]);
});

test("outside a git checkout an unresolved citation stays missing-file", () => {
  // No `git init` here: repositoryRoot falls back to the backlog's directory and there is no
  // tracked index, so the moved-file lookup must decline rather than guess.
  writeFileSync(backlogPath, "- [ ] **NOGIT-1** inspect `scripts/gone.mjs`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "NOGIT-1", type: "missing-file", evidence: "scripts/gone.mjs" }
  ]);
});

// ------------------------------------------------------------------ hostile and odd rows

test("never looks at a file outside the checkout, whatever a row cites", () => {
  // One real file and no file, both one level above the checkout root.
  writeFileSync(join(root, "..", "outside.txt"), "one\n", "utf8");
  writeFileSync(backlogPath, [
    "- [ ] **ESCAPE-1** see packages/../../outside.txt:99",
    "- [ ] **ESCAPE-2** see packages/../../absent.txt:1",
    "- [ ] **ESCAPE-3** see `packages/../../outside.txt:99` and `packages/../../absent.txt`",
    "- [ ] **INSIDE-1** see packages/core/src/present.ts:99",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "INSIDE-1", type: "line-out-of-range", evidence: "packages/core/src/present.ts:99 (file has 2 lines)" }
  ]);
});

test("does not follow a tracked symlink outside the checkout", (t) => {
  writeFileSync(join(root, "..", "outside.ts"), "one\n", "utf8");
  const link = join(root, "packages", "core", "src", "linked.ts");
  try {
    symlinkSync(join(root, "..", "outside.ts"), link);
  } catch (error) {
    if (process.platform === "win32") return t.skip("symlinks require an optional Windows privilege");
    throw error;
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  writeFileSync(backlogPath, "- [ ] **LINK-1** see `packages/core/src/linked.ts:99`\n", "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "LINK-1", type: "outside-symlink", evidence: "packages/core/src/linked.ts" }
  ]);
});

test("does not follow a symlinked directory outside the checkout, and still reads one that stays inside", (t) => {
  mkdirSync(join(root, "..", "outside-dir"));
  writeFileSync(join(root, "..", "outside-dir", "file.ts"), "one\n", "utf8");
  try {
    symlinkSync(join(root, "..", "outside-dir"), join(root, "packages", "core", "away"));
    symlinkSync(join(root, "packages", "core", "src"), join(root, "packages", "core", "alias"));
  } catch (error) {
    if (process.platform === "win32") return t.skip("symlinks require an optional Windows privilege");
    throw error;
  }
  writeFileSync(backlogPath, [
    "- [ ] **DIR-OUT** see `packages/core/away/file.ts:99`",
    "- [ ] **DIR-IN** see `packages/core/alias/present.ts:2` and `packages/core/alias/present.ts:99`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "DIR-OUT", type: "outside-symlink", evidence: "packages/core/away/file.ts" },
    { id: "DIR-IN", type: "line-out-of-range", evidence: "packages/core/alias/present.ts:99 (file has 2 lines)" }
  ]);
});

test("outside a git checkout, a root reached through a symlink still has its citations read", (t) => {
  // No `git init`: the root falls back to the backlog's directory, here named through a symlink.
  const alias = join(root, "..", "alias");
  try {
    symlinkSync(root, alias);
  } catch (error) {
    if (process.platform === "win32") return t.skip("symlinks require an optional Windows privilege");
    throw error;
  }
  const aliasedBacklog = join(alias, "backlog.md");
  writeFileSync(aliasedBacklog, [
    "- [ ] **ALIAS-OK** see `packages/core/src/present.ts:2`",
    "- [ ] **ALIAS-RANGE** see `packages/core/src/present.ts:99`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath: aliasedBacklog, cwd: alias, env }), [
    { id: "ALIAS-RANGE", type: "line-out-of-range", evidence: "packages/core/src/present.ts:99 (file has 2 lines)" }
  ]);
});

test("checks an open row without any bold text and names it by its line", () => {
  writeFileSync(backlogPath, [
    "- [x] closed row citing `packages/core/src/gone.ts`",
    "- [ ] inspect `packages/core/src/gone.ts`",
    "  - [ ] nested: `packages/core/src/present.ts:99`",
    "- [ ] bold that is not an id: **note** `packages/core/src/gone.ts`",
    "- [ ] nothing stale here: `packages/core/src/present.ts:1`",
    "- a plain bullet citing `packages/core/src/gone.ts`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "line-2", type: "missing-file", evidence: "packages/core/src/gone.ts" },
    { id: "line-3", type: "line-out-of-range", evidence: "packages/core/src/present.ts:99 (file has 2 lines)" }
  ]);
});

test("a row that cites a directory with a line does not abort the report", () => {
  mkdirSync(join(root, "packages", "core", "src", "store.d"));
  writeFileSync(backlogPath, [
    "- [ ] **DIR-1** see packages/core/src/store.d:12",
    "- [ ] **AFTER-1** inspect `packages/core/src/gone.ts`",
    ""
  ].join("\n"), "utf8");

  assert.deepEqual(findBacklogStaleCandidates({ backlogPath, cwd: root, env }), [
    { id: "AFTER-1", type: "missing-file", evidence: "packages/core/src/gone.ts" }
  ]);
});

test("findings exit 0; a run that could not report exits 1 with the usage on stderr", () => {
  writeFileSync(backlogPath, "- [ ] **EXIT-1** inspect `packages/core/src/gone.ts`\n", "utf8");
  const run = (...args) => spawnSync(process.execPath, [scriptPath, ...args], { cwd: root, env, encoding: "utf8" });

  const found = run("--backlog", backlogPath);
  assert.equal(found.status, 0);
  assert.equal(found.stdout, "EXIT-1\tmissing-file\tpackages/core/src/gone.ts\n");

  for (const args of [["--jsn"], ["--backlog"], ["--backlog", "--json"]]) {
    const refused = run(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /^usage: backlog-stale\.mjs/);
  }
});
