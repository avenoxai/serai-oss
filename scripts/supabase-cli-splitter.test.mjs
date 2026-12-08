import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cliSplit, findMultiCommandStatements, findTransactionBlockStatements, realCommands } from "./supabase-cli-splitter.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(repoRoot, "supabase", "migrations");

test("cliSplit", async (t) => {
  await t.test("splits plain statements on top-level semicolons", () => {
    assert.deepEqual(cliSplit("select 1;\nselect 2;\n"), ["select 1", "select 2"]);
  });

  await t.test("returns nothing for empty, whitespace-only and semicolon-only input", () => {
    assert.deepEqual(cliSplit(""), []);
    assert.deepEqual(cliSplit("  \n\t"), []);
    assert.deepEqual(cliSplit(";;\n;"), []);
  });

  await t.test("keeps a final statement that has no terminating semicolon", () => {
    assert.deepEqual(cliSplit("select 1;\nselect 2"), ["select 1", "select 2"]);
  });

  const opaque = [
    ["single-quoted string", "select ';';\nselect 2;"],
    ["escaped quote inside a string", "select 'it''s; fine';\nselect 2;"],
    ["double-quoted identifier", 'select 1 as "a;b";\nselect 2;'],
    ["line comment", "select 1; -- not; a split\nselect 2;"],
    ["block comment", "select 1; /* not; a /* nested; */ split */\nselect 2;"],
    ["dollar-quoted body", "do $$ begin perform 1; perform 2; end; $$;\nselect 2;"],
    ["tagged dollar-quoted body", "do $body$ begin perform 1; end; $body$;\nselect 2;"]
  ];
  for (const [label, sql] of opaque) {
    await t.test(`does not split inside a ${label}`, () => {
      assert.equal(cliSplit(sql).length, 2);
    });
  }

  await t.test("treats a genuine BEGIN ATOMIC body as one statement", () => {
    const sql = "create function f() returns int language sql begin atomic select 1; select 2; end;\nselect 3;";
    const statements = cliSplit(sql);
    assert.equal(statements.length, 2);
    assert.match(statements[0], /begin atomic[\s\S]*end$/u);
  });

  // The defect this module exists for. The splitter has no word-boundary check, so an identifier
  // that merely ENDS in `atomic` opens the BEGIN ATOMIC state and `;` stops splitting.
  const glued = [
    ["an index name containing _atomic_", "create index memories_atomic_live_idx on t (id);\nalter table t add column x int;\nselect 1;"],
    ["a function name ending in _atomic", "revoke all on function public.reconcile_memory_atomic(uuid) from public;\ngrant execute on function public.f() to service_role;"],
    ["an upper-case identifier", "select 1 as IS_ATOMIC;\nselect 2;\nselect 3;"]
  ];
  for (const [label, sql] of glued) {
    await t.test(`reproduces the CLI gluing statements after ${label}`, () => {
      const statements = cliSplit(sql);
      assert.ok(statements.length < realCommands(sql).length, "the port must reproduce the CLI defect");
      assert.ok(findMultiCommandStatements(sql).length >= 1);
    });
  }

  await t.test("leaves atomic mode at any text ending in `end`, including inside another identifier", () => {
    // `append` ends in `end`: the CLI resumes splitting there, which is why some files survive.
    const sql = "select reconcile_atomic, append;\nselect 2;";
    assert.deepEqual(cliSplit(sql), ["select reconcile_atomic, append", "select 2"]);
  });

  await t.test("the house DO-wrap recipe reaches the transport as exactly one command", () => {
    const sql = [
      "-- header mentioning reconcile_memory_atomic",
      "do $migration$",
      "begin",
      "  execute $stmt_01$",
      "create index memories_atomic_live_idx on t (id);",
      "$stmt_01$;",
      "  execute $stmt_02$",
      "revoke all on function public.reconcile_memory_atomic(uuid) from public;",
      "$stmt_02$;",
      "end;",
      "$migration$;",
      ""
    ].join("\n");
    assert.equal(cliSplit(sql).length, 1);
    assert.deepEqual(findMultiCommandStatements(sql), []);
  });
});

test("realCommands", async (t) => {
  await t.test("counts top-level commands and ignores comments", () => {
    assert.deepEqual(realCommands("select 1; -- c;\n/* x; */ select 2;"), ["select 1", "select 2"]);
  });

  await t.test("keeps a dollar-quoted body whole", () => {
    const commands = realCommands("create function f() returns void language plpgsql as $$ begin perform 1; end; $$; select 2;");
    assert.equal(commands.length, 2);
    assert.match(commands[0], /\$\$ begin perform 1; end; \$\$$/u);
  });

  await t.test("returns nothing for empty input", () => {
    assert.deepEqual(realCommands(""), []);
    assert.deepEqual(realCommands(" ;; "), []);
  });
});

test("every tracked migration reaches the transport one command per statement", () => {
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
  assert.ok(files.length > 0, "no migrations found — wrong directory?");
  const offenders = [];
  for (const name of files) {
    const found = findMultiCommandStatements(readFileSync(join(migrationsDir, name), "utf8"));
    if (found.length > 0) {
      const first = found[0];
      offenders.push(`${name}: statement #${first.index} holds ${first.commandCount} commands, starting "${first.startsWith}"`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "These migrations would fail live with SQLSTATE 42601. Wrap the file in one top-level DO block that " +
      "`execute`s each command (see 20260912000400_atomic_resource_version_cas.sql and scripts/supabase-cli-splitter.mjs)."
  );
});

test("transaction-block guard recognizes commands through comments and casing", () => {
  for (const command of [
    "LOCK TABLE t IN SHARE ROW EXCLUSIVE MODE", "lock/* nested /* x */ y */table t",
    "SAVEPOINT s", "release savepoint s", "RELEASE s", "rollback to s",
    "ROLLBACK WORK TO SAVEPOINT s", "rollback transaction to s",
    "SET TRANSACTION SNAPSHOT '000003A1-1'",
    "declare c cursor for select 1", 'declare "WITH HOLD" no scroll cursor without hold for select 1'
  ]) {
    const found = findTransactionBlockStatements(`select 1; -- leading comment\n/* header */ ${command};`);
    assert.equal(found.length, 1, command);
    assert.equal(found[0].index, 1);
  }
  assert.deepEqual(findTransactionBlockStatements(`
    -- LOCK TABLE is safe here, and in opaque bodies/strings.
    do $lock$ begin lock table t in share row exclusive mode; end; $lock$;
    select 'SAVEPOINT s', 'LOCK TABLE t';
    declare "fixture cursor" binary no scroll cursor with hold for select 1;
  `), []);
});

test("every tracked migration avoids top-level transaction-block-only commands", () => {
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
  assert.ok(files.length > 0);
  const offenders = files.flatMap((name) =>
    findTransactionBlockStatements(readFileSync(join(migrationsDir, name), "utf8"))
      .map((entry) => `${name}: statement #${entry.index}: ${entry.startsWith}`));
  assert.deepEqual(offenders, [], "Supabase CLI pipeline transactions reject these top-level commands (25P01). " +
    "Put installation LOCK TABLE inside a DO block; keep the entire migration atomic.");
});
