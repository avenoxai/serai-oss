// Independent execution tests. Each chain owns a fresh real PostgreSQL engine;
// no database mocks, hosted reads, migration repair or production state.
// Run: node --test scripts/check-effective-schema.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEffectiveSchemaArgs, runEffectiveMigrationChain } from "./check-effective-schema.mjs";
import { sha256 } from "./migration-evidence.mjs";
import { verifySeraiEffectiveSchema } from "./effective-schema-checks.mjs";
import { projectionFixtureSchema, projectionMigration, projectionMigrationName } from "../packages/core/test/fixtures/resource-version-head-projection.mjs";

const BOOTSTRAP = readFileSync(new URL("./fixtures/effective-schema-platform.sql", import.meta.url), "utf8");
const SCRIPT = fileURLToPath(new URL("./check-effective-schema.mjs", import.meta.url));
const OWNER = "10000000-0000-4000-8000-000000000001";
const OTHER_OWNER = "10000000-0000-4000-8000-000000000002";

function migration(index, sql) {
  const version = String(20261009000000n + BigInt(index));
  return { version, file: version + "_assurance_fixture.sql", sql, sha256: sha256(sql) };
}

function run(records, options = {}) {
  return runEffectiveMigrationChain({ records, bootstrapSql: BOOTSTRAP, ...options });
}

function proof(name, callback) {
  return async (context) => {
    await callback(context);
    return { checks: [{ name, status: "passed", assertions: 1 }], failures: [] };
  };
}

function assertPassed(report) {
  assert.equal(report.completeChain, true, JSON.stringify(report.failures));
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.deepEqual(report.failures, []);
}

function expectedObjects(report, keys) {
  assertPassed(report);
  return {
    objects: Object.fromEntries(keys.map((key) => {
      assert.ok(Object.hasOwn(report.catalog, key), "missing baseline object: " + key);
      return [key, report.catalog[key]];
    }))
  };
}

function assertProvenance(report, object, source, change = "replace") {
  assert.deepEqual(report.provenance[object], {
    version: source.version, file: source.file, sha256: source.sha256, change
  });
}

function assertObjectFailure(report, object, source, change = "replace") {
  assert.equal(report.completeChain, true);
  assert.equal(report.ok, false);
  const failure = report.failures.find((entry) => entry.object === object);
  assert.ok(failure, JSON.stringify(report.failures));
  assert.deepEqual(failure.responsibleMigration, {
    version: source.version, file: source.file, sha256: source.sha256, change
  });
  return failure;
}

async function expectSqlstate(db, sql, code) {
  await db.transaction(async (tx) => {
    await tx.exec("savepoint expected_failure");
    let error;
    try { await tx.query(sql); } catch (caught) { error = caught; }
    await tx.exec("rollback to savepoint expected_failure; release savepoint expected_failure");
    assert.equal(error?.code, code, "expected " + code + ", got " + (error?.message ?? "successful SQL"));
  });
}

async function authenticatedRows(db) {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [OWNER]);
    await tx.exec("set local role authenticated");
    return (await tx.query("select id from public.assurance_rows order by id")).rows.map((row) => row.id);
  });
}

const RLS_SETUP = [
  "create table public.assurance_rows(id integer primary key, owner_id uuid not null, payload text);",
  "alter table public.assurance_rows enable row level security;",
  "create policy owned_rows on public.assurance_rows for select to authenticated using (owner_id = auth.uid());",
  "insert into public.assurance_rows values (1, '" + OWNER + "', 'mine'), (2, '" + OTHER_OWNER + "', 'other');"
].join("\n");

const RESTRICTED_FUNCTION = [
  "create function public.assurance_rpc() returns integer language sql security definer set search_path = '' as $$select 11$$;",
  "revoke execute on function public.assurance_rpc() from public, anon, authenticated;",
  "grant execute on function public.assurance_rpc() to service_role;"
].join("\n");

const PROJECTION = { version: projectionMigrationName.slice(0, 14), file: projectionMigrationName,
  sql: projectionMigration, sha256: sha256(projectionMigration) };
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const verify = (context) => verifySeraiEffectiveSchema(context, REPO_ROOT);
const runProjection = (later = [], options = {}) => runEffectiveMigrationChain({
  records: [PROJECTION, ...later], bootstrapSql: projectionFixtureSchema, ...options
});
const projectionChange = (index, sql) => {
  const version = String(BigInt(PROJECTION.version) + BigInt(index));
  return { version, file: version + "_projection_drift.sql", sql, sha256: sha256(sql) };
};

test("captures every object family and security inventory in a newly created unknown schema", async () => {
  const first = migration(1, `
    create schema "future private";
    create type "future private".state as enum ('ready', 'done');
    create table "future private".heads(id integer primary key, state "future private".state,
      payload text constraint heads_payload check (payload <> ''));
    alter table "future private".heads enable row level security;
    create policy read_heads on "future private".heads for select to authenticated using (true);
    create function "future private".sync() returns trigger language plpgsql security definer
      set search_path = '' as $$begin return new; end$$;
    revoke all on function "future private".sync() from public, anon, authenticated, service_role;
    create trigger sync_heads before insert on "future private".heads
      for each row execute function "future private".sync();
  `);
  const baseline = await run([first]);
  assertPassed(baseline);
  for (const key of ["schema:future private", "enum:future private.state", "relation:future private.heads",
    "column:future private.heads.payload", "constraint:future private.heads.heads_payload",
    "index:future private.heads_pkey", "policy:future private.heads.read_heads",
    "trigger:future private.heads.sync_heads", "function:future private.sync()",
    "privilege:function:future private.sync()", "privilege:table:future private.heads",
    "privilege:column-reference:future private.heads"]) {
    assert.ok(baseline.catalog[key], "missing unknown-schema object: " + key);
    assertProvenance(baseline, key, first, "create");
  }
  const drift = migration(2, `
    alter table "future private".heads disable row level security;
    grant truncate on "future private".heads to authenticated;
    grant references(payload) on "future private".heads to authenticated;
    grant execute on function "future private".sync() to authenticated;
  `);
  const report = await run([first, drift], { verify });
  assert.notEqual(report.catalogDigest, baseline.catalogDigest);
  assert.ok(report.appliedMigrations[1].changedObjects > 0);
  for (const object of ["relation:future private.heads", "privilege:function:future private.sync()",
    "privilege:table:future private.heads", "privilege:column-reference:future private.heads"]) {
    assertObjectFailure(report, object, drift);
  }
  const drop = migration(3, 'drop schema "future private" cascade;');
  const dropped = await run([first, drift, drop], {
    contract: expectedObjects(baseline, ["schema:future private", "function:future private.sync()"])
  });
  assertObjectFailure(dropped, "schema:future private", drop, "drop");
  assertObjectFailure(dropped, "function:future private.sync()", drop, "drop");
});

test("the real private projection has captured RLS and SELECT-only, trigger-only assurance", async () => {
  const report = await runProjection([], { verify });
  assert.equal(report.completeChain, true, JSON.stringify(report.failures));
  assert.equal(report.catalog["relation:serai_projection.resource_version_heads"]?.rls, true);
  assert.equal(report.catalog["function:serai_projection.sync_resource_version_heads()"]?.securityDefiner, true);
  for (const name of ["private-definer-acl", "projection-pointer-contract"]) {
    assert.equal(report.checks.find((row) => row.name === name)?.status, "passed", JSON.stringify(report.failures));
  }
  assertProvenance(report, "privilege:function:serai_projection.sync_resource_version_heads()", PROJECTION, "create");
  assertProvenance(report, "privilege:table-access:serai_projection.resource_version_heads", PROJECTION, "create");
});

test("a later private-projection RLS disable is detected and attributed without an exact snapshot", async () => {
  const drift = projectionChange(1, "alter table serai_projection.resource_version_heads disable row level security;");
  const report = await runProjection([drift], { verify });
  assertObjectFailure(report, "relation:serai_projection.resource_version_heads", drift);
});

test("private-projection writes and trigger EXECUTE grants violate the reviewed contracts", async () => {
  for (const [sql, object] of [
    ["grant insert, update, delete, truncate, trigger, references on serai_projection.resource_version_heads to authenticated, service_role;",
      "privilege:table-access:serai_projection.resource_version_heads"],
    ["grant update(id) on serai_projection.resource_version_heads to service_role;",
      "privilege:table-access:serai_projection.resource_version_heads"],
    ["grant execute on function serai_projection.sync_resource_version_heads() to authenticated, service_role;",
      "privilege:function:serai_projection.sync_resource_version_heads()"],
    ["create role projection_writer; grant update(id) on serai_projection.resource_version_heads to projection_writer; grant projection_writer to service_role with inherit false, set true;",
      "privilege:table-access:serai_projection.resource_version_heads"],
    ["create role projection_executor; grant execute on function serai_projection.sync_resource_version_heads() to projection_executor; grant projection_executor to service_role with inherit false, set true;",
      "privilege:function:serai_projection.sync_resource_version_heads()"]
  ]) {
    const drift = projectionChange(1, sql);
    const report = await runProjection([drift], { verify });
    assertObjectFailure(report, object, drift);
  }
});

test("replacing the private definer body changes the digest and binds the exact contract to the later migration", async () => {
  const baseline = await runProjection();
  const key = "function:serai_projection.sync_resource_version_heads()";
  const contract = expectedObjects(baseline, [key]);
  const drift = projectionChange(1, `create or replace function serai_projection.sync_resource_version_heads()
    returns trigger language plpgsql security definer set search_path = '' as $$begin return null; end$$;`);
  const report = await runProjection([drift], { contract });
  assert.notEqual(report.catalogDigest, baseline.catalogDigest);
  assert.ok(report.appliedMigrations[1].changedObjects > 0);
  assertObjectFailure(report, key, drift);
});

test("projection contracts refuse lost read grants, widened policies and a removed or downgraded definer", async () => {
  for (const [sql, object, change = "replace"] of [
    ["revoke select on serai_projection.resource_version_heads from authenticated;",
      "privilege:table-access:serai_projection.resource_version_heads"],
    ["grant select on serai_projection.resource_version_heads to anon;",
      "privilege:table-access:serai_projection.resource_version_heads"],
    ['create policy all_heads on serai_projection.resource_version_heads for select to authenticated using (true);',
      "policy:serai_projection.resource_version_heads.all_heads", "create"],
    ["alter function serai_projection.sync_resource_version_heads() security invoker;",
      "function:serai_projection.sync_resource_version_heads()"],
    ["alter function serai_projection.sync_resource_version_heads() set search_path = public;",
      "function:serai_projection.sync_resource_version_heads()"],
    ["drop function serai_projection.sync_resource_version_heads() cascade;",
      "function:serai_projection.sync_resource_version_heads()", "drop"]
  ]) {
    const drift = projectionChange(1, sql);
    const report = await runProjection([drift], { verify });
    assertObjectFailure(report, object, drift, change);
  }
});

test("the default projection predicate contract rejects same-name authorization drift and attributes it", async () => {
  const key = "policy:serai_projection.resource_version_heads.read authorized resource version heads";
  const baseline = await runProjection([], { verify });
  assert.equal(baseline.failures.some((row) => row.object === key), false, JSON.stringify(baseline.failures));
  for (const sql of [
    'alter policy "read authorized resource version heads" on serai_projection.resource_version_heads using (true);',
    'alter policy "read authorized resource version heads" on serai_projection.resource_version_heads to public;',
    `drop policy "read authorized resource version heads" on serai_projection.resource_version_heads;
      create policy "read authorized resource version heads" on serai_projection.resource_version_heads for all to authenticated
      using (authz.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id));`,
    `create function public.can_read_resource_version(uuid, text, uuid, uuid) returns boolean language sql as $$select true$$;
      alter policy "read authorized resource version heads" on serai_projection.resource_version_heads
      using (public.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id));`
  ]) {
    const drift = projectionChange(1, sql);
    const report = await runProjection([drift], { verify });
    const failure = assertObjectFailure(report, key, drift);
    assert.equal(failure.check, "critical-catalog-intent");
    assert.equal(failure.reason, "changed");
  }
});

test("predicate intent checks discover arbitrary schemas and distinguish same-name public policies", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-policy-intent-"));
  mkdirSync(join(directory, "scripts"));
  writeFileSync(join(directory, "scripts/catalog-intent.json"), JSON.stringify({
    policies: [{ schema: "future private", table: "heads", policy: "read heads", expected: {
      roles: ["authenticated"], cmd: "SELECT", qual: "(owner_id = auth.uid())", with_check: null
    } }], triggers: []
  }));
  const check = (context) => verifySeraiEffectiveSchema(context, directory);
  const first = migration(1, `
    create schema "future private";
    create table "future private".heads(owner_id uuid);
    alter table "future private".heads enable row level security;
    create policy "read heads" on "future private".heads for select to authenticated using (owner_id = auth.uid());
    create table public.heads(owner_id uuid);
    alter table public.heads enable row level security;
    create policy "read heads" on public.heads for select to authenticated using (owner_id = auth.uid());
  `);
  const key = "policy:future private.heads.read heads";
  try {
    const baseline = await run([first], { verify: check });
    assert.equal(baseline.failures.some((row) => row.check === "critical-catalog-intent" && row.object === key), false, JSON.stringify(baseline.failures));
    const drift = migration(2, 'alter policy "read heads" on "future private".heads using (true);');
    const report = await run([first, drift], { verify: check });
    const failure = assertObjectFailure(report, key, drift);
    assert.equal(failure.check, "critical-catalog-intent");
    assert.equal(failure.reason, "changed");
    const drop = migration(3, 'drop policy "read heads" on "future private".heads;');
    const absent = await run([first, drift, drop], { verify: check });
    assert.equal(assertObjectFailure(absent, key, drop, "drop").reason, "missing");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [label, roles] of [
  ["added", 'authenticated, "Authenticated"'], ["replaced", '"Authenticated"']
]) test(`projection policy rejects ${label} case-sensitive role with altering migration attribution`, async () => {
  const key = "policy:serai_projection.resource_version_heads.read authorized resource version heads";
  const createRole = projectionChange(1, 'create role "Authenticated" nologin;');
  const baseline = await runProjection([createRole], { verify });
  assert.equal(baseline.failures.some((row) => row.check === "critical-catalog-intent" && row.object === key), false);
  const drift = projectionChange(2, `alter policy "read authorized resource version heads"
    on serai_projection.resource_version_heads to ${roles};`);
  const report = await runProjection([createRole, drift], { verify });
  assert.deepEqual(report.catalog[key].roles, label === "added" ? ["Authenticated", "authenticated"] : ["Authenticated"]);
  const failure = assertObjectFailure(report, key, drift);
  assert.equal(failure.check, "critical-catalog-intent");
  assert.equal(failure.reason, "changed");
  assert.deepEqual(failure.expected.roles, ["authenticated"]);
  assert.deepEqual(failure.actual.roles, report.catalog[key].roles);
});

test("same-named policies in a new private schema cannot satisfy public critical intent", async () => {
  const first = migration(1, `
    create schema future_private;
    create table future_private.tool_call_receipts(workspace_id uuid);
    alter table future_private.tool_call_receipts enable row level security;
    create function public.can_read_workspace(uuid) returns boolean language sql as $$select true$$;
    create policy "read receipts" on future_private.tool_call_receipts for select
      using (public.can_read_workspace(workspace_id));
  `);
  const report = await run([first], { verify });
  assert.ok(report.catalog['policy:future_private.tool_call_receipts.read receipts']);
  assert.ok(report.failures.some((row) => row.check === "critical-catalog-intent" &&
    row.object === "policy:public.tool_call_receipts.read receipts" && row.reason === "missing"));
});

async function canCallRpc(db) {
  return (await db.query("select has_function_privilege('authenticated', 'public.assurance_rpc()', 'EXECUTE') as allowed")).rows[0].allowed;
}

test("executes the final function replacement and binds its actual body to the later migration", async () => {
  const first = migration(1, "create function public.assurance_value() returns integer language sql as $$select 7$$;");
  const replacement = migration(2, "create or replace function public.assurance_value() returns integer language sql as $$select 19$$;");
  const report = await run([first, replacement], {
    verify: proof("final executable function", async ({ db }) => {
      assert.equal((await db.query("select public.assurance_value() as value")).rows[0].value, 19);
    })
  });
  assertPassed(report);
  assert.equal(report.catalog["function:public.assurance_value()"].body.trim(), "select 19");
  assertProvenance(report, "function:public.assurance_value()", replacement);
  assert.equal(report.evidenceClass, "disposable-postgres-effective-chain");
  assert.equal(report.engine.connections, 1);
  assert.equal(report.bootstrap.sha256, sha256(BOOTSTRAP));
  assert.ok(report.coverageGaps.some((gap) => /not observation of a hosted database/u.test(gap)));
  assert.ok(report.coverageGaps.some((gap) => /concurrent-session/u.test(gap)));
  assert.equal(report.checks.some((check) => check.name === "effective-object-contract"), false);
  assert.equal(report.checks.find((check) => check.name === "migration-chain-execution").assertions, 2);
});

test("a safe older definition does not satisfy an exact contract after replacement", async () => {
  const first = migration(1, "create function public.assurance_value() returns integer language sql as $$select 7$$;");
  const baseline = await run([first], {
    verify: proof("reviewed behavior", async ({ db }) => {
      assert.equal((await db.query("select public.assurance_value() as value")).rows[0].value, 7);
    })
  });
  const replacement = migration(2, "create or replace function public.assurance_value() returns integer language sql as $$select 19$$;");
  const report = await run([first, replacement], {
    contract: expectedObjects(baseline, ["function:public.assurance_value()"])
  });
  assertObjectFailure(report, "function:public.assurance_value()", replacement);
});

test("a later dropped CHECK permits a previously rejected write and retains drop provenance", async () => {
  const first = migration(1, "create table public.assurance_checked(value integer constraint assurance_positive check (value > 0));");
  const key = "constraint:public.assurance_checked.assurance_positive";
  const baseline = await run([first], {
    verify: proof("positive CHECK enforcement", ({ db }) => expectSqlstate(db, "insert into public.assurance_checked values (-1)", "23514"))
  });
  const drop = migration(2, "alter table public.assurance_checked drop constraint assurance_positive;");
  const unrelated = migration(3, "create table public.assurance_unrelated(value integer);");
  const report = await run([first, drop, unrelated], {
    contract: expectedObjects(baseline, [key]),
    verify: proof("dropped CHECK no longer enforces", async ({ db }) => {
      await db.query("insert into public.assurance_checked values (-1)");
      assert.equal((await db.query("select value from public.assurance_checked")).rows[0].value, -1);
    })
  });
  assert.equal(report.catalog[key], undefined);
  assertProvenance(report, key, drop, "drop");
  assert.equal(assertObjectFailure(report, key, drop, "drop").reason, "required object absent");
  const { attributeProbeFailure } = await import("./effective-schema-checks.mjs");
  const error = Object.assign(new Error("negative value was accepted"), {
    assuranceStep: "positive CHECK rejection", assuranceObjects: [key]
  });
  const attributed = attributeProbeFailure(error, report.catalog, report.provenance);
  assert.equal(attributed.responsibleMigration.file, drop.file);
  assert.equal(attributed.dependencyEvidence[0].present, false);
  assert.equal(attributed.dependencyEvidence[0].object, key);
  assert.equal(attributed.attribution, "last-effective-change-among-probe-dependencies");
});

test("NOT VALID is distinct from enforcement of a CHECK on new rows", async () => {
  const first = migration(1, [
    "create table public.assurance_checked(value integer);",
    "insert into public.assurance_checked values (-1);",
    "alter table public.assurance_checked add constraint assurance_positive check (value > 0) not valid;"
  ].join("\n"));
  const report = await run([first], {
    verify: proof("new-row enforcement with historical invalid row", async ({ db }) => {
      assert.equal((await db.query("select value from public.assurance_checked")).rows[0].value, -1);
      await expectSqlstate(db, "insert into public.assurance_checked values (-2)", "23514");
    })
  });
  assertPassed(report);
  assert.equal(report.catalog["constraint:public.assurance_checked.assurance_positive"].validated, false);
});

test("disabling RLS changes the effective contract and actual authenticated visibility", async () => {
  const first = migration(1, RLS_SETUP);
  const baseline = await run([first], {
    verify: proof("scoped rows", async ({ db }) => assert.deepEqual(await authenticatedRows(db), [1]))
  });
  const disable = migration(2, "alter table public.assurance_rows disable row level security;");
  const report = await run([first, disable], {
    contract: expectedObjects(baseline, ["relation:public.assurance_rows"]),
    verify: proof("disabled RLS exposes both rows", async ({ db }) => assert.deepEqual(await authenticatedRows(db), [1, 2]))
  });
  assertObjectFailure(report, "relation:public.assurance_rows", disable);
  assert.equal(report.catalog["relation:public.assurance_rows"].rls, false);
});

test("an extra permissive policy fails the closed policy set even when the original policy remains", async () => {
  const first = migration(1, RLS_SETUP);
  const addition = migration(2, "create policy all_rows on public.assurance_rows for select to authenticated using (true);");
  const report = await run([first, addition], {
    contract: { policySets: { "public.assurance_rows": ["owned_rows"] } },
    verify: proof("extra permissive policy widens rows", async ({ db }) => assert.deepEqual(await authenticatedRows(db), [1, 2]))
  });
  assert.ok(report.catalog["policy:public.assurance_rows.owned_rows"]);
  assert.equal(report.catalog["policy:public.assurance_rows.all_rows"].permissive, true);
  assertObjectFailure(report, "policy:public.assurance_rows.all_rows", addition, "create");
});

test("replacing a same-name policy is checked against its effective predicate", async () => {
  const first = migration(1, RLS_SETUP);
  const baseline = await run([first]);
  const replacement = migration(2, [
    "drop policy owned_rows on public.assurance_rows;",
    "create policy owned_rows on public.assurance_rows for select to authenticated using (true);"
  ].join("\n"));
  const key = "policy:public.assurance_rows.owned_rows";
  const report = await run([first, replacement], {
    contract: { ...expectedObjects(baseline, [key]), policySets: { "public.assurance_rows": ["owned_rows"] } },
    verify: proof("replacement predicate", async ({ db }) => assert.deepEqual(await authenticatedRows(db), [1, 2]))
  });
  assertObjectFailure(report, key, replacement);
  assert.equal(report.failures.filter((failure) => failure.check === "effective-policy-set").length, 0);
});

test("a later function EXECUTE grant changes both direct and effective privilege evidence", async () => {
  const first = migration(1, RESTRICTED_FUNCTION);
  const baseline = await run([first], {
    verify: proof("restricted RPC", async ({ db }) => assert.equal(await canCallRpc(db), false))
  });
  const grant = migration(2, "grant execute on function public.assurance_rpc() to authenticated;");
  const report = await run([first, grant], {
    contract: expectedObjects(baseline, ["function:public.assurance_rpc()"]),
    verify: proof("new RPC exposure", async ({ db }) => assert.equal(await canCallRpc(db), true))
  });
  assertObjectFailure(report, "function:public.assurance_rpc()", grant);
  assertProvenance(report, "privilege:function:public.assurance_rpc()", grant);
  assert.ok(report.catalog["privilege:function:public.assurance_rpc()"].effective_execute.includes("authenticated"));
});

test("drop and recreate resets function ACLs even when the function body is unchanged", async () => {
  const first = migration(1, RESTRICTED_FUNCTION);
  const baseline = await run([first]);
  const recreate = migration(2, [
    "drop function public.assurance_rpc();",
    "create function public.assurance_rpc() returns integer language sql security definer set search_path = '' as $$select 11$$;"
  ].join("\n"));
  const key = "function:public.assurance_rpc()";
  const report = await run([first, recreate], {
    contract: expectedObjects(baseline, [key]),
    verify: proof("default grant returns on recreate", async ({ db }) => assert.equal(await canCallRpc(db), true))
  });
  assert.equal(report.catalog[key].body, baseline.catalog[key].body);
  assertObjectFailure(report, key, recreate);
});

test("a column-only grant is captured when the table ACL and table UPDATE privilege stay unchanged", async () => {
  const first = migration(1, [
    "create table public.assurance_column(id integer primary key, payload text);",
    "insert into public.assurance_column values (1, 'before');",
    "revoke update on public.assurance_column from service_role;",
    "revoke references on public.assurance_column from public, anon, authenticated;"
  ].join("\n"));
  const baseline = await run([first]);
  const key = "column:public.assurance_column.payload";
  const grant = migration(2, [
    "grant update(payload) on public.assurance_column to service_role;",
    "grant references(payload) on public.assurance_column to authenticated;"
  ].join("\n"));
  let referenceViolations;
  const report = await run([first, grant], {
    contract: expectedObjects(baseline, [key]),
    verify: proof("column UPDATE authorizes a real write", async ({ db }) => {
      const row = (await db.query([
        "select has_table_privilege('service_role', 'public.assurance_column', 'UPDATE') as table_update,",
        "has_column_privilege('service_role', 'public.assurance_column', 'payload', 'UPDATE') as column_update,",
        "has_table_privilege('authenticated', 'public.assurance_column', 'REFERENCES') as table_references,",
        "has_column_privilege('authenticated', 'public.assurance_column', 'payload', 'REFERENCES') as column_references"
      ].join(" "))).rows[0];
      assert.equal(row.table_update, false);
      assert.equal(row.column_update, true);
      assert.equal(row.table_references, false);
      assert.equal(row.column_references, true);
      await db.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        assert.equal((await tx.query("update public.assurance_column set payload='after' where id=1 returning payload")).rows[0].payload, "after");
      });
      const { COLUMN_REFERENCE_SQL } = await import("./effective-schema-catalog.mjs");
      const { classifyColumnReferenceGrants } = await import("./effective-schema-checks.mjs");
      referenceViolations = classifyColumnReferenceGrants((await db.query(COLUMN_REFERENCE_SQL)).rows);
    })
  });
  assert.deepEqual(report.catalog["relation:public.assurance_column"], baseline.catalog["relation:public.assurance_column"]);
  assertObjectFailure(report, key, grant);
  const referenceKey = "privilege:column-reference:public.assurance_column";
  assert.ok(referenceViolations.some((violation) => violation.object === referenceKey));
  assertProvenance(report, referenceKey, grant);

  const indirect = migration(3, [
    "create role assurance_reference_helper nologin;",
    "grant references(payload) on public.assurance_column to assurance_reference_helper;",
    "grant assurance_reference_helper to authenticated with inherit false, set true;"
  ].join("\n"));
  let indirectViolations;
  const indirectReport = await run([first, indirect], {
    contract: expectedObjects(baseline, [key]),
    verify: proof("non-inheriting SET ROLE still reaches column REFERENCES", async ({ db }) => {
      assert.equal((await db.query("select has_any_column_privilege('authenticated', 'public.assurance_column', 'REFERENCES') as allowed")).rows[0].allowed, false);
      await db.transaction(async (tx) => {
        await tx.exec("set local session authorization authenticated");
        await tx.exec("set local role assurance_reference_helper");
        assert.equal((await tx.query("select has_column_privilege(current_user, 'public.assurance_column', 'payload', 'REFERENCES') as allowed")).rows[0].allowed, true);
      });
      const { COLUMN_REFERENCE_SQL } = await import("./effective-schema-catalog.mjs");
      const { classifyColumnReferenceGrants } = await import("./effective-schema-checks.mjs");
      indirectViolations = classifyColumnReferenceGrants((await db.query(COLUMN_REFERENCE_SQL)).rows);
    })
  });
  assertObjectFailure(indirectReport, key, indirect);
  assert.ok(indirectViolations.some((violation) => violation.object === referenceKey));
  assertProvenance(indirectReport, referenceKey, indirect);
});

test("the new edge in a multi-hop BYPASSRLS path is retained and attributed to its granting migration", async () => {
  const first = migration(1, [
    "create role assurance_authority nologin bypassrls;",
    "create role assurance_bridge nologin;",
    "grant assurance_authority to assurance_bridge;",
    "create table public.assurance_denied(id integer);",
    "alter table public.assurance_denied enable row level security;",
    "grant select on public.assurance_denied to assurance_authority;",
    "insert into public.assurance_denied values (1);"
  ].join("\n"));
  const grant = migration(2, "grant assurance_bridge to authenticated;");
  const report = await run([first, grant], {
    verify: proof("SET ROLE traverses the granted path", async ({ db }) => {
      assert.equal((await db.query("select pg_has_role('authenticated', 'assurance_authority', 'MEMBER') as member")).rows[0].member, true);
      await db.transaction(async (tx) => {
        await tx.exec("set local session authorization authenticated");
        assert.equal((await tx.query("select count(*)::integer as count from public.assurance_denied")).rows[0].count, 0);
        await tx.exec("set local role assurance_authority");
        assert.equal((await tx.query("select count(*)::integer as count from public.assurance_denied")).rows[0].count, 1);
      });
    })
  });
  assertPassed(report);
  const key = Object.keys(report.catalog).find((object) => {
    const row = report.catalog[object];
    return row.kind === "role-membership" && row.role === "assurance_bridge" && row.member === "authenticated";
  });
  assert.ok(key);
  assertProvenance(report, key, grant, "create");
  assert.equal(report.catalog["role:assurance_authority"].bypassRls, true);
  const { classifyUntrustedRoleAuthority } = await import("./effective-schema-checks.mjs");
  const violations = classifyUntrustedRoleAuthority(report.catalog, report.provenance);
  const violation = violations.find((entry) => entry.object === "role:assurance_authority");
  assert.ok(violation, JSON.stringify(violations));
  assert.equal(violation.responsibleMigration.file, grant.file);
  assert.equal(violation.responsibleMigration.sha256, grant.sha256);
});

test("disabling a trigger changes executable enforcement although its function remains", async () => {
  const first = migration(1, [
    "create table public.assurance_immutable(value integer);",
    "insert into public.assurance_immutable values (1);",
    "create function public.assurance_worm() returns trigger language plpgsql as $$begin raise exception 'immutable fixture' using errcode='23514'; end$$;",
    "create trigger assurance_worm before update on public.assurance_immutable for each row execute function public.assurance_worm();"
  ].join("\n"));
  const baseline = await run([first], {
    verify: proof("trigger rejects UPDATE", ({ db }) => expectSqlstate(db, "update public.assurance_immutable set value=2", "23514"))
  });
  const disable = migration(2, "alter table public.assurance_immutable disable trigger assurance_worm;");
  const key = "trigger:public.assurance_immutable.assurance_worm";
  const report = await run([first, disable], {
    contract: expectedObjects(baseline, [key]),
    verify: proof("disabled trigger permits UPDATE", async ({ db }) => {
      assert.equal((await db.query("update public.assurance_immutable set value=2 returning value")).rows[0].value, 2);
    })
  });
  assert.deepEqual(report.catalog["function:public.assurance_worm()"], baseline.catalog["function:public.assurance_worm()"]);
  assertObjectFailure(report, key, disable);
});

test("an ordinary SQL failure preserves its transaction boundary and stops before later files", async () => {
  const first = migration(1, "create table public.assurance_before_failure(value integer);");
  const failing = migration(2, [
    "create table public.assurance_rolled_back(value integer);",
    "insert into public.assurance_before_failure values (1);",
    "select 1/0;"
  ].join("\n"));
  const later = migration(3, "create table public.assurance_must_not_run(value integer);");
  const progress = [];
  let verificationCalled = false;
  const report = await run([first, failing, later], {
    onProgress: (entry) => progress.push(entry.file),
    verify: async () => { verificationCalled = true; return { checks: [], failures: [] }; }
  });
  assert.equal(report.ok, false);
  assert.equal(report.completeChain, false);
  assert.deepEqual(report.appliedMigrations.map((entry) => entry.file), [first.file]);
  assert.deepEqual(progress, [first.file]);
  assert.equal(verificationCalled, false);
  assert.ok(report.catalog["relation:public.assurance_before_failure"]);
  assert.equal(report.catalog["relation:public.assurance_rolled_back"], undefined);
  assert.equal(report.catalog["relation:public.assurance_must_not_run"], undefined);
  assert.equal(report.failures[0].check, "migration-execution");
  assert.equal(report.failures[0].code, "22012");
  assert.equal(report.failures[0].transactionBoundary, "preserved");
  assert.equal(report.failures[0].rollback, "verified-to-boundary");
  assert.equal(report.failures[0].survivingCatalogChanges, 0);
  assert.equal(report.failures[0].catalogScope, "actual-post-failure");
  assert.deepEqual(report.failures[0].responsibleMigration, {
    version: failing.version, file: failing.file, sha256: failing.sha256
  });
});

test("COMMIT followed by a SQL error reports the failed migration's surviving schema changes", async () => {
  const first = migration(1, "create table public.assurance_before_escape(value integer);");
  const escaped = migration(2, [
    "create table public.assurance_escaped(value integer);",
    "insert into public.assurance_escaped values (41);",
    "commit;",
    "select 1/0;"
  ].join("\n"));
  const later = migration(3, "create table public.assurance_after_escape(value integer);");
  let verificationCalled = false;
  const report = await run([first, escaped, later], {
    verify: async () => { verificationCalled = true; return { checks: [], failures: [] }; }
  });
  assert.equal(report.ok, false);
  assert.equal(report.completeChain, false);
  assert.deepEqual(report.appliedMigrations.map((entry) => entry.file), [first.file]);
  assert.equal(verificationCalled, false);
  assert.ok(report.catalog["relation:public.assurance_escaped"]);
  assert.equal(report.catalog["relation:public.assurance_after_escape"], undefined);
  assertProvenance(report, "relation:public.assurance_escaped", escaped, "create");
  const failure = report.failures.find((entry) => entry.check === "migration-execution");
  assert.equal(failure.code, "22012");
  assert.equal(failure.transactionBoundary, "lost");
  assert.equal(failure.rollback, "not-established");
  assert.equal(failure.catalogScope, "actual-post-failure");
  assert.ok(failure.survivingCatalogChanges > 0);
  assert.deepEqual(failure.responsibleMigration, {
    version: escaped.version, file: escaped.file, sha256: escaped.sha256
  });
});

test("a data-only COMMIT escape cannot claim rollback when the captured catalog is unchanged", async () => {
  const first = migration(1, "create table public.assurance_data_escape(value integer);");
  const baseline = await run([first]);
  assertPassed(baseline);
  const escaped = migration(2, [
    "insert into public.assurance_data_escape values (41);",
    "commit;",
    "select 1/0;"
  ].join("\n"));
  const report = await run([first, escaped]);
  assert.equal(report.ok, false);
  assert.equal(report.completeChain, false);
  assert.deepEqual(report.appliedMigrations.map((entry) => entry.file), [first.file]);
  assert.deepEqual(report.catalog, baseline.catalog);
  assert.equal(report.catalogDigest, baseline.catalogDigest);
  assertProvenance(report, "relation:public.assurance_data_escape", first, "create");
  const failure = report.failures.find((entry) => entry.check === "migration-execution");
  assert.equal(failure.code, "22012");
  assert.equal(failure.transactionBoundary, "lost");
  assert.equal(failure.rollback, "not-established");
  assert.equal(failure.survivingCatalogChanges, 0);
  assert.equal(failure.catalogScope, "actual-post-failure");
  assert.ok(report.coverageGaps.some((gap) => gap.includes(escaped.file) && /committed dml/iu.test(gap)));
});

test("otherwise successful SQL that COMMITs its transaction fails the boundary check", async () => {
  const first = migration(1, "create table public.assurance_before_commit(value integer);");
  const escaped = migration(2, [
    "create table public.assurance_successful_commit(value integer);",
    "commit;",
    "select 41;"
  ].join("\n"));
  const later = migration(3, "create table public.assurance_after_commit(value integer);");
  const report = await run([first, escaped, later]);
  assert.equal(report.ok, false);
  assert.equal(report.completeChain, false);
  assert.deepEqual(report.appliedMigrations.map((entry) => entry.file), [first.file]);
  assert.ok(report.catalog["relation:public.assurance_successful_commit"]);
  assert.equal(report.catalog["relation:public.assurance_after_commit"], undefined);
  assertProvenance(report, "relation:public.assurance_successful_commit", escaped, "create");
  const failure = report.failures.find((entry) => entry.check === "migration-execution");
  assert.equal(failure.code, "25P01");
  assert.equal(failure.transactionBoundary, "lost");
  assert.equal(failure.rollback, "not-established");
  assert.equal(failure.catalogScope, "actual-post-failure");
  assert.ok(failure.survivingCatalogChanges > 0);
  assert.equal(failure.responsibleMigration.file, escaped.file);
});

test("a verification SQL failure cannot turn a completed chain into a green assurance result", async () => {
  const first = migration(1, "create table public.assurance_complete(value integer);");
  const report = await run([first], {
    verify: proof("unavailable probe", ({ db }) => db.query("select * from public.assurance_missing"))
  });
  assert.equal(report.completeChain, true);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((entry) => entry.check === "assurance-execution" && entry.code === "42P01"));
});

test("fresh identical chains have deterministic digests while a comment changes only authored-byte evidence", async () => {
  const sql = "create table public.assurance_digest(value integer);";
  const first = await run([migration(1, sql)]);
  const repeated = await run([migration(1, sql)]);
  const changedBytes = await run([migration(1, sql + "\n-- Different reviewed bytes, same executable object.\n")]);
  assertPassed(first);
  assertPassed(repeated);
  assertPassed(changedBytes);
  assert.equal(first.sourceInventory.digest, repeated.sourceInventory.digest);
  assert.equal(first.catalogDigest, repeated.catalogDigest);
  assert.deepEqual(first.catalogCounts, repeated.catalogCounts);
  assert.notEqual(first.sourceInventory.digest, changedBytes.sourceInventory.digest);
  assert.equal(first.catalogDigest, changedBytes.catalogDigest);
});

test("duplicate migration versions are refused before any engine execution", async () => {
  const first = migration(1, "select 1;");
  await assert.rejects(run([first, { ...first, file: first.version + "_duplicate.sql" }]), /repeated|duplicate/u);
});

test("unordered migration input is refused rather than silently sorted", async () => {
  await assert.rejects(run([migration(2, "select 2;"), migration(1, "select 1;")]), /unordered/u);
});

test("SQL bytes that do not match the reviewed hash are refused", async () => {
  const first = migration(1, "select 1;");
  await assert.rejects(run([{ ...first, sql: "select 2;" }]), /byte-mismatched/u);
});

test("empty input, invalid identity and absent explicit bootstrap are refused", async () => {
  await assert.rejects(run([]), /no authored migrations/u);
  const first = migration(1, "select 1;");
  await assert.rejects(run([{ ...first, file: "wrong_filename.sql" }]), /invalid/u);
  await assert.rejects(run([{ ...first, version: "2026" }]), /invalid/u);
  await assert.rejects(runEffectiveMigrationChain({ records: [first] }), /explicit platform fixture/u);
});

test("malformed or empty reviewed contracts cannot produce a green zero-assertion check", async () => {
  const first = migration(1, "select 1;");
  for (const contract of [
    {}, [], "reviewed", 1, false,
    { unexpected: {} },
    { objects: [] }, { objects: null }, { objects: {} },
    { objects: { "unknown:fixture": { kind: "relation" } } },
    { objects: { "relation:public.fixture": {} } },
    { objects: { "relation:public.fixture": { kind: "" } } },
    { policySets: [] },
    { policySets: { unqualified: ["owned"] } },
    { policySets: { "public.fixture": "owned" } },
    { policySets: { "public.fixture": ["owned", "owned"] } },
    { policySets: { "public.fixture": [""] } }
  ]) {
    await assert.rejects(run([first], { contract }), /reviewed|contract/u);
  }
});

test("a malformed platform fixture is a distinct failure before any migration runs", async () => {
  const first = migration(1, "create table public.assurance_not_started(value integer);");
  const report = await run([first], { bootstrapSql: BOOTSTRAP + "\nselect 1/0;" });
  assert.equal(report.ok, false);
  assert.equal(report.completeChain, false);
  assert.deepEqual(report.appliedMigrations, []);
  assert.equal(report.failures[0].check, "platform-fixture");
  assert.equal(report.failures[0].code, "22012");
  assert.equal(report.failures[0].responsibleMigration, null);
});

test("the CLI parser accepts report options and rejects connection and application flags", () => {
  assert.deepEqual(parseEffectiveSchemaArgs(["--json", "--out", "report.json", "--contract", "reviewed.json"]), {
    json: true, out: "report.json", contract: "reviewed.json", help: false
  });
  for (const args of [
    ["--database-url", "postgresql://fixture.invalid/disallowed"],
    ["--connection", "fixture"], ["--apply"], ["--remote"], ["--db-url", "fixture"]
  ]) {
    assert.throws(() => parseEffectiveSchemaArgs(args), /accepts no database connection or apply flag/u);
  }
  assert.throws(() => parseEffectiveSchemaArgs(["--out"]), /requires a file path/u);
});

test("the actual CLI refuses connections, application and an explicitly null reviewed contract", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "serai-effective-schema-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nullContract = join(directory, "null-contract.json");
  writeFileSync(nullContract, "null\n", { mode: 0o600 });
  for (const [args, expectedError] of [
    [["--database-url"], /accepts no database connection or apply flag/u],
    [["--apply"], /accepts no database connection or apply flag/u],
    [["--contract", nullContract], /contract|null|expectations/u]
  ]) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 15_000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, expectedError);
    assert.equal(result.stdout, "");
  }
});
