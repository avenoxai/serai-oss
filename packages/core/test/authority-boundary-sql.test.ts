import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SupabaseClient } from "@supabase/supabase-js";
import { SupabaseHubStore, createSupabaseStoreContext } from "../src/supabase-store.js";
import { createDemoDataset } from "../src/fixtures.js";
import { decideApproval, expireApproval } from "../src/supabase/repositories/approvals.js";
import { promoteAgentEnrollmentScope } from "../src/supabase/repositories/workspace.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
// Pure classification only: importing this module never invokes its live entrypoint.
// @ts-expect-error Repository guard is a JavaScript module without declarations.
import { classifyDefinerAcl } from "../../../scripts/check-definer-acl.mjs";

const migrationRoot = join(import.meta.dirname, "../../../supabase/migrations");
const migration = readFileSync(join(migrationRoot, "20260908000100_authority_boundary.sql"), "utf8");
const initial = readFileSync(join(migrationRoot, "20260516000100_initial_hub_schema.sql"), "utf8");
// No runtime credentials, TCP listener, or real HOME. Uses the owning tables' canonical DDL
// plus their approval-column additions; unrelated domains and hosted Supabase extensions
// are deliberately absent. This executes the actual migration and real Postgres ACL/CAS.
const env = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const available = ["initdb", "pg_ctl", "psql"].every(binary => spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0)
  && (process.getuid?.() ?? 1) !== 0;
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WS = U(1), PROJECT = U(2), OWNER = U(3), EDITOR = U(4), ACTOR = U(5), ADMIN_ACTOR = U(6), APPROVAL = U(7), RECEIPT = U(8);
let root = "";
let args: string[];
let childEnv: NodeJS.ProcessEnv;
function run(binary: string, argv: string[], input?: string): string {
  try { return execFileSync(binary, argv, { input, env: childEnv, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }).trim(); }
  catch (error) { throw new Error(String((error as { stderr?: unknown }).stderr ?? error)); }
}
const sql = (statement: string) => run("psql", args, statement);
const auth = (user: string, statement: string, role = "authenticated") =>
  `begin; set local role ${role}; set local request.jwt.claim.sub = '${user}'; set local request.jwt.claim.role = '${role}'; ${statement}; commit;`;
const request = (overrides: Record<string, unknown> = {}) => ({ id: APPROVAL, workspace_id: WS, project_id: PROJECT,
  actor_id: ACTOR, tool_name: "test.external", reason: "fixture", risk: "external", status: "pending", input_hash: "exact-input",
  expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...overrides });
const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
const create = (overrides: Record<string, unknown> = {}) => `select (public.approval_request_create(${literal(request(overrides))})).id`;
const binding = () => ({ workspace_id: WS, project_id: PROJECT, actor_id: ACTOR, session_id: null, surface: null,
  run_id: null, tool_name: "test.external", risk: "external", input_hash: "exact-input", request_hash: null });
const reserve = (reservation = U(10), patch: Record<string, unknown> = {}) =>
  `select (public.approval_reserve('${APPROVAL}', '${reservation}', ${literal({ ...binding(), ...patch })})).id`;
const decide = (decision = "approved", actor = ADMIN_ACTOR, override = false, receipt = RECEIPT) =>
  `select (public.approval_decide('${APPROVAL}', '${WS}', '${PROJECT}', '${actor}', '${decision}', '${receipt}', 'fixture decision', ${override})).status`;
function seedReceipt(id = RECEIPT, actor = ADMIN_ACTOR) {
  sql(`insert into tool_call_receipts(id,workspace_id,project_id,owner_id,scope,actor_id,approval_id,tool_name,risk,input_hash,receipt_hash,status)
    values('${id}','${WS}','${PROJECT}','${OWNER}','project','${actor}','${APPROVAL}','hub_decide_approval','write','fixture','fixture','executed')`);
}

describe.skipIf(!available)("authority boundary on disposable PostgreSQL", () => {
  beforeAll(() => {
    root = mkdtempSync("/tmp/serai-authz-pg-");
    childEnv = { ...env, HOME: root, USERPROFILE: root, TMPDIR: root };
    run("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", ["-D", join(root, "data"), "-l", join(root, "postgres.log"), "-o", `-F -p 55439 -k ${root} -c listen_addresses=''`, "-w", "start"]);
    args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", root, "-p", "55439", "-U", "postgres", "-d", "postgres"];
    const enums = [...initial.matchAll(/create type [\s\S]*?;/g)].map(m => m[0]).join("\n");
    const tables = ["workspaces", "workspace_members", "projects", "agent_identities", "sessions", "approval_requests", "tool_call_receipts"]
      .map(name => initial.match(new RegExp(`create table ${name} \\([\\s\\S]*?\\n\\);`))![0]).join("\n");
    const runtime = readFileSync(join(migrationRoot, "20260518000200_runtime_store_invocation_handoffs.sql"), "utf8");
    const trust = readFileSync(join(migrationRoot, "20260525000500_tool_trust_presets.sql"), "utf8");
    sql(`create role authenticated; create role anon; create role service_role bypassrls;
      create schema auth; create schema authz;
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create function auth.role() returns text language sql as $$ select current_setting('request.jwt.claim.role', true) $$;
      ${enums} ${tables}
      create table agent_enrollments(id uuid primary key, agent_id uuid references agent_identities(id) on delete cascade,
        token_hash text unique, status text, revoked_at timestamptz);
      create table runs(id uuid primary key); create table policy_decision_events(id uuid primary key);
      ${runtime.match(/alter table approval_requests[\s\S]*?;/)![0]}
      ${trust.match(/alter table approval_requests[\s\S]*?;/)![0]}
      alter table approval_requests add column consumption_reservation_id uuid;
      create unique index approval_reservation_fixture on approval_requests(consumption_reservation_id);
      create function authz.can_read_workspace(target uuid) returns boolean language sql security definer set search_path = public as $$
        select exists(select 1 from workspaces where id = target and owner_id = auth.uid())
          or exists(select 1 from workspace_members where workspace_id = target and user_id = auth.uid() and status = 'active') $$;
      grant usage on schema public, auth, authz to authenticated, anon, service_role;
      grant all on all tables in schema public to authenticated, service_role;
      grant update (status) on approval_requests to authenticated;
      grant update (owner_id) on agent_identities to authenticated;
      alter table agent_identities enable row level security; alter table approval_requests enable row level security;
      create policy "read agents" on agent_identities for select using (authz.can_read_workspace(workspace_id));
      create policy "write agents" on agent_identities for all using (authz.can_read_workspace(workspace_id));
      create policy "read approvals" on approval_requests for select using (authz.can_read_workspace(workspace_id));
      create policy "write approvals" on approval_requests for all using (authz.can_read_workspace(workspace_id));
      ${runtime.match(/alter table tool_call_receipts[\s\S]*?;/)![0]}
      alter table tool_call_receipts add column safe_summary jsonb;
      create schema extensions; create extension pgcrypto with schema extensions;
      grant usage on schema extensions to service_role;
      ${migration}
      ${readFileSync(join(migrationRoot, "20260827190000_receipt_predecessor_lookup_indexed.sql"), "utf8")}
      ${readFileSync(join(migrationRoot, "20260918000100_atomic_approval_decision_receipt.sql"), "utf8")}`);
  }, 60_000);
  afterAll(() => {
    if (!root) return;
    try { run("pg_ctl", ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"]); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2030-01-01T00:00:00.000Z");
    sql(`truncate workspaces cascade;
      insert into workspaces(id,owner_id,slug,name) values('${WS}','${OWNER}','fixture','Fixture');
      insert into projects(id,workspace_id,owner_id,slug,name) values('${PROJECT}','${WS}','${OWNER}','fixture','Fixture');
      insert into workspace_members(workspace_id,user_id,role,status) values('${WS}','${EDITOR}','editor','active');
      insert into agent_identities(id,workspace_id,project_id,owner_id,scope,surface,label,display_name)
        values('${ACTOR}','${WS}','${PROJECT}','${EDITOR}','project','cli','Editor','Editor'),
          ('${ADMIN_ACTOR}','${WS}','${PROJECT}','${OWNER}','project','cli','Admin','Admin');`);
  });

  it("catalog-backed ACL classification accepts exactly the reviewed RPCs", () => {
    const rows = JSON.parse(sql(`select coalesce(json_agg(x), '[]'::json) from (
      select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
        coalesce(p.proacl::text, 'NULL') as acl, t.typname as rettype, p.prosecdef,
        (p.proconfig is not null) as has_search_path
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_type t on t.oid=p.prorettype
      where n.nspname='public' and p.prosecdef
    ) x`));
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(classifyDefinerAcl(rows).violations).toEqual([]);
  });

  it.each((["approved", "rejected", "expired"] as const).flatMap(decision =>
    [false, true].map(lostResponse => ({ decision, lostResponse }))))(
    "durably flushes global $decision (lost response: $lostResponse)", async ({ decision, lostResponse }) => {
    sql(`update agent_identities set project_id=null, scope='global' where id='${ACTOR}'`);
    const expiresAt = decision === "expired" ? "2000-01-01T00:00:00.000Z" : "2040-01-01T00:00:00.000Z";
    sql(auth(EDITOR, create({ project_id: null, expires_at: expiresAt })));
    const dataset = createDemoDataset();
    dataset.workspaces.push({ ...dataset.workspaces[0]!, id: WS, ownerId: OWNER });
    dataset.projects.push({ ...dataset.projects[0]!, id: PROJECT, workspaceId: WS, ownerId: OWNER });
    dataset.actors.push({ ...dataset.actors[0]!, id: ACTOR, workspaceId: WS, projectId: undefined, ownerId: EDITOR },
      { ...dataset.actors[0]!, id: ADMIN_ACTOR, workspaceId: WS, projectId: PROJECT, ownerId: OWNER });
    dataset.approvals.push({ ...dataset.approvals[0]!, id: APPROVAL, workspaceId: WS, projectId: undefined,
      actorId: ACTOR, status: "pending", expiresAt, runId: undefined, sessionId: undefined });
    const client = {
      from: (table: string) => {
        if (!["tool_call_receipts", "approval_requests"].includes(table)) throw new Error("Unexpected read table");
        const conditions: string[] = [];
        const query = {
          select: () => query,
          limit: () => query,
          eq: (key: string, value: unknown) => { conditions.push(`${key}='${String(value).replaceAll("'", "''")}'`); return query; },
          is: (key: string, value: unknown) => { expect(value).toBeNull(); conditions.push(`${key} is null`); return query; },
          maybeSingle: async () => ({ data: JSON.parse(sql(`select coalesce((select row_to_json(r) from ${table} r where ${conditions.join(" and ")}), 'null'::json)`)), error: null })
        };
        return query;
      },
      rpc: async (name: string, values: Record<string, unknown>) => {
      // PostgREST-shaped transport backed by real psql, not a mocked DB result.
      const params = Object.entries(values).map(([key, value]) => `${key} => ${value === null ? "null" : typeof value === "boolean" ? value : "'" + (typeof value === "object" ? JSON.stringify(value) : String(value)).replaceAll("'", "''") + "'"}`).join(",");
      const data = JSON.parse(sql(auth(OWNER, `select ${name === "append_approval_decision_atomic" ? "r" : "row_to_json(r)"} from public.${name}(${params}) r`, "service_role")));
      if (lostResponse && name === "append_approval_decision_atomic") throw new Error("connection reset after commit");
      return { data, error: null };
    } } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1", serviceRoleKey: "sk-FAKE_TEST_TOKEN_sql_transport", client
    });
    const ctx: SupabaseStoreContext = { ...createSupabaseStoreContext(store),
      resolveActorRefs: async () => ({ workspaceId: WS, projectId: PROJECT, actorId: ADMIN_ACTOR, ownerId: OWNER }),

    };
    const input = { workspaceId: WS, projectId: PROJECT, actorId: ADMIN_ACTOR, approvalId: APPROVAL };
    const result = decision === "expired" ? expireApproval(ctx, input) : decideApproval(ctx, { ...input, decision });
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe("pending");
    await store.flush();
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe(decision);
    expect(sql(`select project_id is null from approval_requests where id='${APPROVAL}'`)).toBe("t");
    expect(sql(`select project_id from tool_call_receipts where id='${result.receipt.id}'`)).toBe(PROJECT);
  });

  const atomic = (id = RECEIPT, decision = "approved", actor = ADMIN_ACTOR, owner = OWNER) =>
    `select append_approval_decision_atomic('${id}','${WS}','${PROJECT}','${owner}','project','${actor}',null,
      '${APPROVAL}','hub_decide_approval','write','fixture',null,'executed',null,null,null,'{}',now(),now(),'{}',
      '${decision}','fixture decision',false)`;

  it("rolls back the receipt when authority rejects a decision", () => {
    sql(auth(EDITOR, create()));
    expect(() => sql(auth(EDITOR, atomic(RECEIPT, "approved", ACTOR, EDITOR), "service_role"))).toThrow(/owner or admin/);
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe("pending");
    expect(sql(`select count(*) from tool_call_receipts where approval_id='${APPROVAL}'`)).toBe("0");
  });

  it("rolls back both writes when the caller transaction aborts", () => {
    sql(auth(EDITOR, create()));
    expect(() => sql(auth(OWNER, `${atomic()}; select 1/0`, "service_role"))).toThrow(/division by zero/);
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe("pending");
    expect(sql(`select count(*) from tool_call_receipts where approval_id='${APPROVAL}'`)).toBe("0");
  });

  it("racing atomic decisions commit exactly one receipt and one matching decision", async () => {
    sql(auth(EDITOR, create()));
    const results = await Promise.allSettled([atomic(), atomic(U(9), "rejected")].map(command =>
      promisify(execFile)("psql", [...args, "-c", auth(OWNER, command, "service_role")], { env: childEnv })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(String((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/already decided/);
    expect(sql(`select count(*) from tool_call_receipts where approval_id='${APPROVAL}'`)).toBe("1");
    expect(sql(`select count(*) from approval_requests a join tool_call_receipts r on r.id=a.decision_receipt_id where a.id='${APPROVAL}' and r.status='executed'`)).toBe("1");
  });

  it("leaves the approval pending when receipt insertion fails", () => {
    sql(auth(EDITOR, create())); seedReceipt();
    expect(() => sql(auth(OWNER, atomic(), "service_role"))).toThrow(/duplicate key/);
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe("pending");
    expect(sql(`select decision_receipt_id is null from approval_requests where id='${APPROVAL}'`)).toBe("t");
    expect(sql(`select count(*) from tool_call_receipts where approval_id='${APPROVAL}'`)).toBe("1");
  });

  it("restricts atomic decision execution to the service role", () => {
    sql(auth(EDITOR, create()));
    expect(() => sql(auth(OWNER, atomic()))).toThrow(/permission denied/);
    expect(sql(`select count(*) from pg_proc where proname='append_approval_decision_atomic'
      and not prosecdef and has_function_privilege('service_role',oid,'execute')
      and not has_function_privilege('authenticated',oid,'execute')
      and not has_function_privilege('anon',oid,'execute')`)).toBe("1");
  });

  it("denies foreign-project targets and project targets from global callers", () => {
    sql(auth(EDITOR, create())); seedReceipt();
    for (const project of ["null", "'" + U(99) + "'"]) {
      expect(() => sql(auth(OWNER, `select approval_decide('${APPROVAL}','${WS}',${project},'${ADMIN_ACTOR}','approved','${RECEIPT}',null,false)`))).toThrow(/not found in scope/);
    }
  });

  it("promotes only the active enrollment's exact identity through the service-only repository RPC", async () => {
    const tokenHash = "a".repeat(64);
    sql(`insert into agent_enrollments(id,agent_id,token_hash,status) values('${U(90)}','${ACTOR}','${tokenHash}','pending')`);
    const promote = (hash = tokenHash, actor = ACTOR, workspace = WS) =>
      `select row_to_json(r) from agent_enrollment_promote_scope('${hash}','${workspace}','${actor}') r`;
    expect(() => sql(auth(EDITOR, promote()))).toThrow(/permission denied/);
    for (const command of [promote("b".repeat(64)), promote(tokenHash, ADMIN_ACTOR), promote(tokenHash, ACTOR, U(99))]) {
      expect(() => sql(auth(OWNER, command, "service_role"))).toThrow(/not authorized/);
    }
    const dataset = createDemoDataset();
    const ctx = { dataset, recordStoreWrite: () => {}, client: { rpc: async (_name: string, p: Record<string, string>) => ({
      data: JSON.parse(sql(auth(OWNER, promote(p.p_token_hash, p.p_actor_id, p.p_workspace_id), "service_role"))), error: null
    }) } } as unknown as SupabaseStoreContext;
    const before = JSON.parse(sql(`select row_to_json(a) from agent_identities a where id='${ACTOR}'`));
    const actor = await promoteAgentEnrollmentScope(ctx, { tokenHash, actorId: ACTOR, workspaceId: WS });
    expect(actor.projectId).toBeUndefined();
    expect(await promoteAgentEnrollmentScope(ctx, { tokenHash, actorId: ACTOR, workspaceId: WS })).toEqual(actor);
    expect(JSON.parse(sql(`select row_to_json(a) from agent_identities a where id='${ACTOR}'`)))
      .toEqual({ ...before, project_id: null, scope: "global" });
    sql(`update agent_enrollments set status='revoked' where id='${U(90)}'`);
    expect(() => sql(auth(OWNER, promote(), "service_role"))).toThrow(/not authorized/);
  });

  it("revokes direct identity and approval authority DML even under permissive RLS", () => {
    expect(() => sql(auth(EDITOR, `update agent_identities set owner_id = '${OWNER}' where id = '${ACTOR}'`))).toThrow(/permission denied/);
    sql(auth(EDITOR, create()));
    expect(() => sql(auth(EDITOR, `update approval_requests set status = 'approved' where id = '${APPROVAL}'`))).toThrow(/permission denied/);
    expect(() => sql(auth(EDITOR, `delete from approval_requests where id = '${APPROVAL}'`))).toThrow(/permission denied/);
    expect(sql(`select owner_id from agent_identities where id='${ACTOR}'`)).toBe(EDITOR);
    expect(sql(`select has_column_privilege('authenticated', 'approval_requests', 'status', 'update')`)).toBe("f");
    expect(sql(`select has_column_privilege('authenticated', 'agent_identities', 'owner_id', 'update')`)).toBe("f");
  });
  it("self-edit permits only the caller's display fields and seals RPC ACLs", () => {
    expect(sql(auth(EDITOR, `select (agent_identity_self_edit('${ACTOR}', 'Updated', 'Updated')).label`))).toBe("Updated");
    expect(() => sql(auth(EDITOR, `select agent_identity_self_edit('${ADMIN_ACTOR}', 'Forged', 'Forged')`))).toThrow(/not authorized/);
    expect(sql(`select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
      and p.proname in ('agent_identity_self_edit','approval_request_create','approval_decide','approval_reserve')
      and has_function_privilege('authenticated',p.oid,'execute') and not has_function_privilege('anon',p.oid,'execute')`)).toBe("4");
    expect(sql(`select has_function_privilege('authenticated','agent_identity_register(jsonb)','execute')`)).toBe("f");
  });
  it("request creation rejects preapproval, foreign actor, consumption fields and binding rewrites", () => {
    expect(() => sql(auth(EDITOR, create({ status: "approved" })))).toThrow(/must start pending/);
    // Absent or empty metadata makes the ticket-object test SQL NULL; the guard must still raise (REV-C2-F1).
    expect(() => sql(auth(OWNER, create({ status: "approved" }), "service_role"))).toThrow(/must start pending/);
    expect(() => sql(auth(OWNER, create({ status: "approved", metadata: {} }), "service_role"))).toThrow(/must start pending/);
    expect(() => sql(auth(EDITOR, create({ actor_id: ADMIN_ACTOR })))).toThrow(/not authorized/);
    expect(() => sql(auth(EDITOR, create({ consumed_at: null })))).toThrow(/cannot write decision or consumption/);
    const input = request(); sql(auth(EDITOR, `select approval_request_create(${literal(input)})`));
    expect(() => sql(auth(EDITOR, `select approval_request_create(${literal({ ...input, input_hash: "changed" })})`))).toThrow(/binding is immutable/);
  });
  it("rejects editor decisions and mismatched decision receipts", () => {
    sql(auth(EDITOR, create())); seedReceipt();
    expect(() => sql(auth(EDITOR, decide("approved", ACTOR, true)))).toThrow(/owner or admin/);
    expect(() => sql(auth(OWNER, decide("approved", ADMIN_ACTOR, false, U(99))))).toThrow(/receipt binding is invalid/);
    expect(sql(`select status from approval_requests where id='${APPROVAL}'`)).toBe("pending");
  });
  it("racing approve and reject have one durable winner; late decisions preserve consumption", async () => {
    sql(auth(EDITOR, create())); seedReceipt(); seedReceipt(U(9));
    const commands = [decide(), decide("rejected", ADMIN_ACTOR, false, U(9))];
    const results = await Promise.allSettled(commands.map(command => promisify(execFile)("psql", [...args, "-c", auth(OWNER, command)], { env: childEnv })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(String((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/already decided/);
    expect(sql(`select count(*) from approval_requests a join tool_call_receipts r on r.id=a.decision_receipt_id where a.id='${APPROVAL}'`)).toBe("1");
    sql(`update approval_requests set consumed_at=now(), consumption_reservation_id='${U(10)}' where id='${APPROVAL}'`);
    const before = sql(`select row_to_json(a) from approval_requests a where id='${APPROVAL}'`);
    expect(() => sql(auth(OWNER, decide()))).toThrow(/already decided/);
    expect(sql(`select row_to_json(a) from approval_requests a where id='${APPROVAL}'`)).toBe(before);
  });
  it("reservation rechecks approval, expiry, principal and every request binding atomically", async () => {
    sql(auth(EDITOR, create()));
    expect(sql(auth(EDITOR, reserve()))).toBe("");
    seedReceipt(); sql(auth(OWNER, decide()));
    for (const patch of [{ input_hash: "other" }, { actor_id: ADMIN_ACTOR }, { project_id: null }, { tool_name: "other" }, { risk: "read" }, { session_id: U(20) }, { surface: "cli" }, { run_id: U(21) }, { request_hash: "other" }, { workspace_id: U(30) }]) {
      expect(sql(auth(EDITOR, reserve(U(10), patch)))).toBe("");
    }
    expect(sql(auth(OWNER, reserve()))).toBe("");
    const results = await Promise.all([U(10), U(11)].map(id => promisify(execFile)("psql", [...args, "-c", auth(EDITOR, reserve(id))], { env: childEnv })));
    expect(results.filter(r => r.stdout.trim() === APPROVAL)).toHaveLength(1);
    sql(`update approval_requests set consumed_at=null, consumption_reservation_id=null, expires_at=now() where id='${APPROVAL}'`);
    expect(sql(auth(EDITOR, reserve()))).toBe("");
  });
});
