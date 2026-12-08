import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertSourceSnapshotUnchanged,
  captureDeploymentSnapshot,
  createDbPushAuthorization,
  DB_PUSH_AUTH_ENV,
  DB_PUSH_PLAN_ENV,
  parsePendingVersions,
  parseConfigFilesystemReferences,
  POSTFLIGHT_GUARDS,
  removeDeploymentSnapshot,
  run,
  validateDbPushInputs
} from "./db-push-guarded.mjs";

const VERSION = "20260827000000";
const FILE = `${VERSION}_fixture.sql`;
const SQL = "select 1;\n";
const FAKE_SUPABASE = "fixture-supabase";
const FAKE_NODE = "fixture-node";
const DEFAULT_CONFIG = `project_id = "fixture"

[db.migrations]
enabled = true
schema_paths = []

[db.seed]
enabled = true
sql_paths = ["./seed.sql"]
`;

function mkdirPrivate(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function captureStream() {
  let output = "";
  return { stream: { write: (value) => (output += value) }, read: () => output };
}

function fixture(t, { config = DEFAULT_CONFIG, linked = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serai-db-push-guard-test-"));
  chmodSync(root, 0o700);
  const privateTmp = join(root, "tmp");
  const home = join(root, "home");
  const scripts = join(root, "scripts");
  const migrations = join(root, "supabase", "migrations");
  for (const path of [privateTmp, home, scripts, migrations]) mkdirPrivate(path);
  const configPath = join(root, "supabase", "config.toml");
  const migrationPath = join(migrations, FILE);
  writeFileSync(configPath, config, "utf8");
  writeFileSync(migrationPath, SQL, "utf8");
  writeFileSync(join(root, "supabase", "seed.sql"), "select 'seed';\n", "utf8");
  writeFileSync(join(scripts, "db-push-exact.mjs"), "// exact fixture wrapper\n", "utf8");
  writeFileSync(join(scripts, "db-push-guarded.mjs"), "// guarded fixture wrapper\n", "utf8");
  let linkedDir = null;
  if (linked) {
    linkedDir = join(root, "supabase", ".temp");
    mkdirPrivate(linkedDir);
    writeFileSync(join(linkedDir, "project-ref"), "fixture-project\n", "utf8");
    writeFileSync(join(linkedDir, "pooler-url"), "postgres://fixture.invalid/pooler\n", "utf8");
    writeFileSync(join(linkedDir, "cli-latest"), "unneeded-cache\n", "utf8");
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    privateTmp,
    configPath,
    migrationPath,
    migrations,
    scripts,
    linkedDir,
    env: {
      PATH: "/fixture/bin",
      HOME: home,
      USERPROFILE: home,
      TMPDIR: privateTmp,
      PWD: root
    }
  };
}

function authorize(value) {
  const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  const migration = snapshot.files.find(({ path }) => path === `supabase/migrations/${FILE}`);
  const plan = [{ version: VERSION, file: FILE, sha256: migration.sha256 }];
  return {
    snapshot,
    plan,
    env: {
      ...value.env,
      [DB_PUSH_AUTH_ENV]: createDbPushAuthorization(plan, snapshot),
      [DB_PUSH_PLAN_ENV]: JSON.stringify(plan)
    }
  };
}

function pendingResult(version = VERSION, file = FILE) {
  return { status: 0, stdout: `Would push migration ${file}\n`, stderr: "" };
}

function isInspection(command, args) {
  return command === FAKE_SUPABASE && args[2] === "--dry-run";
}

function isPush(command, args) {
  return command === FAKE_SUPABASE && args[0] === "db" && args[1] === "push" && args[2] !== "--dry-run";
}

function assertClean(value) {
  assert.deepEqual(readdirSync(value.privateTmp), []);
}

test("pending parser preserves the canonical ordered version and filename queue", () => {
  const secondVersion = "20260828000000";
  const secondFile = `${secondVersion}_second.sql`;
  assert.deepEqual(
    parsePendingVersions(`Would push migration ${FILE}\nWould push migration ${secondFile}\n`),
    [
      { version: VERSION, file: FILE },
      { version: secondVersion, file: secondFile }
    ]
  );
});

test("pending parser accepts only explicit no-pending output as an empty queue", () => {
  assert.deepEqual(parsePendingVersions("Remote database is up to date.\n"), []);
  assert.deepEqual(parsePendingVersions("No pending migrations.\n"), []);
  assert.throws(
    () => parsePendingVersions(`Would push migration ${VERSION}\n`),
    /could not parse the migration queue/
  );
  assert.throws(() => parsePendingVersions("Finished checking the remote database.\n"), /could not parse the migration queue/);
});

test("pending parser rejects duplicate identities and noncanonical order", () => {
  const laterVersion = "20260828000000";
  const laterFile = `${laterVersion}_later.sql`;
  assert.throws(
    () => parsePendingVersions(`Would push migration ${FILE}\nWould push migration ${FILE}\n`),
    /duplicates migration version or filename/
  );
  assert.throws(
    () => parsePendingVersions(`Would push migration ${FILE}\nWould push migration ${VERSION}_renamed.sql\n`),
    /duplicates migration version or filename/
  );
  assert.throws(
    () => parsePendingVersions(`Would push migration ${laterFile}\nWould push migration ${FILE}\n`),
    /not in canonical version order/
  );
});

test("a bounded numeric SERAI_SUPABASE_TIMEOUT_MS is accepted while every other Serai Supabase key stays test-only", () => {
  // ~/.claude/settings.json exports SERAI_SUPABASE_TIMEOUT_MS into every agent session, so
  // deploy.sh's migration precheck must survive a pure timeout without `env -u`.
  for (const accepted of ["1", "1500", "8000", "90000", "120000"]) {
    assert.doesNotThrow(() => validateDbPushInputs([], { SERAI_SUPABASE_TIMEOUT_MS: accepted }));
  }
  for (const [label, value] of [
    ["executable", "/fixture/fake"],
    ["empty", ""],
    ["blank", "   "],
    ["padded", " 60000 "],
    ["negative", "-1"],
    ["zero", "0"],
    ["fractional", "1.5"],
    ["exponent", "1e5"],
    ["hex", "0x10"],
    // The ceiling bounds how long each postflight guard may hang before it fails: every one of
    // them hydrates the live store with this timeout, so a ten-minute band admitted a ten-minute
    // stall per guard where the old blanket refusal simply refused the run. The largest real
    // value anywhere in the tree is 90 000, and a guard may only get stricter.
    ["over the ceiling", "120001"],
    ["the old ten-minute ceiling", "600000"],
    ["far over the ceiling", "600001"],
    ["undefined", undefined]
  ]) {
    assert.throws(
      () => validateDbPushInputs([], { SERAI_SUPABASE_TIMEOUT_MS: value }),
      /SERAI_SUPABASE_TIMEOUT_MS must be a whole number of milliseconds/u,
      `${label} timeout must be refused`
    );
  }
  for (const key of ["SERAI_SUPABASE_CLI", "SERAI_SUPABASE_WORKDIR", "SERAI_SUPABASE_TIMEOUT", "SERAI_SUPABASE_TIMEOUT_MS_EXTRA"]) {
    assert.throws(
      () => validateDbPushInputs([], { [key]: "/fixture/fake" }),
      /Supabase executable and boundary injection is test-only/u,
      `${key} must stay refused`
    );
  }
  assert.throws(() => validateDbPushInputs(["--debug"], {}), /unsupported db push option: --debug/u);
});

test("bare and forged guarded entrypoints cannot manufacture the in-memory snapshot capability", (t) => {
  const value = fixture(t);
  const calls = [];
  const stderr = captureStream();
  const status = run({
    env: {
      ...value.env,
      [DB_PUSH_AUTH_ENV]: "a".repeat(64),
      [DB_PUSH_PLAN_ENV]: JSON.stringify([{ version: VERSION, file: FILE, sha256: "b".repeat(64) }])
    },
    cwd: value.root,
    stderr: stderr.stream,
    spawn: (...args) => {
      calls.push(args);
      return { status: 0 };
    }
  });
  assert.equal(status, 1);
  assert.match(stderr.read(), /pnpm db:push is disabled/);
  assert.deepEqual(calls, []);
  assertClean(value);
});

test("missing or empty authorization cleans an owned snapshot without spawning", async (t) => {
  for (const [name, authorization] of [["missing", undefined], ["empty", ""]]) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest);
      const authorized = authorize(value);
      const env = { ...authorized.env };
      if (authorization === undefined) delete env[DB_PUSH_AUTH_ENV];
      else env[DB_PUSH_AUTH_ENV] = authorization;
      const calls = [];
      const status = run({
        env,
        cwd: value.root,
        snapshot: authorized.snapshot,
        stderr: captureStream().stream,
        executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
        spawn: (...args) => {
          calls.push(args);
          return { status: 0 };
        }
      });
      assert.equal(status, 1);
      assert.deepEqual(calls, []);
      assertClean(value);
    });
  }
});

test("executable resolution failures clean an owned snapshot without spawning", async (t) => {
  for (const executable of ["supabase", "node"]) {
    await t.test(executable, (subtest) => {
      const value = fixture(subtest);
      const authorized = authorize(value);
      const calls = [];
      assert.throws(
        () =>
          run({
            env: authorized.env,
            cwd: value.root,
            snapshot: authorized.snapshot,
            stderr: captureStream().stream,
            executables: {
              supabase: executable === "supabase" ? "" : FAKE_SUPABASE,
              node: executable === "node" ? "" : FAKE_NODE
            },
            spawn: (...args) => {
              calls.push(args);
              return { status: 0 };
            }
          }),
        new RegExp(`${executable} executable must be a non-empty string`)
      );
      assert.deepEqual(calls, []);
      assertClean(value);
    });
  }
});

test("authorization binds the exact snapshot root and manifest, not only migration hashes", (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const authorizedFirst = authorize(first);
  const authorizedSecond = authorize(second);
  t.after(() => removeDeploymentSnapshot(authorizedFirst.snapshot.root));
  const calls = [];
  const stderr = captureStream();
  const status = run({
    env: {
      ...authorizedSecond.env,
      [DB_PUSH_AUTH_ENV]: authorizedFirst.env[DB_PUSH_AUTH_ENV]
    },
    cwd: second.root,
    snapshot: authorizedSecond.snapshot,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (...args) => {
      calls.push(args);
      return { status: 0 };
    }
  });
  assert.equal(status, 1);
  assert.match(stderr.read(), /authorization digest does not match the private snapshot/);
  assert.deepEqual(calls, []);
  assertClean(second);
});

test("authorization binds the exact harmless option set", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  const calls = [];
  const stderr = captureStream();
  const status = run({
    argv: ["--include-seed"],
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (...args) => {
      calls.push(args);
      return { status: 0 };
    }
  });
  assert.equal(status, 1);
  assert.match(stderr.read(), /authorization digest does not match the private snapshot/);
  assert.deepEqual(calls, []);
  assertClean(value);
});

test("config references copy seed, nonempty schema paths, and deterministic glob expansions", (t) => {
  const value = fixture(t, {
    config: `project_id = "fixture"
metadata = { owner = "fixture", harmless = true }

[db.migrations]
schema_paths = [
  "./schemas/base.sql",
  "./schemas/parts/*.sql",
]

[db.seed]
sql_paths = ["./seed.sql", "./seeds/*.sql"]
`
  });
  mkdirPrivate(join(value.root, "supabase", "schemas", "parts"));
  mkdirPrivate(join(value.root, "supabase", "seeds"));
  writeFileSync(join(value.root, "supabase", "schemas", "base.sql"), "select 'base';\n");
  writeFileSync(join(value.root, "supabase", "schemas", "parts", "a.sql"), "select 'a';\n");
  writeFileSync(join(value.root, "supabase", "schemas", "parts", "b.sql"), "select 'b';\n");
  writeFileSync(join(value.root, "supabase", "seeds", "one.sql"), "select 'one';\n");
  const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  t.after(() => removeDeploymentSnapshot(snapshot.root));

  const manifested = snapshot.files.map(({ path }) => path);
  for (const path of [
    "supabase/seed.sql",
    "supabase/seeds/one.sql",
    "supabase/schemas/base.sql",
    "supabase/schemas/parts/a.sql",
    "supabase/schemas/parts/b.sql"
  ]) {
    assert.ok(manifested.includes(path), path);
    const stat = lstatSync(join(snapshot.root, ...path.split("/")));
    assert.equal(stat.isFile(), true);
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.mode & 0o777, 0o400);
  }
  assert.deepEqual(
    parseConfigFilesystemReferences(readFileSync(value.configPath, "utf8")).map(({ key, value: path }) => [key, path]),
    [
      ["schema_paths", "./schemas/base.sql"],
      ["schema_paths", "./schemas/parts/*.sql"],
      ["sql_paths", "./seed.sql"],
      ["sql_paths", "./seeds/*.sql"]
    ]
  );
});

test("benign non-filesystem inline tables remain accepted", (t) => {
  const value = fixture(t, {
    config: `project_id = "fixture"
metadata = { owner = "fixture", flags = ["one", "two"], note = "schema_paths = [quoted only]" }
[auth.sms.test_otp]
values = { "15555550123" = "123456" }
[db.migrations]
schema_paths = []
[db.seed]
sql_paths = ["./seed.sql"]
`
  });
  const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  assert.ok(snapshot.files.some(({ path }) => path === "supabase/seed.sql"));
  removeDeploymentSnapshot(snapshot.root);
  assertClean(value);
});

test("escaping, dynamic, missing, symlink, and non-regular config inputs fail closed", async (t) => {
  const cases = [
    ["escape", `schema_paths = ["../../mutable.sql"]`, /escapes the private snapshot/],
    ["absolute", `schema_paths = ["/mutable.sql"]`, /redirect outside the private snapshot/],
    ["env", `schema_paths = ["env(SCHEMA_PATH)"]`, /redirect outside the private snapshot/],
    ["dynamic inline", `schema_paths = { source = "./schema.sql" }`, /dynamic inline tables are not supported/],
    [
      "nested filesystem key in inline table",
      `metadata = { harmless = true, nested = { schema_paths = ["./schema.sql"] } }`,
      /hides filesystem key schema_paths inside an unsupported inline table/
    ],
    [
      "filesystem key in array of inline tables",
      `metadata = [{ harmless = true, schema_paths = ["./schema.sql"] }]`,
      /hides filesystem key schema_paths inside an unsupported inline table/
    ],
    [
      "quoted filesystem key in array of inline tables",
      `metadata = [{ harmless = true, "sql_paths" = ["./seed.sql"] }]`,
      /hides filesystem key sql_paths inside an unsupported inline table/
    ],
    ["brace glob", `schema_paths = ["./schemas/{a,b}.sql"]`, /unsupported dynamic glob shape/],
    ["missing", `schema_paths = ["./missing.sql"]`, /could not be inspected/]
  ];
  for (const [name, assignment, pattern] of cases) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest, {
        config: `project_id = "fixture"\n[db.migrations]\n${assignment}\n[db.seed]\nsql_paths = ["./seed.sql"]\n`
      });
      assert.throws(() => captureDeploymentSnapshot({ cwd: value.root, env: value.env }), pattern);
      assertClean(value);
    });
  }

  await t.test("referenced symlink", (subtest) => {
    const value = fixture(subtest);
    const target = join(value.root, "seed-target.sql");
    writeFileSync(target, "select 'seed';\n");
    unlinkSync(join(value.root, "supabase", "seed.sql"));
    symlinkSync(target, join(value.root, "supabase", "seed.sql"));
    assert.throws(
      () => captureDeploymentSnapshot({ cwd: value.root, env: value.env }),
      /config key sql_paths input seed\.sql must not be a symlink/
    );
    assertClean(value);
  });

  await t.test("referenced directory", (subtest) => {
    const value = fixture(subtest, {
      config: `project_id = "fixture"\n[db.migrations]\nschema_paths = ["./schemas"]\n[db.seed]\nsql_paths = ["./seed.sql"]\n`
    });
    mkdirPrivate(join(value.root, "supabase", "schemas"));
    assert.throws(
      () => captureDeploymentSnapshot({ cwd: value.root, env: value.env }),
      /config key schema_paths input schemas must be a regular file/
    );
    assertClean(value);
  });
});

test("root, wrapper, config, migration directory, referenced input, and linked-state identities are rechecked", async (t) => {
  const mutations = [
    ["root", (value) => writeFileSync(join(value.root, "new-root-entry"), "x")],
    ["wrapper", (value) => writeFileSync(join(value.scripts, "db-push-exact.mjs"), "// replaced\n")],
    ["config", (value) => writeFileSync(value.configPath, "project_id = \"replaced\"\n")],
    ["migration directory", (value) => writeFileSync(join(value.migrations, "20260828000000_added.sql"), "select 2;\n")],
    ["referenced input", (value) => writeFileSync(join(value.root, "supabase", "seed.sql"), "select 'replaced';\n")],
    ["linked state", (value) => writeFileSync(join(value.linkedDir, "pooler-url"), "postgres://fixture.invalid/replaced\n")]
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest);
      const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
      mutate(value);
      assert.throws(() => assertSourceSnapshotUnchanged(snapshot), /changed after the private snapshot was captured/);
      removeDeploymentSnapshot(snapshot.root);
      assertClean(value);
    });
  }
});

// Model the coarse inode clock deterministically: every stat of `path` (by name or through a
// descriptor) reports the size and change times in `identity`, as a same-size rewrite inside the
// tick that stamped the file would. The node identity and everything else stay real.
function pinStatIdentity(t, path, identity) {
  const fs = createRequire(import.meta.url)("node:fs");
  const originalLstat = fs.lstatSync;
  const originalFstat = fs.fstatSync;
  const pin = (stat) => {
    if (typeof stat?.ino !== "bigint" || stat.dev !== identity.dev || stat.ino !== identity.ino) return stat;
    stat.size = identity.size;
    stat.mtimeNs = identity.mtimeNs;
    stat.ctimeNs = identity.ctimeNs;
    return stat;
  };
  fs.lstatSync = function patched(...args) {
    const stat = originalLstat.apply(this, args);
    return args[0] === path ? pin(stat) : stat;
  };
  fs.fstatSync = function patched(...args) {
    return pin(originalFstat.apply(this, args));
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = originalLstat;
    fs.fstatSync = originalFstat;
    syncBuiltinESMExports();
  });
}

function newestTimestampMs(stat) {
  return Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
}

test("a same-size in-place rewrite that keeps the whole stat identity is caught for a file captured inside the racy window", async (t) => {
  const targets = [
    ["migration", (value) => value.migrationPath, "select 2;\n"],
    ["config", (value) => value.configPath, DEFAULT_CONFIG.replace("fixture", "fixturf")],
    ["referenced input", (value) => join(value.root, "supabase", "seed.sql"), "select 'sEEd';\n"]
  ];
  for (const [name, pathOf, replacement] of targets) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest);
      const path = pathOf(value);
      const identity = lstatSync(path, { bigint: true });
      assert.equal(Buffer.byteLength(replacement), Number(identity.size), "fixture sanity: the rewrite keeps the size");
      // Captured in the very tick that stamped the file: its identity cannot vouch for its bytes.
      subtest.mock.method(Date, "now", () => newestTimestampMs(identity));
      const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
      subtest.after(() => removeDeploymentSnapshot(snapshot.root));
      assertSourceSnapshotUnchanged(snapshot);

      writeFileSync(path, replacement);
      pinStatIdentity(subtest, path, identity);
      // The check comes back long after the tick; the captured identity still matches exactly.
      subtest.mock.method(Date, "now", () => newestTimestampMs(identity) + 60_000);
      assert.throws(() => assertSourceSnapshotUnchanged(snapshot), /changed after the private snapshot was captured/);
    });
  }
});

test("a file whose identity had settled when it was captured is rechecked by identity alone", (t) => {
  const value = fixture(t);
  const identity = lstatSync(value.migrationPath, { bigint: true });
  // Exactly on the window's edge is still racy; one millisecond past it is settled.
  for (const [offsetMs, settled] of [[10, false], [11, true]]) {
    t.mock.method(Date, "now", () => newestTimestampMs(identity) + offsetMs);
    const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
    const tracked = snapshot.sourceState.files.find(({ path }) => path === value.migrationPath);
    assert.equal(tracked.settled, settled, `captured ${offsetMs} ms after the newest timestamp`);
    assert.match(tracked.sha256, /^[0-9a-f]{64}$/);
    assertSourceSnapshotUnchanged(snapshot);
    removeDeploymentSnapshot(snapshot.root);
  }
  assertClean(value);
});

test("a file rewritten after its bytes were read is not settled by time that passed during the read", (t) => {
  const value = fixture(t);
  const identity = lstatSync(value.migrationPath, { bigint: true });
  const stamped = newestTimestampMs(identity);
  // The bytes are read inside the tick that stamped the file, and the capture is then held up
  // (a descheduled process, a slow disk) until long after it. A same-size rewrite that lands in
  // that tick right after the read keeps the identity, so the identity vouches for the bytes only
  // if it was already old BEFORE they were read; a clock sampled after the read proves nothing.
  let now = stamped + 5;
  t.mock.method(Date, "now", () => now);
  const fs = createRequire(import.meta.url)("node:fs");
  const originalRead = fs.readFileSync;
  const originalFstat = fs.fstatSync;
  fs.readFileSync = function patched(...args) {
    const result = originalRead.apply(this, args);
    if (typeof args[0] === "number" && originalFstat(args[0], { bigint: true }).ino === identity.ino) now = stamped + 60_000;
    return result;
  };
  syncBuiltinESMExports();
  let snapshot;
  try {
    snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
  }
  t.after(() => removeDeploymentSnapshot(snapshot.root));
  assert.equal(now, stamped + 60_000, "fixture sanity: the migration was read through a descriptor");
  const tracked = snapshot.sourceState.files.find(({ path }) => path === value.migrationPath);
  assert.equal(tracked.settled, false);

  const replacement = "select 2;\n";
  assert.equal(Buffer.byteLength(replacement), Number(identity.size), "fixture sanity: the rewrite keeps the size");
  writeFileSync(value.migrationPath, replacement);
  pinStatIdentity(t, value.migrationPath, identity);
  assert.throws(() => assertSourceSnapshotUnchanged(snapshot), /changed after the private snapshot was captured/);
});

test("a tracked directory replacement during final enumeration is rejected on the post-read lstat", (t) => {
  const value = fixture(t);
  const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  const displaced = `${value.migrations}.displaced`;
  let replaced = false;
  assert.throws(
    () =>
      assertSourceSnapshotUnchanged(snapshot, {
        readDirectory: (path) => {
          const entries = readdirSync(path);
          if (path === value.migrations && !replaced) {
            replaced = true;
            renameSync(value.migrations, displaced);
            mkdirPrivate(value.migrations);
            writeFileSync(join(value.migrations, FILE), SQL);
          }
          return entries;
        }
      }),
    /supabase\/migrations directory changed after the private snapshot was captured/
  );
  assert.equal(replaced, true);
  removeDeploymentSnapshot(snapshot.root);
  assertClean(value);
});

test("migration, config, wrappers, and linked state reject symlinks and non-regular files", async (t) => {
  const cases = [
    ["migration symlink", (value) => replaceWithSymlink(value.migrationPath, join(value.root, "migration-target"), SQL)],
    ["config symlink", (value) => replaceWithSymlink(value.configPath, join(value.root, "config-target"), DEFAULT_CONFIG)],
    ["wrapper symlink", (value) => replaceWithSymlink(join(value.scripts, "db-push-guarded.mjs"), join(value.root, "wrapper-target"), "// wrapper\n")],
    ["project-ref symlink", (value) => replaceWithSymlink(join(value.linkedDir, "project-ref"), join(value.root, "ref-target"), "fixture-project\n")],
    ["pooler-url symlink", (value) => replaceWithSymlink(join(value.linkedDir, "pooler-url"), join(value.root, "pooler-target"), "fixture-pooler\n")],
    [
      "migration directory entry",
      (value) => {
        unlinkSync(value.migrationPath);
        mkdirSync(value.migrationPath);
      }
    ]
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, (subtest) => {
      const value = fixture(subtest);
      mutate(value);
      assert.throws(
        () => captureDeploymentSnapshot({ cwd: value.root, env: value.env }),
        /must not be a symlink|must be a regular file/
      );
      assertClean(value);
    });
  }
});

function replaceWithSymlink(path, target, content) {
  writeFileSync(target, content);
  unlinkSync(path);
  symlinkSync(target, path);
}

test("project-ref and pooler-url are copied before inspection while unrelated linked cache is excluded", (t) => {
  const value = fixture(t);
  const snapshot = captureDeploymentSnapshot({ cwd: value.root, env: value.env });
  const linkedFiles = readdirSync(join(snapshot.root, "supabase", ".temp")).sort();
  assert.deepEqual(linkedFiles, ["pooler-url", "project-ref"]);
  assert.equal(readFileSync(join(snapshot.root, "supabase", ".temp", "project-ref"), "utf8"), "fixture-project\n");
  assert.equal(readFileSync(join(snapshot.root, "supabase", ".temp", "pooler-url"), "utf8"), "postgres://fixture.invalid/pooler\n");
  removeDeploymentSnapshot(snapshot.root);
  assertClean(value);
});

test("snapshot tampering is rejected before inspection and cleaned", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  const snapshotMigration = join(authorized.snapshot.root, "supabase", "migrations", FILE);
  chmodSync(snapshotMigration, 0o600);
  writeFileSync(snapshotMigration, "select 999;\n");
  const calls = [];
  const stderr = captureStream();
  const status = run({
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (...args) => {
      calls.push(args);
      return { status: 0 };
    }
  });
  assert.equal(status, 1);
  assert.match(stderr.read(), /private snapshot manifest mismatch/);
  assert.deepEqual(calls, []);
  assertClean(value);
});

test("stale repeated inspection suppresses mutation and cleans", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  const calls = [];
  const status = run({
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls.push([command, args]);
      return pendingResult("20260828000000", "20260828000000_other.sql");
    }
  });
  assert.equal(status, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls.some(([command, args]) => isPush(command, args)), false);
  assertClean(value);
});

test("repeated inspection rejects a filename mismatch for the reviewed version", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  const calls = [];
  const stderr = captureStream();
  const status = run({
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: stderr.stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      calls.push([command, args]);
      return pendingResult(VERSION, `${VERSION}_renamed.sql`);
    }
  });
  assert.equal(status, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls.some(([command, args]) => isPush(command, args)), false);
  assert.match(stderr.read(), /filename .* does not match the private snapshot/);
  assertClean(value);
});

test("authorization env is stripped, stdin is closed, and postflights start only after cleanup", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  const calls = [];
  const status = run({
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args, options) => {
      calls.push([command, args]);
      assert.equal(options.stdio[0], "ignore");
      assert.equal(DB_PUSH_AUTH_ENV in options.env, false);
      assert.equal(DB_PUSH_PLAN_ENV in options.env, false);
      if (isInspection(command, args)) return pendingResult();
      if (isPush(command, args)) return { status: 0 };
      assert.equal(command, FAKE_NODE);
      assert.equal(options.cwd, value.root);
      assert.equal(existsSync(authorized.snapshot.root), false);
      return { status: 0 };
    }
  });
  assert.equal(status, 0);
  assert.deepEqual(
    calls,
    [
      [FAKE_SUPABASE, ["db", "push", "--dry-run"]],
      [FAKE_SUPABASE, ["db", "push"]],
      ...POSTFLIGHT_GUARDS.map((guard) => [FAKE_NODE, ["--env-file=.env", guard]])
    ]
  );
  assertClean(value);
});

test("inspection, mutation, and postflight exceptional paths all clean the snapshot", async (t) => {
  for (const phase of ["inspection", "mutation", "postflight"]) {
    await t.test(phase, (subtest) => {
      const value = fixture(subtest);
      const authorized = authorize(value);
      const invoke = () =>
        run({
          env: authorized.env,
          cwd: value.root,
          snapshot: authorized.snapshot,
          stderr: captureStream().stream,
          executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
          spawn: (command, args) => {
            if (isInspection(command, args)) {
              if (phase === "inspection") throw new Error("injected inspection failure");
              return pendingResult();
            }
            if (isPush(command, args)) {
              if (phase === "mutation") throw new Error("injected mutation failure");
              return { status: 0 };
            }
            assert.equal(existsSync(authorized.snapshot.root), false);
            throw new Error("injected postflight failure");
          }
        });
      if (phase === "inspection") assert.equal(invoke(), 1);
      else assert.throws(invoke, new RegExp(`injected ${phase} failure`));
      assertClean(value);
    });
  }
});

test("postflight failure propagates exactly after a successful mutation", (t) => {
  const value = fixture(t);
  const authorized = authorize(value);
  let guards = 0;
  const status = run({
    env: authorized.env,
    cwd: value.root,
    snapshot: authorized.snapshot,
    stderr: captureStream().stream,
    executables: { supabase: FAKE_SUPABASE, node: FAKE_NODE },
    spawn: (command, args) => {
      if (isInspection(command, args)) return pendingResult();
      if (isPush(command, args)) return { status: 0 };
      guards += 1;
      return { status: guards === 2 ? 29 : 0 };
    }
  });
  assert.equal(status, 29);
  assert.equal(guards, 2);
  assertClean(value);
});
