import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { DB_PUSH_AUTH_ENV, DB_PUSH_PLAN_ENV, POSTFLIGHT_GUARDS } from "./db-push-guarded.mjs";
import { runExact } from "./db-push-exact.mjs";

const VERSION = "20260827000000";
const FILE = `${VERSION}_fixture.sql`;
const SQL = "select 1;\n";
const FAKE_SUPABASE = "fixture-supabase";
const FAKE_NODE = "fixture-node";

function mkdirPrivate(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function captureStream() {
  let output = "";
  return { stream: { write: (value) => (output += value) }, read: () => output };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "serai-db-push-exact-test-"));
  chmodSync(root, 0o700);
  const privateTmp = join(root, "tmp");
  const home = join(root, "home");
  const reports = join(root, "reports");
  const scripts = join(root, "scripts");
  const migrations = join(root, "supabase", "migrations");
  const schemas = join(root, "supabase", "schemas");
  const linked = join(root, "supabase", ".temp");
  for (const path of [privateTmp, home, reports, scripts, migrations, schemas, linked]) mkdirPrivate(path);

  const configPath = join(root, "supabase", "config.toml");
  const migrationPath = join(migrations, FILE);
  writeFileSync(
    configPath,
    `project_id = "fixture"
metadata = { owner = "fixture", harmless = true }

[db.migrations]
enabled = true
schema_paths = [
  "./schemas/*.sql",
]

[db.seed]
enabled = true
sql_paths = ["./seed.sql"]
`,
    "utf8"
  );
  writeFileSync(migrationPath, SQL, "utf8");
  writeFileSync(join(root, "supabase", "seed.sql"), "select 'seed';\n", "utf8");
  writeFileSync(join(schemas, "one.sql"), "select 'schema-one';\n", "utf8");
  writeFileSync(join(schemas, "two.sql"), "select 'schema-two';\n", "utf8");
  writeFileSync(join(linked, "project-ref"), "fixture-project\n", "utf8");
  writeFileSync(join(linked, "pooler-url"), "postgres://fixture.invalid/pooler\n", "utf8");
  writeFileSync(join(scripts, "db-push-exact.mjs"), "// exact fixture wrapper\n", "utf8");
  writeFileSync(join(scripts, "db-push-guarded.mjs"), "// guarded fixture wrapper\n", "utf8");

  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    privateTmp,
    configPath,
    migrationPath,
    env: {
      PATH: "/fixture/bin",
      HOME: home,
      USERPROFILE: home,
      TMPDIR: privateTmp,
      PWD: root,
      SERAI_DB_PUSH_RECEIPTS: join(reports, "receipts.jsonl")
    }
  };
}

function pendingResult() {
  return { status: 0, stdout: `Would push migration ${FILE}\n`, stderr: "" };
}

function isInspection(command, args) {
  return command === FAKE_SUPABASE && args[0] === "db" && args[1] === "push" && args[2] === "--dry-run";
}

function isPush(command, args) {
  return command === FAKE_SUPABASE && args[0] === "db" && args[1] === "push" && args[2] !== "--dry-run";
}

function assertPrivateFile(path) {
  const stat = lstatSync(path);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.mode & 0o777, 0o400);
}

test("apply uses one complete private root and exact bytes for both inspections and mutation", (t) => {
  const value = fixture(t);
  const stdout = captureStream();
  const stderr = captureStream();
  const calls = [];
  const inspectionRoots = [];
  let mutationRoot;

  const status = runExact({
    argv: [VERSION, "--apply", "--", "--include-seed"],
    env: value.env,
    cwd: value.root,
    stdout: stdout.stream,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    now: () => "2026-08-31T00:00:00.000Z",
    getGitHead: () => "f".repeat(40),
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      assert.equal(options.stdio[0], "ignore");
      assert.equal(DB_PUSH_AUTH_ENV in options.env, false);
      assert.equal(DB_PUSH_PLAN_ENV in options.env, false);
      if (isInspection(command, args)) {
        inspectionRoots.push(options.cwd);
        assert.ok(options.cwd.startsWith(`${value.privateTmp}${sep}`));
        assert.notEqual(options.cwd, value.root);
        assert.equal(readFileSync(join(options.cwd, "supabase", "migrations", FILE), "utf8"), SQL);
        assert.equal(readFileSync(join(options.cwd, "supabase", "seed.sql"), "utf8"), "select 'seed';\n");
        assert.equal(readFileSync(join(options.cwd, "supabase", "schemas", "one.sql"), "utf8"), "select 'schema-one';\n");
        assert.equal(readFileSync(join(options.cwd, "supabase", ".temp", "project-ref"), "utf8"), "fixture-project\n");
        assert.equal(readFileSync(join(options.cwd, "supabase", ".temp", "pooler-url"), "utf8"), "postgres://fixture.invalid/pooler\n");
        assert.equal(lstatSync(options.cwd).mode & 0o777, 0o700);
        for (const path of [
          join(options.cwd, "supabase", "migrations", FILE),
          join(options.cwd, "supabase", "seed.sql"),
          join(options.cwd, "supabase", "schemas", "one.sql"),
          join(options.cwd, "supabase", ".temp", "project-ref"),
          join(options.cwd, "supabase", ".temp", "pooler-url")
        ]) assertPrivateFile(path);
        return pendingResult();
      }
      if (isPush(command, args)) {
        mutationRoot = options.cwd;
        assert.deepEqual(args, ["db", "push", "--include-seed"]);
        assert.equal(readFileSync(join(options.cwd, "supabase", "migrations", FILE), "utf8"), SQL);
        return { status: 0 };
      }
      assert.equal(command, FAKE_NODE);
      assert.equal(options.cwd, value.root);
      assert.equal(existsSync(mutationRoot), false, "snapshot must be deleted before postflight");
      return { status: 0 };
    }
  });

  assert.equal(status, 0, stderr.read());
  assert.equal(inspectionRoots.length, 2);
  assert.equal(new Set([...inspectionRoots, mutationRoot]).size, 1);
  assert.deepEqual(
    calls.map(({ command, args }) => [command, args]),
    [
      [FAKE_SUPABASE, ["db", "push", "--dry-run", "--include-seed"]],
      [FAKE_SUPABASE, ["db", "push", "--dry-run", "--include-seed"]],
      [FAKE_SUPABASE, ["db", "push", "--include-seed"]],
      ...POSTFLIGHT_GUARDS.map((guard) => [FAKE_NODE, ["--env-file=.env", guard]])
    ]
  );
  assert.match(stdout.read(), /applied ✓/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("first inspection rejects a filename mismatch for the requested version", (t) => {
  const value = fixture(t);
  const stderr = captureStream();
  const calls = [];
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stdout: captureStream().stream,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls.push([command, args]);
      return { status: 0, stdout: `Would push migration ${VERSION}_renamed.sql\n`, stderr: "" };
    }
  });
  assert.equal(status, 1);
  assert.deepEqual(calls, [[FAKE_SUPABASE, ["db", "push", "--dry-run"]]]);
  assert.match(stderr.read(), /filename .* does not match the private snapshot/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("second inspection rejects a filename mismatch for the reviewed version", (t) => {
  const value = fixture(t);
  const stderr = captureStream();
  const calls = [];
  let inspections = 0;
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stdout: captureStream().stream,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls.push([command, args]);
      if (isInspection(command, args)) {
        inspections += 1;
        if (inspections === 1) return pendingResult();
        return { status: 0, stdout: `Would push migration ${VERSION}_renamed.sql\n`, stderr: "" };
      }
      assert.fail("mutation and postflight must not run after a second-inspection filename mismatch");
    }
  });
  assert.equal(status, 1);
  assert.equal(inspections, 2);
  assert.deepEqual(calls, [
    [FAKE_SUPABASE, ["db", "push", "--dry-run"]],
    [FAKE_SUPABASE, ["db", "push", "--dry-run"]]
  ]);
  assert.match(stderr.read(), /filename .* does not match the private snapshot/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("original replacement before inspection one is rejected before authorization or mutation", (t) => {
  const value = fixture(t);
  const stderr = captureStream();
  let calls = 0;
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stderr: stderr.stream,
    stdout: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls += 1;
      assert.equal(isInspection(command, args), true);
      renameSync(value.configPath, `${value.configPath}.reviewed`);
      writeFileSync(value.configPath, "project_id = \"replacement\"\n", "utf8");
      return pendingResult();
    }
  });
  assert.equal(status, 1);
  assert.equal(calls, 1);
  assert.match(stderr.read(), /supabase(?: directory|\/config\.toml) changed after the private snapshot was captured/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("original replacement after inspection one is rejected by the guard before mutation", (t) => {
  const value = fixture(t);
  const stderr = captureStream();
  let inspections = 0;
  let pushed = false;
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stderr: stderr.stream,
    stdout: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      if (isInspection(command, args)) {
        inspections += 1;
        if (inspections === 2) {
          renameSync(value.migrationPath, `${value.migrationPath}.reviewed`);
          writeFileSync(value.migrationPath, "select 999;\n", "utf8");
        }
        return pendingResult();
      }
      if (isPush(command, args)) pushed = true;
      return { status: 0 };
    }
  });
  assert.equal(status, 1);
  assert.equal(inspections, 2);
  assert.equal(pushed, false);
  assert.match(stderr.read(), /private snapshot failed final verification/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("the mutating child exit code propagates exactly and suppresses postflights", (t) => {
  const value = fixture(t);
  const calls = [];
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls.push([command, args]);
      if (isInspection(command, args)) return pendingResult();
      assert.equal(isPush(command, args), true);
      return { status: 37 };
    }
  });
  assert.equal(status, 37);
  assert.equal(calls.length, 3);
  assert.equal(calls.some(([command]) => command === FAKE_NODE), false);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("first-inspection cli-latest marker written by the CLI is frozen read-only before inspection two and mutation", (t) => {
  const value = fixture(t);
  let inspections = 0;
  let snapshotRoot;
  let pushed = false;
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    getGitHead: () => "f".repeat(40),
    spawn: (command, args, options) => {
      if (isInspection(command, args)) {
        inspections += 1;
        snapshotRoot = options.cwd;
        const marker = join(snapshotRoot, "supabase", ".temp", "cli-latest");
        if (inspections === 1) {
          assert.equal(existsSync(marker), false);
          writeFileSync(marker, "", { mode: 0o644 });
        } else {
          assertPrivateFile(marker);
          assert.equal(readFileSync(marker, "utf8"), "");
        }
        return pendingResult();
      }
      if (isPush(command, args)) {
        pushed = true;
        assert.equal(options.cwd, snapshotRoot);
        assertPrivateFile(join(snapshotRoot, "supabase", ".temp", "cli-latest"));
        return { status: 0 };
      }
      return { status: 0 };
    }
  });
  assert.equal(status, 0);
  assert.equal(inspections, 2);
  assert.equal(pushed, true);
  assert.equal(existsSync(join(value.root, "supabase", ".temp", "cli-latest")), false);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("an unnamed linked-state entry materialized by the first inspection still fails closed", (t) => {
  const value = fixture(t);
  const stderr = captureStream();
  let inspections = 0;
  let pushed = false;
  const status = runExact({
    argv: [VERSION, "--apply"],
    env: value.env,
    cwd: value.root,
    stdout: captureStream().stream,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    getGitHead: () => "f".repeat(40),
    spawn: (command, args, options) => {
      if (isInspection(command, args)) {
        inspections += 1;
        writeFileSync(join(options.cwd, "supabase", ".temp", "gotrue-version"), "v2.0.0\n", { mode: 0o644 });
        return pendingResult();
      }
      if (isPush(command, args)) pushed = true;
      return { status: 0 };
    }
  });
  assert.notEqual(status, 0);
  assert.equal(inspections, 1);
  assert.equal(pushed, false);
  assert.match(stderr.read(), /private snapshot supabase\/\.temp no longer matches its private manifest/);
  assert.deepEqual(readdirSync(value.privateTmp), []);
});

test("first-inspection generated or refreshed pooler-url is finalized before inspection two and mutation", async (t) => {
  for (const mode of ["generated", "refreshed"]) {
    await t.test(mode, (subtest) => {
      const value = fixture(subtest);
      const originalPooler = join(value.root, "supabase", ".temp", "pooler-url");
      if (mode === "generated") rmSync(originalPooler);
      const runtimePooler = `postgres://fixture.invalid/${mode}-runtime\n`;
      let inspections = 0;
      let snapshotRoot;
      let pushed = false;
      const status = runExact({
        argv: [VERSION, "--apply"],
        env: value.env,
        cwd: value.root,
        stdout: captureStream().stream,
        stderr: captureStream().stream,
        executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
        getGitHead: () => "f".repeat(40),
        spawn: (command, args, options) => {
          if (isInspection(command, args)) {
            inspections += 1;
            snapshotRoot = options.cwd;
            const snapshotPooler = join(snapshotRoot, "supabase", ".temp", "pooler-url");
            if (inspections === 1) {
              if (existsSync(snapshotPooler)) chmodSync(snapshotPooler, 0o600);
              writeFileSync(snapshotPooler, runtimePooler, { mode: 0o600 });
            } else {
              assert.equal(readFileSync(snapshotPooler, "utf8"), runtimePooler);
              assert.equal(lstatSync(snapshotPooler).mode & 0o777, 0o400);
            }
            return pendingResult();
          }
          if (isPush(command, args)) {
            pushed = true;
            assert.equal(options.cwd, snapshotRoot);
            assert.equal(readFileSync(join(snapshotRoot, "supabase", ".temp", "pooler-url"), "utf8"), runtimePooler);
            return { status: 0 };
          }
          return { status: 0 };
        }
      });
      assert.equal(status, 0);
      assert.equal(inspections, 2);
      assert.equal(pushed, true);
      assert.deepEqual(readdirSync(value.privateTmp), []);
      if (mode === "refreshed") {
        assert.equal(readFileSync(originalPooler, "utf8"), "postgres://fixture.invalid/pooler\n");
      } else {
        assert.equal(existsSync(originalPooler), false);
      }
    });
  }
});

test("redirecting and unsupported argv/env inputs fail before any executable runs", async (t) => {
  const cases = [
    ["db url", ["--db-url", "postgres://fixture.invalid/db"], {}],
    ["local target", ["--local"], {}],
    ["workdir", ["--workdir", "/fixture"], {}],
    ["config", ["--config-file=/fixture/config.toml"], {}],
    ["migration dir", ["--migrations-dir", "/fixture/migrations"], {}],
    ["arbitrary option", ["--debug"], {}],
    ["executable env", [], { SERAI_SUPABASE_CLI: "/fixture/fake" }],
    ["arbitrary Serai Supabase env", [], { SERAI_SUPABASE_WORKDIR: "/fixture" }],
    ["workdir env", [], { SUPABASE_WORKDIR: "/fixture" }],
    ["config env", [], { SUPABASE_CONFIG_PATH: "/fixture/config.toml" }],
    ["migration env", [], { SUPABASE_MIGRATIONS_DIR: "/fixture/migrations" }],
    ["target env", [], { SUPABASE_PROJECT_REF: "fixture-project" }]
  ];
  for (const [name, passthrough, extraEnv] of cases) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest);
      const stderr = captureStream();
      let spawned = false;
      const status = runExact({
        argv: [VERSION, "--apply", "--", ...passthrough],
        env: { ...value.env, ...extraEnv },
        cwd: value.root,
        stderr: stderr.stream,
        stdout: captureStream().stream,
        executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
        spawn: () => {
          spawned = true;
          return { status: 0 };
        }
      });
      assert.equal(status, 1);
      assert.equal(spawned, false);
      assert.match(stderr.read(), /unsupported|not accepted/);
      assert.deepEqual(readdirSync(value.privateTmp), []);
    });
  }
});
