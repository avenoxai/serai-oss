import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const migration = readFileSync(
  join(import.meta.dirname, "../../../supabase/migrations/20260912021243_graph_version_head_continuation.sql"),
  "utf8"
);
const baseEnv = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const available = ["initdb", "pg_ctl", "psql"].every((binary) =>
  spawnSync(binary, ["--version"], { env: baseEnv, stdio: "ignore" }).status === 0
) && (process.getuid?.() ?? 1) !== 0;
const U = (n: number, group = "8000") => `00000000-0000-4000-${group}-${String(n).padStart(12, "0")}`;
const WS = U(1), PROJECT = U(2), PROJECT_2 = U(3), OWNER = U(4), VIEWER = U(5), OTHER = U(6), ADMIN = U(7);
let root = "";
let args: string[] = [];
let childEnv: NodeJS.ProcessEnv = baseEnv;

function run(binary: string, argv: string[], input?: string): string {
  try {
    return execFileSync(binary, argv, { input, env: childEnv, encoding: "utf8", timeout: 90_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(String((error as { stderr?: unknown }).stderr ?? error));
  }
}
const sql = (statement: string) => run("psql", args, statement);
async function sqlAsync(statement: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("psql", args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("psql fixture timed out")); }, 90_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr || `psql exited ${code}`));
    });
    child.stdin.end(statement);
  });
}
const auth = (user: string, statement: string, role = "authenticated") =>
  `begin; set local role ${role}; set local request.jwt.claim.sub='${user}'; set local request.jwt.claim.role='${role}'; ${statement}; commit;`;

const targetTables = [
  "memories", "skill_candidates", "skill_packages", "tool_catalog_entries", "context_sources",
  "documents", "facts", "integration_connections", "mcp_connections"
];

function seedScope(): void {
  sql(`truncate public.workspaces cascade;
    insert into public.workspaces(id,owner_id) values('${WS}','${OWNER}');
    insert into public.projects(id,workspace_id,owner_id) values
      ('${PROJECT}','${WS}','${OWNER}'),('${PROJECT_2}','${WS}','${OWNER}');
    insert into public.workspace_members(workspace_id,user_id,role,status)
      values('${WS}','${VIEWER}','viewer','active'),('${WS}','${ADMIN}','admin','active');`);
}

function seedDocuments(count: number): void {
  sql(`insert into public.documents(id,workspace_id,project_id,scope)
    select ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project'
      from generate_series(1,${count}) i;
    insert into public.resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
    select ('20000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project','document',
      ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,1
      from generate_series(1,${count}) i;`);
}

async function seedDocumentsAsync(count: number): Promise<void> {
  await sqlAsync(`insert into public.documents(id,workspace_id,project_id,scope)
    select ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project'
      from generate_series(1,${count}) i;
    insert into public.resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
    select ('20000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project','document',
      ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,1
      from generate_series(1,${count}) i;`);
}

function page(projectId = PROJECT, offset = 0, digest?: string, user = VIEWER): {
  status: "ok" | "stale"; digest: string | null; heads: Record<string, string>; hasMore: boolean; nextOffset: number | null;
} {
  const expected = digest ? `'${digest}'` : "null";
  return JSON.parse(sql(auth(user,
    `select public.graph_version_head_page('${WS}','${projectId}',${offset},300,${expected})`
  )));
}

async function collectAsync(count: number): Promise<Record<string, string>> {
  await seedDocumentsAsync(count);
  const execute = async (offset: number, expected?: string) => JSON.parse(await sqlAsync(auth(VIEWER,
    `select public.graph_version_head_page('${WS}','${PROJECT}',${offset},300,${expected ? `'${expected}'` : "null"})`
  ))) as ReturnType<typeof page>;
  let current = await execute(0);
  const digest = current.digest!;
  const heads = { ...current.heads };
  while (current.hasMore) {
    current = await execute(current.nextOffset!, digest);
    Object.assign(heads, current.heads);
  }
  return heads;
}

describe.skipIf(!available)("graph version-head continuation on disposable PostgreSQL", () => {
  beforeAll(() => {
    root = mkdtempSync("/tmp/serai-graph-head-pg-");
    childEnv = { ...baseEnv, HOME: root, USERPROFILE: root, TMPDIR: root };
    run("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", ["-D", join(root, "data"), "-l", join(root, "postgres.log"), "-o", `-F -p 55449 -k ${root} -c listen_addresses=''`, "-w", "start"]);
    args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", root, "-p", "55449", "-U", "postgres", "-d", "postgres"];
    const tableDdl = targetTables.map((name) => `create table public.${name}(
      id uuid primary key, workspace_id uuid not null references public.workspaces(id) on delete cascade,
      project_id uuid references public.projects(id) on delete cascade, scope text not null
    );`).join("\n");
    sql(`create role authenticated; create role anon; create role service_role bypassrls;
      create schema auth; create schema authz; create schema extensions;
      create extension pgcrypto with schema extensions;
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      create table public.workspaces(id uuid primary key, owner_id uuid not null);
      create table public.workspace_members(id uuid primary key default extensions.gen_random_uuid(),
        workspace_id uuid not null references public.workspaces(id) on delete cascade,
        user_id uuid not null, role text not null, status text not null, unique(workspace_id,user_id));
      create table public.projects(id uuid primary key, workspace_id uuid not null references public.workspaces(id) on delete cascade, owner_id uuid not null);
      ${tableDdl}
      create table public.resource_scope_bindings(id uuid primary key default extensions.gen_random_uuid(),
        workspace_id uuid not null references public.workspaces(id) on delete cascade, resource_kind text not null,
        resource_id text not null, audience text not null, max_audience text, seat_owner_id uuid, crew_id uuid, project_id uuid,
        unique(workspace_id,resource_kind,resource_id));
      create table public.resource_share_grants(id uuid primary key default extensions.gen_random_uuid(),
        workspace_id uuid not null references public.workspaces(id) on delete cascade, resource_kind text not null,
        resource_id text not null, grantee_workspace_id uuid not null, grantee_owner_id uuid, permission text not null,
        status text not null, expires_at timestamptz not null, revoked_at timestamptz);
      create table public.resource_crew_members(id uuid primary key default extensions.gen_random_uuid(),
        workspace_id uuid not null references public.workspaces(id) on delete cascade, crew_id uuid not null, owner_id uuid not null);
      create table public.resource_versions(id uuid primary key, workspace_id uuid not null references public.workspaces(id) on delete cascade,
        project_id uuid references public.projects(id) on delete cascade, scope text not null, resource_kind text not null,
        resource_id uuid not null, version integer not null);
      create index resource_versions_workspace_resource_idx on public.resource_versions(workspace_id,resource_kind,resource_id,version desc);
      create index resource_share_grants_resource_idx on public.resource_share_grants(resource_kind,resource_id,status);
      create index resource_share_grants_grantee_idx on public.resource_share_grants(grantee_workspace_id,grantee_owner_id,status);
      create index resource_crew_members_crew_idx on public.resource_crew_members(crew_id);
      create index resource_crew_members_owner_idx on public.resource_crew_members(workspace_id,owner_id);
      create function public.share_permission_covers(granted text, required text) returns boolean language sql immutable as $$
        select granted='admin' or granted=required or (granted='write' and required='read') $$;
      create function authz.has_workspace_role(target uuid, required text) returns boolean language sql stable security definer set search_path=public as $$
        select exists(select 1 from workspaces w where w.id=target and w.owner_id=auth.uid())
          or exists(select 1 from workspace_members m where m.workspace_id=target and m.user_id=auth.uid() and m.status='active'
            and (required='viewer' or m.role in ('owner','admin'))) $$;
      create function authz.can_admin_workspace(target uuid) returns boolean language sql stable security definer set search_path=public as $$
        select authz.has_workspace_role(target,'admin') $$;
      create function authz.can_read_workspace(target uuid) returns boolean language sql stable security definer set search_path=public as $$
        select authz.has_workspace_role(target,'viewer') $$;
      create function authz.can_read_resource(target_workspace_id uuid,target_resource_kind text,target_resource_id text,
        target_project_id uuid default null,required_permission text default 'read') returns boolean
        language sql stable security definer set search_path=public as $$
        with marking as (select * from resource_scope_bindings b where b.workspace_id=target_workspace_id
          and b.resource_kind=target_resource_kind and b.resource_id=target_resource_id limit 1)
        select exists(select 1 from workspaces w where w.id=target_workspace_id and w.owner_id=auth.uid())
          or (authz.can_admin_workspace(target_workspace_id) and not exists(select 1 from marking where max_audience is not null and max_audience<>'workspace-shared'))
          or exists(select 1 from resource_share_grants g where g.workspace_id=target_workspace_id and g.resource_kind=target_resource_kind
            and g.resource_id=target_resource_id and g.status='active' and g.revoked_at is null and g.expires_at>now()
            and not exists(select 1 from marking where max_audience is not null)
            and authz.can_read_workspace(g.grantee_workspace_id) and (g.grantee_owner_id is null or g.grantee_owner_id=auth.uid())
            and share_permission_covers(g.permission,required_permission))
          or exists(select 1 from marking m where
            (m.seat_owner_id=auth.uid() and authz.can_read_workspace(target_workspace_id))
            or (m.audience='workspace-shared' and authz.can_read_workspace(target_workspace_id))
            or (m.audience='project-shared' and authz.can_read_workspace(target_workspace_id)
              and current_setting('serai.viewer_project_id',true)=m.project_id::text)
            or (m.audience='seat-crew' and exists(select 1 from resource_crew_members c where c.workspace_id=target_workspace_id
              and c.crew_id=m.crew_id and c.owner_id=auth.uid())))
          or (not exists(select 1 from marking) and authz.can_read_workspace(target_workspace_id)
            and (target_project_id is null or current_setting('serai.viewer_project_id',true)=target_project_id::text)) $$;
      create function authz.can_read_resource_version(uuid,text,uuid,uuid default null) returns boolean language sql stable security definer
        set search_path=public as $$ select false $$;
      alter table public.resource_versions enable row level security;
      create policy read_resource_versions on public.resource_versions for select to authenticated
        using(authz.can_read_resource_version(workspace_id,resource_kind,resource_id,project_id));
      create view public.resource_version_heads with (security_invoker=true) as
        select distinct on(workspace_id,resource_kind,resource_id) * from public.resource_versions
        order by workspace_id,resource_kind,resource_id,version desc;
      grant usage on schema public,auth,authz,extensions to authenticated,anon,service_role;
      grant select on all tables in schema public to authenticated,service_role;
      grant select on public.resource_version_heads to authenticated,service_role;
      grant execute on all functions in schema authz to authenticated,service_role;
      alter system set track_functions='all'; select pg_reload_conf();
      ${migration}`);
  }, 90_000);

  afterAll(() => {
    if (!root) return;
    try { run("pg_ctl", ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"]); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  beforeEach(seedScope);

  it.each([301, 600, 601])("recovers all %i readable heads exactly once", async (count) => {
    const heads = await collectAsync(count);
    expect(Object.keys(heads)).toHaveLength(count);
    expect(new Set(Object.values(heads))).toHaveLength(count);
  }, 90_000);

  it("filters a private 305-head lexical prefix before applying the 300-row output cap", () => {
    sql(`insert into documents(id,workspace_id,project_id,scope)
      select ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project' from generate_series(10,314)i;
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
      select ('01000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'${WS}','${PROJECT}','project','document',
        ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,1 from generate_series(10,314)i;
      insert into resource_scope_bindings(workspace_id,resource_kind,resource_id,audience,max_audience,seat_owner_id,project_id)
      select '${WS}','document',('00000000-0000-4000-8000-'||lpad(i::text,12,'0')),'seat-private','seat-private','${OTHER}','${PROJECT}'
        from generate_series(10,314)i;
      insert into documents(id,workspace_id,project_id,scope) values('${U(900,"b000")}','${WS}','${PROJECT}','project');
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
        values('${U(901,"b000")}','${WS}','${PROJECT}','project','document','${U(900,"b000")}',1);`);
    const result = page();
    expect(result.heads).toEqual({ [`document:${U(900,"b000")}`]: U(901,"b000") });
    expect(JSON.stringify(result)).not.toContain(U(10));
  });

  it("uses current target scope, supports both skill origins, and excludes ambiguous skill collisions", () => {
    const kinds = [
      ["memory","memories"],["tool","tool_catalog_entries"],["context-source","context_sources"],
      ["document","documents"],["fact","facts"],["integration","integration_connections"],["mcp-connection","mcp_connections"]
    ] as const;
    let n = 20;
    for (const [kind, table] of kinds) {
      sql(`insert into ${table}(id,workspace_id,project_id,scope) values('${U(n)}','${WS}','${PROJECT}','project');
        insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
          values('${U(n+1000)}','${WS}','${PROJECT}','project','${kind}','${U(n)}',1);`);
      n += 1;
    }
    const candidate = U(40), pkg = U(41), collision = U(42);
    sql(`insert into skill_candidates(id,workspace_id,project_id,scope) values('${candidate}','${WS}','${PROJECT}','project'),('${collision}','${WS}','${PROJECT}','project');
      insert into skill_packages(id,workspace_id,project_id,scope) values('${pkg}','${WS}','${PROJECT}','project'),('${collision}','${WS}','${PROJECT}','project');
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version) values
        ('${U(1040)}','${WS}','${PROJECT}','project','skill','${candidate}',1),
        ('${U(1041)}','${WS}','${PROJECT}','project','skill','${pkg}',1),
        ('${U(1042)}','${WS}','${PROJECT}','project','skill','${collision}',1);
      insert into documents(id,workspace_id,project_id,scope) values('${U(50)}','${WS}','${PROJECT_2}','project');
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
        values('${U(1050)}','${WS}','${PROJECT}','project','document','${U(50)}',1);`);
    const p1 = page();
    expect(p1.heads).toHaveProperty(`skill:${candidate}`);
    expect(p1.heads).toHaveProperty(`skill:${pkg}`);
    expect(p1.heads).not.toHaveProperty(`skill:${collision}`);
    expect(p1.heads).not.toHaveProperty(`document:${U(50)}`);
    expect(page(PROJECT_2).heads).toHaveProperty(`document:${U(50)}`);
  });

  it("preserves explicit orphan-history authority while graph pages exclude missing targets", () => {
    const orphan = U(60), version = U(1060);
    sql(`insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
      values('${version}','${WS}','${PROJECT}','project','document','${orphan}',1);`);
    expect(sql(auth(VIEWER, `set local serai.viewer_project_id='${PROJECT}'; select count(*) from resource_versions where id='${version}'`))).toBe("0");
    expect(sql(auth(OWNER, `set local serai.viewer_project_id='${PROJECT}'; select count(*) from resource_versions where id='${version}'`))).toBe("1");
    sql(`insert into resource_scope_bindings(workspace_id,resource_kind,resource_id,audience,project_id)
      values('${WS}','document','${orphan}','project-shared','${PROJECT}')`);
    expect(sql(auth(VIEWER, `set local serai.viewer_project_id='${PROJECT}'; select count(*) from resource_versions where id='${version}'`))).toBe("1");
    expect(page().heads).not.toHaveProperty(`document:${orphan}`);
  });

  it("applies private, crew, active, revoked and expired grant visibility inside one page", () => {
    const ids = [70,71,72,73,74].map((value) => U(value));
    sql(`insert into documents(id,workspace_id,project_id,scope) select x,'${WS}','${PROJECT}','project' from unnest(array[${ids.map(id=>`'${id}'::uuid`).join(",")}])x;
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version)
        select extensions.gen_random_uuid(),'${WS}','${PROJECT}','project','document',x,1 from unnest(array[${ids.map(id=>`'${id}'::uuid`).join(",")}])x;
      insert into resource_scope_bindings(workspace_id,resource_kind,resource_id,audience,max_audience,seat_owner_id,crew_id,project_id) values
        ('${WS}','document','${ids[0]}','seat-private','seat-private','${OTHER}',null,'${PROJECT}'),
        ('${WS}','document','${ids[1]}','seat-crew',null,null,'${U(700)}','${PROJECT}'),
        ('${WS}','document','${ids[2]}','seat-private',null,'${OTHER}',null,'${PROJECT}'),
        ('${WS}','document','${ids[3]}','seat-private',null,'${OTHER}',null,'${PROJECT}'),
        ('${WS}','document','${ids[4]}','seat-private',null,'${OTHER}',null,'${PROJECT}');
      insert into resource_crew_members(workspace_id,crew_id,owner_id) values('${WS}','${U(700)}','${VIEWER}');
      insert into resource_share_grants(workspace_id,resource_kind,resource_id,grantee_workspace_id,grantee_owner_id,permission,status,expires_at,revoked_at) values
        ('${WS}','document','${ids[2]}','${WS}','${VIEWER}','read','active',now()+interval '1 hour',null),
        ('${WS}','document','${ids[3]}','${WS}','${VIEWER}','read','revoked',now()+interval '1 hour',now()),
        ('${WS}','document','${ids[4]}','${WS}','${VIEWER}','read','active',now()-interval '1 hour',null);`);
    const heads = page().heads;
    expect(heads).not.toHaveProperty(`document:${ids[0]}`);
    expect(heads).toHaveProperty(`document:${ids[1]}`);
    expect(heads).toHaveProperty(`document:${ids[2]}`);
    expect(heads).not.toHaveProperty(`document:${ids[3]}`);
    expect(heads).not.toHaveProperty(`document:${ids[4]}`);
    for (const [index, expected] of [false, true, true, false, false].entries()) {
      const direct = sql(auth(VIEWER,
        `set local serai.viewer_project_id='${PROJECT}'; select authz.can_read_resource('${WS}','document','${ids[index]}','${PROJECT}','read')`
      ));
      expect(direct).toBe(expected ? "t" : "f");
      expect(Object.hasOwn(heads, `document:${ids[index]}`)).toBe(expected);
    }
  });

  it("matches owner/admin max-audience rules and rejects direct-helper scope abuse", () => {
    const open = U(80), capped = U(81);
    sql(`insert into documents(id,workspace_id,project_id,scope) values
      ('${open}','${WS}','${PROJECT}','project'),('${capped}','${WS}','${PROJECT}','project');
      insert into resource_versions(id,workspace_id,project_id,scope,resource_kind,resource_id,version) values
      ('${U(1080)}','${WS}','${PROJECT}','project','document','${open}',1),
      ('${U(1081)}','${WS}','${PROJECT}','project','document','${capped}',1);
      insert into resource_scope_bindings(workspace_id,resource_kind,resource_id,audience,max_audience,seat_owner_id,project_id)
      values('${WS}','document','${capped}','seat-private','seat-private','${OTHER}','${PROJECT}')`);
    expect(page(PROJECT, 0, undefined, ADMIN).heads).toHaveProperty(`document:${open}`);
    expect(page(PROJECT, 0, undefined, ADMIN).heads).not.toHaveProperty(`document:${capped}`);
    expect(page(PROJECT, 0, undefined, OWNER).heads).toHaveProperty(`document:${capped}`);
    expect(() => sql(auth(OTHER,
      `select authz.graph_version_head_page_authorized('${WS}','${PROJECT}',0,300,null)`
    ))).toThrow(/not authorized/);
    expect(() => sql(auth(VIEWER,
      `select authz.graph_version_head_page_authorized('${WS}','${U(9999)}',0,300,null)`
    ))).toThrow(/not authorized/);
    expect(() => sql(auth(VIEWER,
      `select authz.graph_version_head_page_authorized('${WS}','${PROJECT}',0,300,null)`, "anon"
    ))).toThrow(/permission denied/);
  });

  it("returns no rows on digest mismatch and seals direct RPC execution", () => {
    seedDocuments(2);
    const first = page();
    const stale = page(PROJECT, 0, "0".repeat(64));
    expect(stale).toMatchObject({ status: "stale", heads: {}, hasMore: false, digest: null });
    expect(() => sql(auth(VIEWER, `select graph_version_head_page('${WS}','${PROJECT}',0,301,null)`))).toThrow(/outside the supported range/);
    expect(() => sql(auth(VIEWER, `select graph_version_head_page('${WS}','${PROJECT}',100001,300,null)`))).toThrow(/outside the supported range/);
    expect(() => sql(auth(VIEWER, `select graph_version_head_page('${WS}','${U(9999)}',0,300,null)`))).toThrow(/not authorized/);
    expect(() => sql(auth(VIEWER, `select graph_version_head_page('${WS}','${PROJECT}',0,300,null)`, "anon"))).toThrow(/permission denied/);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([301, 1200, 10000])("benchmarks %i heads with p50/p95 and captures 10k EXPLAIN evidence", async (count) => {
    await seedDocumentsAsync(count);
    sql("analyze public.documents; analyze public.resource_versions; select pg_stat_reset()");
    const measured = JSON.parse(await sqlAsync(auth(VIEWER, `
      create temporary table graph_bench_sample(ms double precision) on commit drop;
      do $$ declare started timestamptz; i integer; begin
        for i in 1..3 loop
          started := clock_timestamp();
          perform public.graph_version_head_page('${WS}','${PROJECT}',0,300,null);
          insert into graph_bench_sample values(extract(epoch from clock_timestamp()-started)*1000);
        end loop;
      end $$;
      select json_build_object('p50Ms',percentile_cont(0.5) within group(order by ms),
        'p95Ms',percentile_cont(0.95) within group(order by ms)) from graph_bench_sample;
    `))) as { p50Ms: number; p95Ms: number };
    expect(Number.isFinite(measured.p50Ms)).toBe(true);
    expect(measured.p95Ms).toBeGreaterThanOrEqual(measured.p50Ms);
    let explainEvidence = "";
    if (count === 10000) {
      const explain = sql(auth(VIEWER,
        `explain (analyze,buffers,format json) select public.graph_version_head_page('${WS}','${PROJECT}',0,300,null)`
      ));
      expect(explain).toContain("Execution Time");
      explainEvidence = ` EXPLAIN_SHA256=${createHash("sha256").update(explain).digest("hex")} EXPLAIN_BYTES=${Buffer.byteLength(explain)}`;
      const functionProfile = sql(`select coalesce(json_agg(profile order by total_time desc),'[]'::json) from (
        select funcname,calls,round(total_time::numeric,3) as total_time,round(self_time::numeric,3) as self_time
          from pg_stat_user_functions
         where funcname in ('graph_version_head_page','can_read_resource_version','can_read_resource','can_read_workspace','has_workspace_role')
      ) profile`);
      explainEvidence += ` FUNCTION_PROFILE=${functionProfile}`;
    }
    console.info(`GRAPH_VERSION_HEAD_BENCHMARK count=${count} ${JSON.stringify(measured)}${explainEvidence}`);
  }, 90_000);

  it("enforces the function statement timeout with actual database cancellation", () => {
    seedDocuments(1);
    sql(`create or replace function authz.can_read_workspace(target uuid) returns boolean
      language plpgsql stable security definer set search_path=public as $$ begin perform pg_sleep(2); return true; end $$;`);
    const start = performance.now();
    expect(() => sql(auth(VIEWER,
      `set local statement_timeout='1250ms'; select public.graph_version_head_page('${WS}','${PROJECT}',0,300,null)`
    ))).toThrow(/canceling statement due to statement timeout/);
    expect(performance.now()-start).toBeLessThan(1800);
  }, 10_000);
});
