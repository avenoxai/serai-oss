import { readFileSync } from "node:fs";

// Shared real-SQL fixture for the native PostgreSQL suite and a disposable
// PGlite verification runner. No live connection, environment file or key.
const migrations = new URL("../../../../supabase/migrations/", import.meta.url);
const read = (file) => readFileSync(new URL(file, migrations), "utf8");
export const projectionMigrationName = "20261009131240_maintain_resource_version_heads.sql";
export const projectionMigration = read(projectionMigrationName);

function definition(file, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`create(?: or replace)? function ${escaped}\\s*\\([\\s\\S]*?\\bas\\s+(\\$[a-zA-Z_]*\\$)[\\s\\S]*?\\1`, "i");
  const match = read(file).match(re);
  if (!match) throw new Error(`Missing fixture source function ${file}:${name}`);
  return `${match[0]};`;
}

const initial = "20260516000100_initial_hub_schema.sql";
const authz = "20260825120300_authz_helper_exposure.sql";
const types = ["resource_scope", "resource_version_kind", "resource_version_operation", "resource_version_status", "seat_role"]
  .map((name) => read(initial).match(new RegExp(`create type ${name} as enum \\([\\s\\S]*?\\);`))?.[0]
    ?? (() => { throw new Error(`Missing ${name}`); })()).join("\n");
const versionTable = read(initial).match(/create table resource_versions \([\s\S]*?\n\);/)?.[0];
if (!versionTable) throw new Error("Missing source ledger definition");

export const U = (n, group = "8000") => `00000000-0000-4000-${group}-${String(n).padStart(12, "0")}`;
export const WS = U(10), PROJECT = U(11), PROJECT_2 = U(12), OWNER = U(13), VIEWER = U(14), OTHER = U(15);
export const WS_OTHER = U(20), PROJECT_OTHER = U(21), OWNER_OTHER = U(22);
export const PEN = U(30), PEN_PROJECT = U(31), HOLDING_OWNER = U(1);
const targets = ["memories", "skill_candidates", "skill_packages", "tool_catalog_entries", "context_sources", "documents", "facts", "integration_connections", "mcp_connections"];

export const projectionFixtureSchema = `
create role authenticated;
create role anon;
create role service_role bypassrls;
create schema auth;
create schema authz;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
$$;
${types}
create table public.workspaces(id uuid primary key, owner_id uuid not null);
create table public.projects(id uuid primary key, workspace_id uuid not null references public.workspaces(id) on delete cascade, owner_id uuid not null);
create table public.workspace_members(workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null, role public.seat_role not null, status text not null, primary key(workspace_id,user_id));
create table public.agent_identities(id uuid primary key);
create table public.agent_enrollments(provisional_workspace_id uuid, status text not null);
${targets.map((name) => `create table public.${name}(id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade, scope public.resource_scope not null);`).join("\n")}
create table public.resource_scope_bindings(workspace_id uuid not null, resource_kind text not null,
  resource_id text not null, audience text not null, max_audience text, seat_owner_id uuid, crew_id uuid, project_id uuid,
  primary key(workspace_id,resource_kind,resource_id));
create table public.resource_share_grants(workspace_id uuid not null, resource_kind text not null, resource_id text not null,
  grantee_workspace_id uuid not null, grantee_owner_id uuid, permission text not null,
  status text not null, expires_at timestamptz not null, revoked_at timestamptz);
create table public.resource_crew_members(workspace_id uuid not null, crew_id uuid not null, owner_id uuid not null);
${versionTable.replace("parent_version_id uuid references resource_versions(id) on delete set null", "parent_version_id uuid references resource_versions(id) on delete restrict")}
alter table public.resource_versions add column previous_content_hash text;
create index resource_versions_workspace_resource_idx on public.resource_versions(workspace_id, resource_kind, resource_id, version desc);
create index resource_versions_project_created_idx on public.resource_versions(project_id, created_at desc) where scope = 'project';
${definition(initial, "seat_role_rank")}
${definition(initial, "has_workspace_role").replace("function has_workspace_role", "function authz.has_workspace_role")}
${definition(authz, "authz.can_admin_workspace")}
${definition(authz, "authz.can_read_workspace")}
${definition(authz, "authz.can_write_workspace")}
${definition("20260528001500_document_resource_audience_rls.sql", "public.share_permission_covers")}
${definition(authz, "authz.can_read_resource")}
${definition("20260912021243_graph_version_head_continuation.sql", "authz.can_read_resource_version")}
${definition("20260924010000_marking_write_authority_and_rehome_owner_checks.sql", "public.assert_resource_version_chain")}
${definition("20260615001000_version_ledger_worm_guards.sql", "public.reject_version_ledger_delete")}
create trigger resource_versions_chain_guard before insert or update on public.resource_versions
  for each row execute function public.assert_resource_version_chain();
create trigger resource_versions_delete_guard before delete on public.resource_versions
  for each row execute function public.reject_version_ledger_delete();
create trigger resource_versions_truncate_guard before truncate on public.resource_versions
  for each statement execute function public.reject_version_ledger_delete();
alter table public.resource_versions enable row level security;
create policy "read resource versions" on public.resource_versions for select
  using(authz.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id));
create policy "insert resource versions" on public.resource_versions for insert with check(authz.can_write_workspace(workspace_id));
create policy "update resource versions" on public.resource_versions for update
  using(authz.can_write_workspace(workspace_id)) with check(authz.can_write_workspace(workspace_id));
create policy "delete resource versions" on public.resource_versions for delete using(authz.can_write_workspace(workspace_id));
grant usage on schema public,auth,authz to authenticated,anon,service_role;
grant select on all tables in schema public to authenticated,service_role;
grant insert,update,delete on public.resource_versions to authenticated,service_role;
grant execute on all functions in schema authz to authenticated,service_role;
${read("20260712100000_resource_version_heads_view.sql")}
${read("20260712100000_resource_version_heads_view.sql").replaceAll("public.resource_version_heads", "public.fixture_legacy_resource_version_heads")}
${read("20260912000400_atomic_resource_version_cas.sql")}
`;

export const seedProjectionScope = `
insert into public.workspaces(id,owner_id) values
  ('${WS}','${OWNER}'),('${WS_OTHER}','${OWNER_OTHER}'),('${PEN}','${HOLDING_OWNER}');
insert into public.projects(id,workspace_id,owner_id) values
  ('${PROJECT}','${WS}','${OWNER}'),('${PROJECT_2}','${WS}','${OWNER}'),
  ('${PROJECT_OTHER}','${WS_OTHER}','${OWNER_OTHER}'),('${PEN_PROJECT}','${PEN}','${HOLDING_OWNER}');
insert into public.workspace_members(workspace_id,user_id,role,status) values('${WS}','${VIEWER}','viewer','active');
insert into public.agent_enrollments(provisional_workspace_id,status) values('${PEN}','pending');
`;

export function appendVersion(n, resource = 100, options = {}) {
  const ws = options.workspace ?? WS;
  const project = Object.hasOwn(options, "project") ? options.project : PROJECT;
  const owner = options.owner ?? OWNER;
  const time = options.time ?? "2020-01-01T00:00:00Z";
  return `select public.append_resource_version_atomic('${U(n)}','${ws}',${project ? `'${project}'` : "null"},
    '${owner}','${project ? "project" : "global"}','${options.kind ?? "document"}','${U(resource)}','Fixture',
    'update','active',null,'{}','hash-${n}','{"payload":"fixture"}','fixture','${time}');`;
}

export const projectionParitySql = `
do $parity$
begin
  if exists (
    (select * from public.resource_version_heads except select * from public.fixture_legacy_resource_version_heads)
    union all
    (select * from public.fixture_legacy_resource_version_heads except select * from public.resource_version_heads)
  ) then raise exception 'projection differs from the authorized legacy head view'; end if;
end;
$parity$;
`;

// Seed before installing the projection, including a head older than its parent
// by created_at. Head selection is by version, never by a time window.
export const seedProjectionContract = `
${seedProjectionScope}
insert into public.documents(id,workspace_id,project_id,scope) values
  ('${U(100)}','${WS}','${PROJECT}','project'),('${U(101)}','${WS}','${PROJECT_2}','project'),
  ('${U(102)}','${WS}',null,'global'),('${U(103)}','${WS}','${PROJECT}','project'),
  ('${U(104)}','${WS_OTHER}','${PROJECT_OTHER}','project'),('${U(105)}','${PEN}','${PEN_PROJECT}','project');
${appendVersion(500, 100, {time: "2020-01-02T00:00:00Z"})}
${appendVersion(501, 100)}
${appendVersion(502, 101, {project: PROJECT_2})}
${appendVersion(503, 102, {project: null, time: "2010-01-01T00:00:00Z"})}
${appendVersion(504, 103)}
${appendVersion(505, 104, {workspace: WS_OTHER, project: PROJECT_OTHER, owner: OWNER_OTHER})}
${appendVersion(506, 105, {workspace: PEN, project: PEN_PROJECT, owner: HOLDING_OWNER})}
${appendVersion(507, 105, {workspace: PEN, project: PEN_PROJECT, owner: HOLDING_OWNER})}
insert into public.resource_scope_bindings(workspace_id,resource_kind,resource_id,audience,max_audience,seat_owner_id,project_id)
  values('${WS}','document','${U(103)}','seat-private','seat-private','${OTHER}','${PROJECT}');
`;

export const projectionContractSql = `
${projectionParitySql}
do $test$
begin
  if (select count(*) from serai_projection.resource_version_heads) <> 6
    then raise exception 'backfill did not produce exactly one pointer per lineage'; end if;
  if (select id from public.resource_version_heads where resource_id='${U(100)}') <> '${U(501)}'
    then raise exception 'latest version lost to a newer timestamp'; end if;
  if (select count(*) from public.resource_version_heads where created_at < '2011-01-01') <> 1
    then raise exception 'old but current resource was lost'; end if;
  if not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname='resource_version_heads' and 'security_invoker=true'=any(c.reloptions))
    then raise exception 'public view lost invoker security'; end if;
  if has_table_privilege('authenticated','serai_projection.resource_version_heads','INSERT,UPDATE,DELETE,TRUNCATE')
    or has_table_privilege('service_role','serai_projection.resource_version_heads','INSERT,UPDATE,DELETE,TRUNCATE')
    or has_function_privilege('authenticated','serai_projection.sync_resource_version_heads()','EXECUTE')
    or has_function_privilege('service_role','serai_projection.sync_resource_version_heads()','EXECUTE')
    then raise exception 'projection has an application write/execute path'; end if;
end;
$test$;
begin;
set local role authenticated;
set local request.jwt.claim.sub='${VIEWER}';
set local serai.viewer_project_id='${PROJECT}';
${projectionParitySql}
do $test$
begin
  if (select count(*) from public.resource_version_heads) <> 2
    or (select count(*) from serai_projection.resource_version_heads) <> 2
    then raise exception 'viewer/public-or-direct pointer membership differs from project and global authorization'; end if;
  begin
    update serai_projection.resource_version_heads set version=99;
    raise exception 'authenticated pointer mutation succeeded';
  exception when insufficient_privilege then null;
  end;
end;
$test$;
commit;
begin;
set local role authenticated;
set local request.jwt.claim.sub='${OTHER}';
set local serai.viewer_project_id='${PROJECT}';
${projectionParitySql}
do $test$
begin
  if exists(select 1 from public.resource_version_heads)
    or exists(select 1 from serai_projection.resource_version_heads)
    then raise exception 'outsider can see ledger or direct pointer metadata'; end if;
end;
$test$;
commit;
-- Re-authorizing a resource must not require rebuilding the pointer. Historical
-- row project_id is deliberately not the current resource's access authority.
begin;
update public.documents set project_id='${PROJECT_2}' where id='${U(100)}';
set local role authenticated;
set local request.jwt.claim.sub='${VIEWER}';
set local serai.viewer_project_id='${PROJECT}';
${projectionParitySql}
do $test$ begin
  if exists(select 1 from public.resource_version_heads where resource_id='${U(100)}')
    or exists(select 1 from serai_projection.resource_version_heads where resource_id='${U(100)}')
    then raise exception 'resource move retained access through historical project'; end if;
end; $test$;
set local serai.viewer_project_id='${PROJECT_2}';
${projectionParitySql}
do $test$ begin
  if not exists(select 1 from public.resource_version_heads where resource_id='${U(100)}')
    then raise exception 'resource move failed to authorize its new current project'; end if;
end; $test$;
rollback;
-- The underlying base-table policy remains authoritative even if it later adds
-- a restriction that the projection policy has not learned yet.
begin;
create policy fixture_restrict_head on public.resource_versions as restrictive for select to authenticated
  using(resource_id <> '${U(100)}');
set local role authenticated;
set local request.jwt.claim.sub='${VIEWER}';
set local serai.viewer_project_id='${PROJECT}';
${projectionParitySql}
do $test$ begin
  if exists(select 1 from public.resource_version_heads where resource_id='${U(100)}')
    then raise exception 'base-table restrictive policy bypassed'; end if;
end; $test$;
rollback;
-- Append, no-op update and replay all preserve a single current pointer.
begin;
set local role service_role;
${appendVersion(510, 100)}
${appendVersion(510, 100)}
update public.resource_versions set owner_id=owner_id where resource_id='${U(100)}';
${projectionParitySql}
do $test$ begin
  if (select version from public.resource_version_heads where resource_id='${U(100)}') <> 3
    then raise exception 'append/replay projection drift'; end if;
end; $test$;
commit;
begin;
${appendVersion(511, 100)}
${projectionParitySql}
rollback;
do $test$ begin
  if (select version from public.resource_version_heads where resource_id='${U(100)}') <> 3
    then raise exception 'rolled-back append leaked a pointer'; end if;
end; $test$;
-- Real admitted claim re-home shape, under the exact current WORM guard.
begin;
set local serai.allow_version_ledger_rehome='on';
update public.resource_versions set workspace_id='${WS}',project_id='${PROJECT}',owner_id='${OWNER}' where workspace_id='${PEN}';
update public.documents set workspace_id='${WS}',project_id='${PROJECT}' where workspace_id='${PEN}';
${projectionParitySql}
do $test$ begin
  if exists(select 1 from serai_projection.resource_version_heads where workspace_id='${PEN}')
    or (select count(*) from serai_projection.resource_version_heads where resource_id='${U(105)}' and workspace_id='${WS}') <> 1
    then raise exception 'claim re-home left an old or duplicate pointer'; end if;
end; $test$;
commit;
-- A blocked ledger mutation cannot change the projection.
do $test$ begin
  begin
    update public.resource_versions set snapshot='{"forbidden":true}' where id='${U(510)}';
    raise exception 'WORM rewrite unexpectedly succeeded';
  exception when check_violation then null;
  end;
  begin
    delete from public.resource_versions where id='${U(510)}';
    raise exception 'unguarded delete unexpectedly succeeded';
  exception when check_violation then null;
  end;
end; $test$;
${projectionParitySql}
begin;
set local serai.allow_version_ledger_delete='on';
delete from public.resource_versions where id='${U(510)}';
${projectionParitySql}
do $test$ begin
  if (select id from public.resource_version_heads where resource_id='${U(100)}') <> '${U(501)}'
    then raise exception 'guarded head deletion did not reveal predecessor'; end if;
end; $test$;
rollback;
${projectionParitySql}
begin;
set local serai.allow_version_ledger_delete='on';
delete from public.resource_versions where resource_id='${U(100)}';
${projectionParitySql}
do $test$ begin
  if exists(select 1 from serai_projection.resource_version_heads where resource_id='${U(100)}')
    then raise exception 'guarded lineage delete left a pointer'; end if;
end; $test$;
commit;
begin;
set local serai.allow_version_ledger_delete='on';
delete from public.workspaces where id='${WS_OTHER}';
${projectionParitySql}
do $test$ begin
  if exists(select 1 from serai_projection.resource_version_heads where workspace_id='${WS_OTHER}')
    then raise exception 'workspace cascade left a pointer'; end if;
end; $test$;
commit;
begin;
set local serai.allow_version_ledger_delete='on';
truncate public.resource_versions;
do $test$ begin
  if exists(select 1 from serai_projection.resource_version_heads)
    then raise exception 'guarded truncate left a pointer'; end if;
end; $test$;
rollback;
${projectionParitySql}
begin;
set local serai.allow_version_ledger_delete='on';
truncate public.resource_versions;
commit;
do $test$ begin
  if exists(select 1 from serai_projection.resource_version_heads)
    then raise exception 'committed truncate left a pointer'; end if;
end; $test$;
select 'resource-version-head projection SQL contract passed' as result;
`;

// Fixture loading bypasses ONLY the old WORM trigger to keep large read-cost
// experiments practical. IDs/parents/hashes form valid chains; restore the
// trigger before installing the exact migration. This does not measure writes.
export function seedLongLineages(lineages, depth) {
  if (!Number.isInteger(lineages) || !Number.isInteger(depth) || lineages < 1 || depth < 1) throw new Error("Invalid fixture dimensions");
  return `${seedProjectionScope}
insert into public.documents(id,workspace_id,project_id,scope)
select md5('resource-'||i)::uuid,'${WS}','${PROJECT}','project' from generate_series(1,${lineages})i;
alter table public.resource_versions disable trigger resource_versions_chain_guard;
insert into public.resource_versions(id,workspace_id,project_id,owner_id,scope,resource_kind,resource_id,
  resource_name,version,operation,status,parent_version_id,source_receipt_ids,content_hash,previous_content_hash,
  snapshot,change_summary,created_at)
select md5('version-'||i||'-'||v)::uuid,'${WS}','${PROJECT}','${OWNER}','project','document',md5('resource-'||i)::uuid,
  'fixture-'||i,v,'update','active',case when v=1 then null else md5('version-'||i||'-'||(v-1))::uuid end,
  '{}','hash-'||i||'-'||v,case when v=1 then null else 'hash-'||i||'-'||(v-1) end,
  jsonb_build_object('body',repeat(md5(i::text),12)),'read-cost fixture',timestamptz '2020-01-01'+(i%5)*interval '1 microsecond'
from generate_series(1,${lineages})i cross join generate_series(1,${depth})v;
alter table public.resource_versions enable trigger resource_versions_chain_guard;
analyze public.resource_versions;`;
}

export function headReadQuery(relation = "resource_version_heads", pageSize = 1000) {
  return `select * from public.${relation} where workspace_id='${WS}'
    and (project_id is null or project_id='${PROJECT}')
    order by resource_kind,resource_id limit ${pageSize}`;
}
