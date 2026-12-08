// Effective PostgreSQL objects, never a parser's interpretation of migration text.
import { createHash } from "node:crypto";
import { definerAclSql, SCHEMA_CREATE_SQL, DATABASE_CREATE_SQL, tableGrantSql } from "./check-definer-acl.mjs";

// PostgreSQL reserves pg_* for system namespaces. Discover every other schema
// on each capture, including empty/new/private/platform schemas; never let a
// migration silently escape assurance by choosing a name absent from a list.
const SCHEMAS = `(select nspname from pg_namespace
  where nspname <> 'information_schema' and nspname !~ '^pg_')`;
export const EFFECTIVE_DEFINER_ACL_SQL = definerAclSql(SCHEMAS);
export const EFFECTIVE_TABLE_GRANT_SQL = tableGrantSql(SCHEMAS);

// Track all application-role table and column access, not just the live guard's
// three DDL privileges. This gives inherited DML changes their own provenance
// and lets a SELECT-only projection reject writes even by service_role.
export const TABLE_ACCESS_SQL = `select n.nspname as schema, c.relname as name,
  array(select u.label || ':' || p.privilege
    from (values ('PUBLIC'), ('anon'), ('authenticated'), ('service_role')) u(label)
    cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege)
    where case when u.label = 'PUBLIC' then has_table_privilege('public'::name, c.oid, p.privilege)
      else exists (select 1 from pg_roles r join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
        where r.rolname=u.label and has_table_privilege(g.oid, c.oid, p.privilege)) end
    order by u.label, p.privilege) as table_access,
  array(select u.label || ':' || p.privilege
    from (values ('PUBLIC'), ('anon'), ('authenticated'), ('service_role')) u(label)
    cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(privilege)
    where case when u.label = 'PUBLIC' then has_any_column_privilege('public'::name, c.oid, p.privilege)
      else exists (select 1 from pg_roles r join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
        where r.rolname=u.label and has_any_column_privilege(g.oid, c.oid, p.privilege)) end
    order by u.label, p.privilege) as column_access
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname in ${SCHEMAS} and c.relkind in ('r','p','f') order by n.nspname, c.relname`;

// PostgreSQL column REFERENCES grants are independent of table-level grants.
// Keep effective answers so later role membership receives provenance as well.
export const COLUMN_REFERENCE_SQL = `select n.nspname as schema, c.relname as name,
  exists (select 1 from pg_roles r join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
    where r.rolname='anon' and has_any_column_privilege(g.oid, c.oid, 'REFERENCES')
      and not has_table_privilege(g.oid, c.oid, 'REFERENCES')) as anon_column_references,
  exists (select 1 from pg_roles r join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
    where r.rolname='authenticated' and has_any_column_privilege(g.oid, c.oid, 'REFERENCES')
      and not has_table_privilege(g.oid, c.oid, 'REFERENCES')) as authenticated_column_references
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname in ${SCHEMAS} and c.relkind in ('r','p','f') order by n.nspname, c.relname`;

export const EFFECTIVE_CATALOG_SQL = `
with objects as (
  select 'relation:' || n.nspname || '.' || c.relname as key,
    jsonb_build_object('kind', 'relation', 'schema', n.nspname, 'name', c.relname,
      'relationKind', c.relkind, 'owner', pg_get_userbyid(c.relowner),
      'rls', c.relrowsecurity, 'forceRls', c.relforcerowsecurity,
      'acl', coalesce((select jsonb_agg(x::text order by x::text) from unnest(c.relacl) x), 'null'::jsonb),
      'options', c.reloptions,
      'definition', case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid, false) end) as definition
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ${SCHEMAS} and c.relkind in ('r', 'p', 'f', 'v', 'm', 'S')
  union all
  select 'column:' || n.nspname || '.' || c.relname || '.' || a.attname,
    jsonb_build_object('kind', 'column', 'table', n.nspname || '.' || c.relname,
      'name', a.attname, 'position', a.attnum, 'type', format_type(a.atttypid, a.atttypmod),
      'notNull', a.attnotnull, 'identity', a.attidentity, 'generated', a.attgenerated,
      'acl', coalesce((select jsonb_agg(x::text order by x::text) from unnest(a.attacl) x), 'null'::jsonb),
      'default', pg_get_expr(d.adbin, d.adrelid, false))
  from pg_attribute a join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where n.nspname in ${SCHEMAS} and c.relkind in ('r', 'p', 'f', 'v', 'm')
    and a.attnum > 0 and not a.attisdropped
  union all
  select 'constraint:' || n.nspname || '.' || c.relname || '.' || co.conname,
    jsonb_build_object('kind', 'constraint', 'table', n.nspname || '.' || c.relname,
      'name', co.conname, 'type', co.contype, 'validated', co.convalidated,
      'deferrable', co.condeferrable, 'initiallyDeferred', co.condeferred,
      'definition', pg_get_constraintdef(co.oid, false))
  from pg_constraint co join pg_class c on c.oid = co.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ${SCHEMAS}
  union all
  select 'index:' || n.nspname || '.' || c.relname,
    jsonb_build_object('kind', 'index', 'schema', n.nspname, 'name', c.relname,
      'table', tn.nspname || '.' || t.relname, 'unique', i.indisunique,
      'valid', i.indisvalid, 'ready', i.indisready, 'definition', pg_get_indexdef(i.indexrelid))
  from pg_index i join pg_class c on c.oid = i.indexrelid
  join pg_class t on t.oid = i.indrelid join pg_namespace tn on tn.oid = t.relnamespace
  join pg_namespace n on n.oid = c.relnamespace where n.nspname in ${SCHEMAS}
  union all
  select 'policy:' || n.nspname || '.' || c.relname || '.' || p.polname,
    jsonb_build_object('kind', 'policy', 'schema', n.nspname, 'table', c.relname,
      'name', p.polname, 'command', p.polcmd, 'permissive', p.polpermissive,
      'roles', (select jsonb_agg(case when r = 0 then 'public' else pg_get_userbyid(r) end
        order by case when r = 0 then 'public' else pg_get_userbyid(r) end) from unnest(p.polroles) r),
      'using', pg_get_expr(p.polqual, p.polrelid, false),
      'withCheck', pg_get_expr(p.polwithcheck, p.polrelid, false))
  from pg_policy p join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace where n.nspname in ${SCHEMAS}
  union all
  select 'trigger:' || n.nspname || '.' || c.relname || '.' || t.tgname,
    jsonb_build_object('kind', 'trigger', 'schema', n.nspname, 'table', c.relname,
      'name', t.tgname, 'enabled', t.tgenabled, 'definition', pg_get_triggerdef(t.oid, false),
      'timing', case when (t.tgtype & 2) <> 0 then 'BEFORE' when (t.tgtype & 64) <> 0 then 'INSTEAD OF' else 'AFTER' end,
      'events', array_remove(array[
        case when (t.tgtype & 4) <> 0 then 'INSERT' end,
        case when (t.tgtype & 8) <> 0 then 'DELETE' end,
        case when (t.tgtype & 16) <> 0 then 'UPDATE' end,
        case when (t.tgtype & 32) <> 0 then 'TRUNCATE' end], null),
      'functionSchema', pn.nspname, 'functionName', p.proname,
      'function', pn.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')')
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
  where n.nspname in ${SCHEMAS} and not t.tgisinternal
  union all
  select 'function:' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
    jsonb_build_object('kind', 'function', 'schema', n.nspname, 'name', p.proname,
      'arguments', pg_get_function_identity_arguments(p.oid), 'owner', pg_get_userbyid(p.proowner),
      'securityDefiner', p.prosecdef, 'leakproof', p.proleakproof, 'volatility', p.provolatile,
      'config', (select jsonb_agg(x order by x) from unnest(p.proconfig) x),
      'acl', coalesce((select jsonb_agg(x::text order by x::text) from unnest(p.proacl) x), 'null'::jsonb),
      'definition', pg_get_functiondef(p.oid), 'body', p.prosrc)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ${SCHEMAS} and p.prokind in ('f', 'p', 'w')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass
      and d.objid = p.oid and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e')
  union all
  select 'event-trigger:' || e.evtname,
    jsonb_build_object('kind', 'event-trigger', 'name', e.evtname, 'event', e.evtevent,
      'enabled', e.evtenabled, 'tags', e.evttags,
      'function', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')')
  from pg_event_trigger e join pg_proc p on p.oid = e.evtfoid
  join pg_namespace n on n.oid = p.pronamespace
  union all
  select 'enum:' || n.nspname || '.' || t.typname,
    jsonb_build_object('kind', 'enum', 'schema', n.nspname, 'name', t.typname,
      'values', (select jsonb_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
  from pg_type t join pg_namespace n on n.oid = t.typnamespace
  where n.nspname in ${SCHEMAS} and t.typtype = 'e'
  union all
  select 'schema:' || n.nspname,
    jsonb_build_object('kind', 'schema', 'name', n.nspname, 'owner', pg_get_userbyid(n.nspowner),
      'acl', coalesce((select jsonb_agg(x::text order by x::text) from unnest(n.nspacl) x), 'null'::jsonb))
  from pg_namespace n where n.nspname in ${SCHEMAS}
  union all
  select 'default-acl:' || pg_get_userbyid(d.defaclrole) || ':' || coalesce(n.nspname, '*') || ':' || d.defaclobjtype::text,
    jsonb_build_object('kind', 'default-acl', 'owner', pg_get_userbyid(d.defaclrole),
      'schema', n.nspname, 'objectType', d.defaclobjtype,
      'acl', (select jsonb_agg(x::text order by x::text) from unnest(d.defaclacl) x))
  from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
  union all
  select 'extension:' || e.extname,
    jsonb_build_object('kind', 'extension', 'name', e.extname, 'version', e.extversion, 'schema', n.nspname)
  from pg_extension e join pg_namespace n on n.oid = e.extnamespace
  union all
  select 'role:' || r.rolname,
    jsonb_build_object('kind', 'role', 'name', r.rolname, 'superuser', r.rolsuper,
      'bypassRls', r.rolbypassrls, 'inherit', r.rolinherit, 'createRole', r.rolcreaterole,
      'createDatabase', r.rolcreatedb, 'replication', r.rolreplication, 'login', r.rolcanlogin)
  from pg_roles r
  union all
  select 'role-membership:' || r.rolname || '->' || m.rolname || ':' || g.rolname,
    jsonb_build_object('kind', 'role-membership', 'role', r.rolname, 'member', m.rolname,
      'grantor', g.rolname, 'admin', am.admin_option, 'inherit', am.inherit_option, 'set', am.set_option)
  from pg_auth_members am join pg_roles r on r.oid = am.roleid
  join pg_roles m on m.oid = am.member join pg_roles g on g.oid = am.grantor
)
select key, definition from objects order by key`;

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function catalogDigest(catalog) {
  return createHash("sha256").update(canonicalJson(catalog)).digest("hex");
}

export async function captureSchemaCatalog(db) {
  return db.transaction(async (tx) => {
    // Stable deparsing regardless of SET search_path in an authored migration.
    await tx.exec("set local search_path = pg_catalog");
    const { rows } = await tx.query(EFFECTIVE_CATALOG_SQL);
    const catalog = {};
    for (const row of rows) {
      if (Object.hasOwn(catalog, row.key)) throw new Error(`duplicate catalog identity: ${row.key}`);
      catalog[row.key] = row.definition;
    }
    // The existing live guard owns privilege semantics, including indirect role
    // membership. Snapshot its effective answers as well as the raw object ACL:
    // a later GRANT of role membership must receive its own provenance.
    await tx.exec("set local search_path = public");
    const inventories = [
      [EFFECTIVE_DEFINER_ACL_SQL, (row) => `privilege:function:${row.schema}.${row.name}(${row.args})`],
      [SCHEMA_CREATE_SQL, (row) => `privilege:schema:${row.schema}`],
      [DATABASE_CREATE_SQL, (row) => `privilege:database:${row.database_name}`],
      [EFFECTIVE_TABLE_GRANT_SQL, (row) => `privilege:table:${row.schema}.${row.name}`],
      [TABLE_ACCESS_SQL, (row) => `privilege:table-access:${row.schema}.${row.name}`],
      [COLUMN_REFERENCE_SQL, (row) => `privilege:column-reference:${row.schema}.${row.name}`]
    ];
    for (const [sql, identity] of inventories) {
      for (const row of (await tx.query(sql)).rows) {
        const { inventory_total: ignoredTotal, ...definition } = row;
        void ignoredTotal;
        catalog[identity(row)] = { kind: "effective-privilege", ...definition };
      }
    }
    return catalog;
  });
}

/** A dropped object keeps a tombstone, so absence is attributed too. */
export function recordCatalogChanges(before, after, migration, provenance) {
  const changes = [];
  for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (canonicalJson(before[key]) === canonicalJson(after[key])) continue;
    const change = Object.hasOwn(after, key) ? (Object.hasOwn(before, key) ? "replace" : "create") : "drop";
    const source = { version: migration.version, file: migration.file, sha256: migration.sha256, change };
    provenance[key] = source;
    changes.push({ object: key, ...source });
  }
  return changes;
}

export function validateCatalogContract(contract) {
  if (contract === null || contract === undefined) return 0;
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(contract) || Object.keys(contract).some((key) => !["objects", "policySets"].includes(key))) {
    throw new Error("reviewed catalog contract accepts only objects and policySets maps");
  }
  let assertions = 0;
  if (Object.hasOwn(contract, "objects")) {
    if (!object(contract.objects)) throw new Error("reviewed contract objects must be an object map");
    for (const [key, value] of Object.entries(contract.objects)) {
      if (!/^(?:relation|column|constraint|index|policy|trigger|function|event-trigger|enum|schema|default-acl|extension|role|role-membership|privilege):.+$/u.test(key) ||
          !object(value) || typeof value.kind !== "string" || !value.kind) {
        throw new Error(`invalid reviewed catalog object: ${key}`);
      }
      assertions++;
    }
  }
  if (Object.hasOwn(contract, "policySets")) {
    if (!object(contract.policySets)) throw new Error("reviewed contract policySets must be an object map");
    for (const [table, names] of Object.entries(contract.policySets)) {
      if (!/^[^.]+\.[^.]+$/u.test(table) || !Array.isArray(names) ||
          names.some((name) => typeof name !== "string" || !name.trim()) || new Set(names).size !== names.length) {
        throw new Error(`invalid reviewed policy set: ${table}`);
      }
      assertions++;
    }
  }
  if (!assertions) throw new Error("reviewed catalog contract contains no expectations");
  return assertions;
}

/** Exact reviewed expectations are optional; no snapshot approves itself. */
export function compareCatalogContract(catalog, contract, provenance = {}) {
  if (!validateCatalogContract(contract)) return [];
  const failures = [];
  for (const [key, expected] of Object.entries(contract.objects ?? {})) {
    const actual = catalog[key];
    if (canonicalJson(actual) !== canonicalJson(expected)) {
      failures.push({ check: "effective-object-contract", object: key,
        reason: actual === undefined ? "required object absent" : "effective definition differs",
        expected: expected ?? null, actual: actual ?? null, responsibleMigration: provenance[key] ?? null });
    }
  }
  for (const [table, names] of Object.entries(contract.policySets ?? {})) {
    const actual = Object.entries(catalog).filter(([, row]) => row.kind === "policy" && `${row.schema}.${row.table}` === table);
    const expected = new Set(names);
    for (const [key, row] of actual) {
      if (!expected.has(row.name)) failures.push({ check: "effective-policy-set", object: key,
        reason: "additional policy changes the reviewed RLS policy set", responsibleMigration: provenance[key] ?? null });
      expected.delete(row.name);
    }
    for (const name of expected) {
      const key = `policy:${table}.${name}`;
      failures.push({ check: "effective-policy-set", object: key,
        reason: "reviewed policy missing", responsibleMigration: provenance[key] ?? null });
    }
  }
  return failures;
}

export function catalogCounts(catalog) {
  const counts = {};
  for (const object of Object.values(catalog)) counts[object.kind] = (counts[object.kind] ?? 0) + 1;
  return counts;
}
