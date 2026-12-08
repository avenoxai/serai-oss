// Concrete Serai checks on the final executable database, using the existing
// ACL/critical-object policies. No hosted read and no schema repair takes place.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  SCHEMA_CREATE_SQL, DATABASE_CREATE_SQL, EXPOSED_SCHEMAS, AUTHZ_SCHEMA, parseExecuteGrants,
  inventoryCompletenessProblems, schemaInventoryProblems, databaseCreateProblems,
  tableGrantInventoryProblems, classifyDefinerAcl, classifyRlsAutoEnableBody,
  classifySchemaCreate, classifyDatabaseCreate, classifyTableGrants
} from "./check-definer-acl.mjs";
import { diffCatalog, normalizePolicy } from "./check-catalog-drift.mjs";
import { EFFECTIVE_DEFINER_ACL_SQL, EFFECTIVE_TABLE_GRANT_SQL, COLUMN_REFERENCE_SQL,
  compareCatalogContract } from "./effective-schema-catalog.mjs";

// Closed policy sets for the receipt/version audit ledgers. The existing intent
// manifest covers individual policies, so an extra permissive policy could pass
// that subset check while widening access. Names here require an explicit review.
export const LEDGER_POLICY_SETS = Object.freeze({
  "public.tool_call_receipts": ["insert receipts", "read receipts"],
  "public.resource_versions": ["delete resource versions", "insert resource versions", "read resource versions", "update resource versions"],
  "public.checkpoints": ["read checkpoints", "write checkpoints"],
  "public.checkpoint_items": ["read checkpoint items", "write checkpoint items"],
  "serai_projection.resource_version_heads": ["read authorized resource version heads"]
});

const PROJECTION_TABLE = "serai_projection.resource_version_heads";
const PROJECTION_FUNCTION = "serai_projection.sync_resource_version_heads()";

// Reviewed from 20261009131240_maintain_resource_version_heads.sql. Keep this
// offline contract separate from the live public-only guard's intent manifest.
const PROJECTION_POLICY_INTENT = Object.freeze({
  schema: "serai_projection", table: "resource_version_heads",
  policy: "read authorized resource version heads",
  expected: {
    roles: ["authenticated"], cmd: "SELECT",
    qual: "authz.can_read_resource_version(workspace_id, (resource_kind)::text, resource_id, project_id)",
    with_check: null
  }
});

// Match reviewed intent against the entire discovered policy inventory. Schema
// is part of identity, never an exposure allowlist or a table-name heuristic.
// Non-public intent uses PostgreSQL's catalog expression form conservatively:
// the live public guard's cosmetic normalizer drops function schema qualifiers,
// which would let a same-named permissive function replace an authz predicate.
function comparePolicyIntents(catalog, intents) {
  const policies = new Map(Object.values(catalog).filter((row) => row.kind === "policy")
    .map((row) => [JSON.stringify([row.schema, row.table, row.name]), row]));
  return intents.flatMap((intent) => {
    const schema = intent.schema ?? "public";
    const object = `policy:${schema}.${intent.table}.${intent.policy}`;
    const row = policies.get(JSON.stringify([schema, intent.table, intent.policy]));
    const actual = row && { roles: row.roles, cmd: row.command, qual: row.using, with_check: row.withCheck };
    const expected = intent.expected ?? intent;
    const normalize = (policy) => {
      const normalized = normalizePolicy(policy);
      // Role arrays are resolved pg_roles names; quoted case survives unchanged.
      if (schema !== "public") {
        // Do not erase namespace, casts, arguments, literals or boolean clauses.
        normalized.qual = policy.qual ?? "";
        normalized.with_check = policy.with_check ?? policy.withCheck ?? "";
      }
      return normalized;
    };
    const exp = normalize(expected), act = actual ? normalize(actual) : null;
    return JSON.stringify(exp) === JSON.stringify(act) ? [] : [{
      object, severity: "block", reason: row ? "changed" : "missing", expected: exp, actual: act
    }];
  });
}

// Non-exposed does not mean unprivileged: definers can be reached from SQL and
// other functions. New private namespaces receive a conservative contract,
// rather than being skipped by the live guard's PostgREST-only classifier.
function classifyPrivateDefiners(rows, catalog) {
  const problems = [];
  for (const row of rows.filter((fn) => !EXPOSED_SCHEMAS.has(fn.schema) && fn.schema !== AUTHZ_SCHEMA)) {
    const identity = `${row.schema}.${row.name}(${row.args})`;
    const object = `privilege:function:${identity}`;
    const fn = catalog[`function:${identity}`];
    const ownerOnly = identity === PROJECTION_FUNCTION;
    const denied = ownerOnly ? ["PUBLIC", "anon", "authenticated", "service_role"] : ["PUBLIC", "anon", "authenticated"];
    const grants = parseExecuteGrants(row.acl).filter((grant) => ownerOnly
      ? grant.grantee !== fn?.owner : denied.includes(grant.grantee));
    if (grants.length || row.effective_execute.some((role) => denied.includes(role))) {
      problems.push({ object, reason: ownerOnly
        ? "trigger-only definer grants direct or inherited EXECUTE outside its owner"
        : "private definer grants direct or inherited EXECUTE to an untrusted role" });
    }
    if (ownerOnly && (row.rettype !== "trigger" || !row.prosecdef ||
        JSON.stringify(row.proconfig?.filter((entry) => entry.startsWith("search_path="))) !== JSON.stringify(['search_path=""']))) {
      problems.push({ object: `function:${identity}`, reason: "projection maintenance requires SECURITY DEFINER, trigger return type and an empty pinned search_path" });
    }
  }
  const fn = catalog[`function:${PROJECTION_FUNCTION}`];
  // Check independently of the SECURITY DEFINER query: a downgrade to INVOKER
  // or a dropped/renamed function must not remove itself from its own guard.
  if (!fn || !fn.securityDefiner) problems.push({ object: `function:${PROJECTION_FUNCTION}`,
    reason: "reviewed trigger-only projection definer is absent or no longer SECURITY DEFINER" });
  return problems;
}

function classifyProjectionPointer(catalog) {
  const object = `privilege:table-access:${PROJECTION_TABLE}`;
  const row = catalog[object];
  const expected = ["authenticated:SELECT", "service_role:SELECT"];
  if (!row || JSON.stringify(row.table_access) !== JSON.stringify(expected) ||
      JSON.stringify(row.column_access) !== JSON.stringify(expected)) {
    return [{ object, reason: "projection pointers require SELECT-only access for authenticated/service_role, including column grants and inherited memberships" }];
  }
  return [];
}

function responsible(provenance, object) {
  return provenance[object] ?? provenance[`privilege:function:${object}`] ??
    provenance[`function:${object}`] ?? provenance[`privilege:table:${object}`] ??
    provenance[`relation:${object}`] ?? null;
}

// Each probe is rolled back including its setup. Throwing after a successful
// callback is intentional: callers can never accidentally retain fixture writes.
async function rolledBack(db, callback) {
  const rollback = new Error("assurance fixture rollback");
  try {
    await db.transaction(async (tx) => { await callback(tx); throw rollback; });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function expectSqlstate(tx, sql, parameters, code, constraint) {
  await tx.exec("savepoint assurance_expected_error");
  let actual;
  try { await tx.query(sql, parameters); }
  catch (error) { actual = error; }
  await tx.exec("rollback to savepoint assurance_expected_error; release savepoint assurance_expected_error");
  assert.equal(actual?.code, code, `expected SQLSTATE ${code}; got ${actual?.code ?? "successful mutation"}: ${actual?.message ?? sql}`);
  if (constraint) assert.equal(actual?.constraint, constraint, `expected rejection by constraint ${constraint}, not another guard`);
}

async function probeStep(step, objects, callback) {
  try { return await callback(); }
  catch (error) {
    throw Object.assign(new Error(`${step}: ${error.message}`, { cause: error }), {
      code: error.code, assuranceStep: step, assuranceObjects: objects
    });
  }
}

/** Attribution is a last effective change, not a claim of causal diagnosis. */
export function attributeProbeFailure(error, catalog, provenance) {
  const keys = [...new Set([...Object.keys(catalog), ...Object.keys(provenance)])];
  const dependencies = [...new Set((error.assuranceObjects ?? []).flatMap((selector) =>
    selector.endsWith("(") ? keys.filter((key) => key.startsWith(selector)) : [selector]))];
  const dependencyEvidence = dependencies.map((object) => ({ object,
    present: Object.hasOwn(catalog, object), responsibleMigration: provenance[object] ?? null }));
  const latest = dependencyEvidence.filter((row) => row.responsibleMigration)
    .sort((a, b) => String(b.responsibleMigration.version ?? "").localeCompare(String(a.responsibleMigration.version ?? "")))[0];
  return { object: latest?.object ?? dependencies[0] ?? null, reason: error.message,
    step: error.assuranceStep ?? null,
    sqlstate: typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : null,
    errorCode: error.code ?? null,
    responsibleMigration: latest?.responsibleMigration ?? null,
    attribution: dependencies.length ? "last-effective-change-among-probe-dependencies" : "unattributed-probe-setup-or-infrastructure",
    dependencyEvidence };
}

export function classifyUntrustedRoleAuthority(catalog, provenance = {}) {
  const problems = [];
  const memberships = Object.entries(catalog).filter(([, row]) => row.kind === "role-membership");
  for (const untrusted of ["anon", "authenticated"]) {
    const pending = [{ name: untrusted, path: [] }], visited = new Set();
    while (pending.length) {
      const { name, path } = pending.pop();
      if (visited.has(name)) continue;
      visited.add(name);
      const role = catalog[`role:${name}`];
      if (!role || role.superuser || role.bypassRls || role.createRole || role.createDatabase || role.replication) {
        const dependencyEvidence = [`role:${name}`, ...path].map((object) => ({ object, responsibleMigration: provenance[object] ?? null }));
        const latest = dependencyEvidence.filter((row) => row.responsibleMigration)
          .sort((a, b) => String(b.responsibleMigration.version ?? "").localeCompare(String(a.responsibleMigration.version ?? "")))[0];
        problems.push({ object: `role:${name}`, reason: `${untrusted} reaches a missing or privileged role`,
          membershipPath: path, dependencyEvidence, responsibleMigration: latest?.responsibleMigration ?? null,
          attribution: "last-effective-change-on-reachable-membership-path" });
      }
      // Conservatively reject any reachable privileged role; the fixture does
      // not certify authentication or SET ROLE restrictions of a hosted service.
      for (const [object, membership] of memberships) {
        if (membership.member === name) pending.push({ name: membership.role, path: [...path, object] });
      }
    }
  }
  return problems;
}

export function classifyColumnReferenceGrants(rows) {
  return rows.filter((row) => row.anon_column_references || row.authenticated_column_references)
    .map((row) => ({ object: `privilege:column-reference:${row.schema}.${row.name}`,
      reason: `untrusted column REFERENCES privilege: ${[
        row.anon_column_references && "anon", row.authenticated_column_references && "authenticated"
      ].filter(Boolean).join(", ")}` }));
}

const FIXTURE_OWNER = "00000000-0000-4000-8000-000000000001";
const FIXTURE_WORKSPACE = "10000000-0000-4000-8000-000000000101";
const OTHER_WORKSPACE = "10000000-0000-4000-8000-000000000102";
const OTHER_OWNER = "10000000-0000-4000-8000-000000000103";
const RESOURCE = "10000000-0000-4000-8000-000000000104";

async function seedWorkspace(tx) {
  await tx.query("insert into public.workspaces(id,owner_id,slug,name) values ($1,$2,'effective-assurance','Effective assurance fixture')", [FIXTURE_WORKSPACE, FIXTURE_OWNER]);
}

export async function probeResourceVersionCas(db) {
  await rolledBack(db, async (tx) => {
    await seedWorkspace(tx);
    const sql = `select * from public.append_resource_version_atomic(
      $1::uuid, $2::uuid, null::uuid, $3::uuid, 'global'::public.resource_scope,
      'memory'::public.resource_version_kind, $4::uuid, 'assurance fixture',
      'create'::public.resource_version_operation, 'active'::public.resource_version_status,
      null::uuid, '{}'::uuid[], $5::text, '{}'::jsonb, 'assurance',
      '2026-01-01T00:00:00Z'::timestamptz, $6::integer)`;
    const first = "10000000-0000-4000-8000-000000000105";
    const second = "10000000-0000-4000-8000-000000000106";
    await tx.exec("set local role service_role");
    const args = [first, FIXTURE_WORKSPACE, FIXTURE_OWNER, RESOURCE, "a".repeat(64), 0];
    await probeStep("resource-version parent precondition and replay", ["function:public.append_resource_version_atomic("], async () => {
      const row = (await tx.query(sql, args)).rows[0];
      assert.equal(row.version, 1);
      // An exact replay remains idempotent even though its original parent is old.
      assert.equal((await tx.query(sql, args)).rows[0].id, first);
      await expectSqlstate(tx, sql, [second, FIXTURE_WORKSPACE, FIXTURE_OWNER, RESOURCE, "b".repeat(64), 0], "P0007");
      assert.equal((await tx.query("select count(*)::integer as count from public.resource_versions where workspace_id=$1 and resource_id=$2", [FIXTURE_WORKSPACE, RESOURCE])).rows[0].count, 1);
      const next = (await tx.query(sql, [second, FIXTURE_WORKSPACE, FIXTURE_OWNER, RESOURCE, "b".repeat(64), 1])).rows[0];
      assert.equal(next.version, 2);
      assert.equal(next.parent_version_id, first);
    });
    await probeStep("resource-version update refusal", ["trigger:public.resource_versions.resource_versions_chain_guard", "function:public.assert_resource_version_chain()"],
      () => expectSqlstate(tx, "update public.resource_versions set change_summary='overwritten' where id=$1", [first], "23514"));
    await probeStep("resource-version delete refusal", ["trigger:public.resource_versions.resource_versions_delete_guard", "function:public.reject_version_ledger_delete()"],
      () => expectSqlstate(tx, "delete from public.resource_versions where id=$1", [second], "23514"));
  });
}

export async function probeWorkspaceRls(db) {
  await rolledBack(db, async (tx) => {
    await seedWorkspace(tx);
    // Fixture identity only; the real Auth service is not exercised.
    await tx.query("insert into auth.users(id,email,raw_user_meta_data) values ($1,'assurance-other@example.invalid','{}')", [OTHER_OWNER]);
    await tx.query("insert into public.workspaces(id,owner_id,slug,name) values ($1,$2,'effective-other','Other fixture')", [OTHER_WORKSPACE, OTHER_OWNER]);
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [FIXTURE_OWNER]);
    await tx.exec("set local role authenticated");
    await probeStep("authenticated workspace isolation", ["relation:public.workspaces", "policy:public.workspaces.read workspaces", "function:authz.can_read_workspace(", "function:authz.has_workspace_role("], async () => {
      const rows = (await tx.query("select id from public.workspaces where id in ($1,$2) order by id", [FIXTURE_WORKSPACE, OTHER_WORKSPACE])).rows;
      assert.deepEqual(rows.map((row) => row.id), [FIXTURE_WORKSPACE]);
    });
    await probeStep("anonymous workspace refusal", ["privilege:table:public.workspaces", "relation:public.workspaces", "policy:public.workspaces.read workspaces", "function:authz.can_read_workspace("], async () => {
      await tx.exec("set local role anon");
      await tx.query("select set_config('request.jwt.claim.sub','',true)");
      await tx.exec("savepoint assurance_anonymous_read");
      let rows, denied;
      try { rows = (await tx.query("select id from public.workspaces where id in ($1,$2)", [FIXTURE_WORKSPACE, OTHER_WORKSPACE])).rows; }
      catch (error) { denied = error; }
      await tx.exec("rollback to savepoint assurance_anonymous_read; release savepoint assurance_anonymous_read");
      if (denied) assert.equal(denied.code, "42501", `anonymous read failed for an unexpected reason: ${denied.message}`);
      else assert.equal(rows.length, 0);
    });
  });
}

export async function probeConstraints(db) {
  await rolledBack(db, async (tx) => {
    await seedWorkspace(tx);
    await probeStep("workspace slug uniqueness", ["constraint:public.workspaces.workspaces_owner_id_slug_key"],
      () => expectSqlstate(tx, "insert into public.workspaces(owner_id,slug,name) values ($1,'effective-assurance','duplicate')", [FIXTURE_OWNER], "23505", "workspaces_owner_id_slug_key"));
    await probeStep("project workspace foreign key", ["constraint:public.projects.projects_workspace_id_fkey"],
      () => expectSqlstate(tx, "insert into public.projects(workspace_id,owner_id,slug,name) values ($1,$2,'orphan','orphan')", [OTHER_WORKSPACE, FIXTURE_OWNER], "23503", "projects_workspace_id_fkey"));
    await probeStep("resource-version project scope check", ["constraint:public.resource_versions.resource_versions_scope_check"],
      () => expectSqlstate(tx, `insert into public.resource_versions(workspace_id,owner_id,scope,resource_kind,resource_id,resource_name,version,content_hash,snapshot)
        values ($1,$2,'project','memory',$3,'invalid scope',1,$4,'{}')`, [FIXTURE_WORKSPACE, FIXTURE_OWNER, RESOURCE, "c".repeat(64)], "23514", "resource_versions_scope_check"));
  });
}

export async function probeRlsDdlSafetyNet(db) {
  await rolledBack(db, async (tx) => {
    await probeStep("new-table RLS safety net", ["event-trigger:ensure_rls", "function:public.rls_auto_enable()"], async () => {
      await tx.exec("create table public.effective_assurance_rls_fixture(id integer primary key)");
      const row = (await tx.query("select relrowsecurity from pg_class where oid='public.effective_assurance_rls_fixture'::regclass")).rows[0];
      assert.equal(row.relrowsecurity, true);
    });
  });
}

export async function verifySeraiEffectiveSchema({ db, catalog, provenance }, repoRoot) {
  const checks = [], failures = [];
  const assess = (name, assertions, problems) => {
    checks.push({ name, status: problems.length ? "failed" : "passed", assertions });
    failures.push(...problems.map((problem) => typeof problem === "string"
      ? { check: name, reason: problem, responsibleMigration: null }
      : { check: name, ...problem, responsibleMigration: Object.hasOwn(problem, "responsibleMigration")
        ? problem.responsibleMigration : responsible(provenance, problem.object) }));
  };
  const definerRows = (await db.query(EFFECTIVE_DEFINER_ACL_SQL)).rows;
  const schemaRows = (await db.query(SCHEMA_CREATE_SQL)).rows;
  const databaseRows = (await db.query(DATABASE_CREATE_SQL)).rows;
  const tableRows = (await db.query(EFFECTIVE_TABLE_GRANT_SQL)).rows;
  assess("definer-inventory", definerRows.length, inventoryCompletenessProblems(definerRows));
  assess("effective-definer-acl", definerRows.length, classifyDefinerAcl(definerRows).violations);
  assess("private-definer-acl", definerRows.length, classifyPrivateDefiners(definerRows, catalog));
  assess("projection-pointer-contract", 1, classifyProjectionPointer(catalog));
  assess("rls-auto-enable-final-body", 1, classifyRlsAutoEnableBody(definerRows));
  assess("schema-grants", schemaRows.length, [...schemaInventoryProblems(schemaRows), ...classifySchemaCreate(schemaRows)
    .map((row) => ({ ...row, object: `privilege:schema:${row.object.replace(/^schema /u, "")}` }))]);
  assess("database-grants", databaseRows.length, [...databaseCreateProblems(databaseRows), ...classifyDatabaseCreate(databaseRows)
    .map((row) => ({ ...row, object: `privilege:database:${row.object.replace(/^database /u, "")}` }))]);
  const schemas = new Set(Object.values(catalog).filter((row) => row.kind === "schema").map((row) => row.name));
  assess("table-grants", tableRows.length, [...tableGrantInventoryProblems(tableRows, schemas), ...classifyTableGrants(tableRows)
    .map((row) => ({ ...row, object: `privilege:table:${row.object.replace(/^table /u, "")}` }))]);
  const columnReferenceRows = (await db.query(COLUMN_REFERENCE_SQL)).rows;
  assess("column-reference-grants", columnReferenceRows.length, classifyColumnReferenceGrants(columnReferenceRows));

  const manifest = JSON.parse(readFileSync(resolve(repoRoot, "scripts/catalog-intent.json"), "utf8"));
  const values = Object.values(catalog);
  assess("untrusted-role-authority", 2, classifyUntrustedRoleAuthority(catalog, provenance));
  const triggers = values.filter((row) => row.kind === "trigger" && row.schema === "public").map((row) => ({ table: row.table, trigger: row.name,
    timing: row.timing, events: row.events, function: row.functionName, functionSchema: row.functionSchema }));
  const policyIntents = [...manifest.policies, PROJECTION_POLICY_INTENT];
  assess("critical-catalog-intent", policyIntents.length + manifest.triggers.length,
    [...comparePolicyIntents(catalog, policyIntents),
      ...diffCatalog({ triggers: manifest.triggers }, { triggers }).map((row) => ({ ...row,
        object: row.object.replace(/^trigger:/u, "trigger:public.") }))]);
  assess("ledger-policy-sets", Object.keys(LEDGER_POLICY_SETS).length,
    compareCatalogContract(catalog, { policySets: LEDGER_POLICY_SETS }, provenance));
  const relations = Object.entries(catalog).filter(([, row]) => row.kind === "relation" && ["r", "p", "f"].includes(row.relationKind));
  assess("non-system-table-rls", relations.length, relations.filter(([, row]) => !row.rls)
    .map(([object]) => ({ object, reason: "RLS disabled on a non-system table in assurance scope" })));
  assess("critical-trigger-enforcement", manifest.triggers.length + 1, [
    ...manifest.triggers.map((intent) => {
      const key = `trigger:public.${intent.table}.${intent.trigger}`;
      const row = catalog[key];
      return !row || !["O", "A"].includes(row.enabled) || row.functionSchema !== "public"
        ? { object: key, reason: "critical trigger is missing, disabled, replica-only, or targets a different function schema" } : null;
    }),
    !["O", "A"].includes(catalog["event-trigger:ensure_rls"]?.enabled) ||
      catalog["event-trigger:ensure_rls"]?.function !== "public.rls_auto_enable()" ||
      catalog["event-trigger:ensure_rls"]?.event !== "ddl_command_end" ||
      !["CREATE TABLE", "CREATE TABLE AS", "SELECT INTO"].every((tag) => catalog["event-trigger:ensure_rls"]?.tags?.includes(tag))
      ? { object: "event-trigger:ensure_rls", reason: "RLS DDL safety-net trigger has the wrong target, event, tags or activation state" } : null
  ].filter(Boolean));

  for (const [name, probe, assertions] of [
    ["resource-version-cas-and-worm", probeResourceVersionCas, 8],
    ["workspace-rls-behavior", probeWorkspaceRls, 2],
    ["constraint-behavior", probeConstraints, 6],
    ["rls-ddl-behavior", probeRlsDdlSafetyNet, 1]
  ]) {
    try { await probe(db); assess(name, assertions, []); }
    catch (error) {
      assess(name, assertions, [attributeProbeFailure(error, catalog, provenance)]);
    }
  }
  return { checks, failures };
}
