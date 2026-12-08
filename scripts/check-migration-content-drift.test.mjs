import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadMigrationDeclaration, migrationSourceInventory, loadMigrationSources } from "./migration-evidence.mjs";
import {
  MIGRATION_HASH_SQL,
  compareMigrationContent,
  driftRemedies,
  hashStatementList,
  migrationRecord,
  parseDbPlanLedger,
  parseDbPlanPending,
  splitMigrationStatements
} from "./check-migration-content-drift.mjs";

const repoRoot = join(import.meta.dirname, "..");

function live(row) {
  return {
    version: row.version,
    name: row.name,
    statement_count: row.statementCount,
    content_hash: row.contentHash
  };
}

test("splits with the Supabase CLI edge-trim contract while preserving internal text", () => {
  const sql = [
    "-- lead; comment",
    "create table sample(id text default ';');",
    "do $body$ begin perform ';'; end $body$;",
    "select (1;);",
    "/* nested /* ; */ block */ select \"semi;colon\";",
    ""
  ].join("\r\n");
  assert.deepEqual(splitMigrationStatements(sql), [
    "-- lead; comment\ncreate table sample(id text default ';')",
    "do $body$ begin perform ';'; end $body$",
    "select (1;)",
    "/* nested /* ; */ block */ select \"semi;colon\""
  ]);
});

test("keeps the final semicolon the CLI keeps after an atomic-named function", () => {
  // The CLI tokenizer never splits at the last `;` once a function name contains `atomic`,
  // so db push stores that statement with its `;`. A mirror that split there reported the
  // applied 20260924010000 as content-changed right after a clean apply.
  const sql = [
    "select 1;",
    "create or replace function public.guard_x_atomic_write()",
    "returns trigger language plpgsql as $$",
    "begin",
    "  return new;",
    "end;",
    "$$;",
    ""
  ].join("\n");
  assert.deepEqual(splitMigrationStatements(sql), [
    "select 1",
    "create or replace function public.guard_x_atomic_write()\nreturns trigger language plpgsql as $$\nbegin\n  return new;\nend;\n$$;"
  ]);
  const applied = readFileSync(
    join(repoRoot, "supabase/migrations/20260924010000_marking_write_authority_and_rehome_owner_checks.sql"),
    "utf8"
  );
  const statements = splitMigrationStatements(applied);
  assert.equal(statements.length, 24);
  assert.ok(statements.at(-1).endsWith("$$;"), "the last statement keeps its semicolon, as stored live");
});

test("hash normalization ignores line-ending and statement-edge differences only", () => {
  const left = migrationRecord("1", "sample", "select 1;  \r\nselect 'x';\r\n");
  const right = migrationRecord("1", "sample", " select 1;\n\nselect 'x'; ");
  const changed = migrationRecord("1", "sample", "select  1;\nselect 'x';");
  assert.equal(left.contentHash, right.contentHash);
  assert.notEqual(left.contentHash, changed.contentHash);
  assert.equal(left.contentHash, hashStatementList(["select 1", "select 'x'"]));
});

test("a header redaction is content drift even when executable SQL and statement counts agree", () => {
  const version = "20260825120100";
  const name = "comment_redaction_fixture";
  const original = migrationRecord(version, name, "-- Project: fixture-original\nselect 1;\nselect 2;\n");
  const redacted = migrationRecord(version, name, "-- Project: <project-ref>\nselect 1;\nselect 2;\n");
  assert.equal(original.statementCount, redacted.statementCount);
  assert.notEqual(original.contentHash, redacted.contentHash);
  const result = compareMigrationContent([redacted], [live(original)], { count: 1, head: version });
  assert.equal(result.outcome, "drift");
  assert.deepEqual(result.drift, [{ version, reason: "content-changed" }]);
});

test("compares exact content, names, statement counts, and ledger head", () => {
  const row = migrationRecord("20260725190000", "lifecycle", "select 1;\nselect 2;");
  assert.equal(
    compareMigrationContent([row], [live(row)], { count: 1, head: row.version }).outcome,
    "clean"
  );

  const result = compareMigrationContent(
    [row],
    [{ ...live(row), name: "renamed", statement_count: 1, content_hash: "0".repeat(32) }],
    { count: 1, head: row.version }
  );
  assert.equal(result.outcome, "drift");
  assert.deepEqual(
    result.drift.map((item) => item.reason).sort(),
    ["content-changed", "name-changed", "statement-count-changed"]
  );
});

test("returns prerequisite-missing when any applied statement array is unavailable", () => {
  const row = migrationRecord("1", "one", "select 1;");
  const result = compareMigrationContent(
    [row],
    [{ ...live(row), content_hash: null }],
    { count: 1, head: "1" }
  );
  assert.equal(result.outcome, "prerequisite-missing");
  assert.deepEqual(result.coverage, {
    covered: 0,
    applied: 1,
    first: null,
    last: null,
    unavailable: ["1"]
  });
});

test("fails set parity and a stale DB_PLAN live-head assertion", () => {
  const one = migrationRecord("1", "one", "select 1;");
  const two = migrationRecord("2", "two", "select 2;");
  const result = compareMigrationContent([one, two], [live(one)], { count: 2, head: "2" });
  assert.equal(result.outcome, "drift");
  assert.deepEqual(
    result.drift.map((item) => item.reason).sort(),
    ["db-plan-ledger-summary-mismatch", "local-version-not-applied"]
  );
});

function ledgerParagraph(sentences) {
  return ["Live ledger: **1 applied migrations**, latest `20260924030000`;", ...sentences].join(" ");
}

test("passes a documented operator-pending migration and names it, without calling it drift", () => {
  const applied = migrationRecord("20260924030000", "applied", "select 1;");
  const first = migrationRecord("20260925150000", "first_pending", "select 2;");
  const second = migrationRecord("20260928090000", "second_pending", "select 3;");
  const ledger = {
    count: 1,
    head: applied.version,
    pending: [
      { version: second.version, name: second.name },
      { version: first.version, name: first.name }
    ]
  };

  const result = compareMigrationContent([applied, second, first], [live(applied)], ledger);

  assert.equal(result.outcome, "clean");
  assert.deepEqual(result.drift, []);
  assert.deepEqual(result.pending, [first.version, second.version]);
});

test("a file newer than the head is still drift unless the ledger names it as pending", () => {
  const applied = migrationRecord("20260924030000", "applied", "select 1;");
  const documented = migrationRecord("20260925150000", "documented", "select 2;");
  const undocumented = migrationRecord("20260928090000", "undocumented", "select 3;");

  for (const ledger of [
    { count: 1, head: applied.version },
    { count: 1, head: applied.version, pending: [] },
    { count: 1, head: applied.version, pending: [{ version: documented.version, name: documented.name }] }
  ]) {
    const result = compareMigrationContent([applied, documented, undocumented], [live(applied)], ledger);
    assert.equal(result.outcome, "drift");
    assert.ok(
      result.drift.some((item) => item.version === undocumented.version && item.reason === "local-version-not-applied"),
      JSON.stringify(result.drift)
    );
    assert.ok(!result.pending.includes(undocumented.version));
  }
});

test("a missing local version at or below the head is drift even when the ledger lists it", () => {
  const missing = migrationRecord("20260924010000", "missing", "select 1;");
  const head = migrationRecord("20260924030000", "head", "select 2;");

  const plain = compareMigrationContent([missing, head], [live(head)], { count: 1, head: head.version, pending: [] });
  assert.equal(plain.outcome, "drift");
  assert.deepEqual(plain.pending, []);
  assert.deepEqual(plain.drift, [{ version: missing.version, reason: "local-version-not-applied" }]);

  // parseDbPlanPending never yields a version at or below the head, so the allowance cannot reach it.
  const markdown = ledgerParagraph(["Operator-pending: `20260924010000_missing.sql`."]);
  assert.deepEqual(parseDbPlanPending(markdown), []);
});

test("the pending allowance does not hide content drift, a rename, an applied or an absent pending file", () => {
  const applied = migrationRecord("20260924030000", "applied", "select 1;");
  const pendingFile = migrationRecord("20260925150000", "pending_file", "select 2;");
  const documented = [{ version: pendingFile.version, name: pendingFile.name }];
  const ledger = { count: 1, head: applied.version, pending: documented };

  const edited = migrationRecord(applied.version, applied.name, "select 1; select 99;");
  assert.deepEqual(
    compareMigrationContent([edited, pendingFile], [live(applied)], ledger).drift,
    [
      { version: applied.version, reason: "content-changed" },
      { version: applied.version, reason: "statement-count-changed" }
    ]
  );

  const renamed = migrationRecord(pendingFile.version, "something_else", "select 2;");
  assert.deepEqual(
    compareMigrationContent([applied, renamed], [live(applied)], ledger).drift,
    [{ version: pendingFile.version, reason: "documented-pending-name-mismatch" }]
  );

  assert.deepEqual(
    compareMigrationContent([applied], [live(applied)], ledger).drift,
    [{ version: pendingFile.version, reason: "documented-pending-version-missing-locally" }]
  );

  const afterApply = compareMigrationContent([applied, pendingFile], [live(applied), live(pendingFile)], ledger);
  assert.equal(afterApply.outcome, "drift");
  assert.deepEqual(afterApply.drift, [
    { version: pendingFile.version, reason: "documented-pending-version-applied" },
    { version: pendingFile.version, reason: "db-plan-ledger-summary-mismatch" }
  ]);
  assert.deepEqual(afterApply.pending, []);
});

test("reads the pending list only from full file names in the current operator-pending paragraph", () => {
  const paragraph = ledgerParagraph([
    "Content drift flagged `20260925140000` earlier.",
    "Two migrations are operator-pending: `20260928090000_second.sql` and `20260925150000_first.sql`;",
    "`20260924030000_applied_head.sql` is the head, and `pnpm db:push:exact 20260929000000 --apply` is a bare version."
  ]);
  assert.deepEqual(parseDbPlanPending(paragraph), [
    { version: "20260925150000", name: "first" },
    { version: "20260928090000", name: "second" }
  ]);

  // No "operator-pending" statement in the current paragraph: nothing is allowed.
  assert.deepEqual(
    parseDbPlanPending(ledgerParagraph(["Authored later: `20260925150000_first.sql`."])),
    []
  );
  // Older parity blocks and the superseded section grant nothing.
  const withHistory = [
    ledgerParagraph(["Nothing is pending."]),
    "",
    "Live ledger: **0 applied migrations**, latest `20260901000000`; operator-pending: `20260926000000_old_block.sql`.",
    "",
    "<!-- superseded historical detail retained below",
    "operator-pending: `20260927000000_superseded.sql`"
  ].join("\n");
  assert.deepEqual(parseDbPlanPending(withHistory), []);

  assert.throws(
    () => parseDbPlanPending(ledgerParagraph(["operator-pending: `20260925150000_a.sql` and `20260925150000_b.sql`."])),
    /documents pending version 20260925150000 under two different names/u
  );
  assert.throws(() => parseDbPlanPending("no ledger here"), /current ledger summary is missing/u);
});

test("answers ledger findings with the ledger remedy, not with 'restore applied migration files'", () => {
  const ledgerOnly = driftRemedies([{ version: "20260925150000", reason: "local-version-not-applied" }]);
  assert.equal(ledgerOnly.length, 1);
  assert.match(ledgerOnly[0], /^Fix \(ledger\): .*operator-pending/u);
  assert.doesNotMatch(ledgerOnly[0], /restore applied migration files/u);

  const contentOnly = driftRemedies([{ version: "20260924030000", reason: "content-changed" }]);
  assert.equal(contentOnly.length, 1);
  assert.match(contentOnly[0], /^Fix: restore applied migration files/u);

  const both = driftRemedies([
    { version: "20260924030000", reason: "applied-version-missing-locally" },
    { version: "20260924030000", reason: "db-plan-ledger-summary-mismatch" }
  ]);
  assert.equal(both.length, 2);
  assert.deepEqual(driftRemedies([]), []);
});

test("parses only the current DB_PLAN ledger block", () => {
  const markdown = [
    "Live ledger: **216 applied migrations**, latest `20260727000100`;",
    "<!-- superseded historical detail retained below",
    "Live ledger: **208 applied migrations**, latest `20260721223000`;"
  ].join("\n");
  assert.deepEqual(parseDbPlanLedger(markdown), {
    count: 216,
    head: "20260727000100"
  });
});

test("the current content guard uses the reviewed machine declaration, independent of narrative history", () => {
  const declaration = loadMigrationDeclaration(repoRoot);
  assert.deepEqual(migrationSourceInventory(loadMigrationSources(repoRoot)), declaration.authored);
  // Legacy prose parsers above retain their historical read API. No current
  // source, applied or pending allowance is inferred from a paragraph's order.
  // The actual caller's missing/malformed prose path is exercised by
  // scripts/migration-evidence.test.mjs against a disposable checkout.
});

test("server-side query hashes statement text without returning raw statement arrays", () => {
  assert.match(MIGRATION_HASH_SQL, /md5\(replace\(replace\(s\.statement/u);
  assert.match(MIGRATION_HASH_SQL, /pg_column_size\(m\.statements\)/u);
  assert.doesNotMatch(MIGRATION_HASH_SQL, /select\s+[^;]*m\.statements\s*(?:,|from)/iu);
});

test("quotes the generated retry argument as one shell word", () => {
  const configPath = "/tmp/fixture repo/it's.config";
  const key = ["SERAI", "HOST", "ENV", "FILE"].join("_");
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "check-migration-content-drift.mjs")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      [key]: configPath
    }
  });

  assert.equal(result.status, 2, result.stderr);
  const command = result.stderr.match(/env file: (node .*?)\n?$/u)?.[1];
  assert.ok(command, result.stderr);
  const quotedEnvArg = `'--env-file=${configPath.replace(/'/gu, "'\"'\"'")}'`;
  assert.equal(command, `node ${quotedEnvArg} scripts/check-migration-content-drift.mjs`);
});

test("all checked-in migrations parse into a unique, non-empty statement list", () => {
  const directory = join(repoRoot, "supabase", "migrations");
  const files = readdirSync(directory).filter((file) => /^\d+_.+\.sql$/u.test(file));
  const versions = new Set();
  for (const file of files) {
    const [version] = file.split("_", 1);
    assert.equal(versions.has(version), false, `duplicate migration version ${version}`);
    versions.add(version);
    assert.ok(
      splitMigrationStatements(readFileSync(join(directory, file), "utf8")).length > 0,
      `${file} should contain at least one parsed statement`
    );
  }
  // The reviewed per-file manifest catches a dropped/renamed/edited file as well
  // as additions; a manually repeated file count cannot distinguish those cases.
  assert.deepEqual(migrationSourceInventory(loadMigrationSources(repoRoot)), loadMigrationDeclaration(repoRoot).authored);
});

test("tool-catalog recovery indexes stay two parseable forward-only statements", () => {
  const migration = readFileSync(
    join(
      repoRoot,
      "supabase",
      "migrations",
      "20260831010000_tool_catalog_recovery_hash_indexes.sql"
    ),
    "utf8"
  );
  const statements = splitMigrationStatements(migration);

  assert.equal(statements.length, 2);
  assert.match(statements[0], /tool_call_receipts_catalog_recovery_plan_hash_idx/u);
  assert.match(
    statements[0],
    /workspace_id,\s*project_id,\s*actor_id,\s*\(metadata ->> 'planHash'\),\s*started_at desc,\s*id asc/su
  );
  assert.match(statements[1], /tool_call_receipts_catalog_recovery_post_plan_hash_idx/u);
  assert.match(
    statements[1],
    /workspace_id,\s*project_id,\s*actor_id,\s*\(metadata ->> 'postPlanHash'\),\s*started_at desc,\s*id asc/su
  );
  for (const statement of statements) {
    assert.match(statement, /where tool_name = 'hub\.reconcile_tool_catalog'/u);
    assert.match(statement, /and status = 'planned'/u);
    assert.match(statement, /\(metadata ->> 'operation'\) = 'tool_catalog_reconcile'/u);
    assert.match(statement, /\(metadata ->> 'phase'\) = 'attempt'/u);
  }
});

test("session-agnostic receipt replay keeps exact project and global ordered indexes", () => {
  const migration = readFileSync(
    join(
      repoRoot,
      "supabase",
      "migrations",
      "20260831020000_receipt_idempotency_replay_lookup_index.sql"
    ),
    "utf8"
  );
  const statements = splitMigrationStatements(migration);

  assert.equal(statements.length, 2);
  assert.match(statements[0], /tool_call_receipts_project_idempotency_replay_idx/u);
  assert.match(
    statements[0],
    /workspace_id,\s*project_id,\s*actor_id,\s*idempotency_key,\s*started_at desc,\s*id asc/su
  );
  assert.match(statements[0], /where project_id is not null\s+and idempotency_key is not null/su);
  assert.match(statements[1], /tool_call_receipts_global_idempotency_replay_idx/u);
  assert.match(
    statements[1],
    /workspace_id,\s*actor_id,\s*idempotency_key,\s*started_at desc,\s*id asc/su
  );
  assert.match(statements[1], /where project_id is null\s+and idempotency_key is not null/su);
  for (const statement of statements) assert.doesNotMatch(statement, /create unique index/u);
});

test("bench compaction parity migration stays one linked-transport statement", () => {
  const migration = readFileSync(
    join(
      repoRoot,
      "supabase",
      "migrations",
      "20260830120000_bench_compaction_ts_parity.sql"
    ),
    "utf8"
  );
  const statements = splitMigrationStatements(migration);

  assert.equal(statements.length, 1);
  assert.match(statements[0], /\bdo \$migration\$\s+begin\b/iu);
  assert.match(statements[0], /\bend;\s*\$migration\$$/iu);
});

// The entrypoint check compared argv[1] to this module's path as plain strings. Node resolves the
// module through symlinks and leaves argv[1] alone, so a checkout reached through a symlinked path
// made the comparison false and the guard exited 0 without checking anything.
test("check-migration-content-drift.mjs still runs when the checkout is reached through a symlinked path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "migration-content-drift-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "scripts-link");
  try {
    symlinkSync(import.meta.dirname, link, "dir");
  } catch (error) {
    if (process.platform === "win32") return t.skip(`cannot create a directory symlink here: ${error.code}`);
    throw error;
  }
  // No credentials in the environment: the guard refuses before any request is made.
  const result = spawnSync(process.execPath, [join(link, "check-migration-content-drift.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" }
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
  assert.equal(result.stdout, "");
});
