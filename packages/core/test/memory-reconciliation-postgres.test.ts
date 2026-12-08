import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { reconcileMemory as reconcileSupabaseMemory } from "../src/supabase/repositories/memory.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type {
  MemoryMutationOperation,
  ReconcileMemoryProposal,
  ReconcileMemoryTrustedBinding,
  ToolInvocationOutboxRecord
} from "../src/types.js";

const expandPath = fileURLToPath(new URL(
  "../../../supabase/migrations/20260912135234_expand_atomic_memory_reconciliation.sql",
  import.meta.url
));
const cutoverPath = fileURLToPath(new URL(
  "../../../supabase/migrations/20260912135235_cutover_atomic_memory_dml_acl.sql",
  import.meta.url
));
const expand = readFileSync(expandPath, "utf8");
const cutover = readFileSync(cutoverPath, "utf8");
const preserveAddPriorsPath = fileURLToPath(new URL(
  "../../../supabase/migrations/20261003143000_memory_add_preserves_priors.sql",
  import.meta.url
));
const preserveAddPriors = readFileSync(preserveAddPriorsPath, "utf8");

describe("G02 PostgreSQL source contract", () => {
  it("uses the reserved forward migration names and a fixed-search-path definer", () => {
    expect(expandPath).toContain("20260912135234_expand_atomic_memory_reconciliation.sql");
    expect(cutoverPath).toContain("20260912135235_cutover_atomic_memory_dml_acl.sql");
    expect(expand).toMatch(/create or replace function public\.reconcile_memory_atomic\(/i);
    expect(expand).toMatch(/security definer\s+set search_path = ''/i);
    expect(expand).toContain("auth.role() is distinct from 'service_role'");
    expect(expand).toMatch(/revoke all on function public\.reconcile_memory_atomic[\s\S]*from public, anon, authenticated/i);
    expect(expand).toMatch(/grant execute on function public\.reconcile_memory_atomic[\s\S]*to service_role/i);
    expect(expand).toMatch(/update public\.tool_catalog_entries[\s\S]*name = 'hub\.record_memory'[\s\S]*input_schema = '[\s\S]*deleteMemoryId[\s\S]*'::jsonb/i);
  });

  it("binds proposal meaning to the trusted persisted saga and reuses its final receipt identity", () => {
    expect(expand).toContain("v_saga.input_payload is distinct from p_proposal");
    expect(expand).toContain("v_saga.final_receipt_id is null");
    expect(expand).toContain("v_saga.provider_idempotency_key is null");
    expect(expand).toContain("'proposalHash', v_saga.input_hash");
    expect(expand).not.toMatch(/p_(?:input|proposal)_hash/);
  });

  it("checks every evidence and prior row before returning stale revisions", () => {
    expect(expand).toMatch(/foreach v_receipt_id in array v_source_receipt_ids loop[\s\S]*for update/i);
    expect(expand).toMatch(/for v_prior_spec in[\s\S]*order by \(value ->> 'id'\)::uuid[\s\S]*for update/i);
    expect(expand).toContain("authz.memory_actor_can_read_audience");
    expect(expand).toContain("authz.memory_actor_can_mutate_prior");
    expect(expand).toContain("authz.memory_audience_contains");
    expect(expand.indexOf("prior_not_readable")).toBeLessThan(expand.indexOf("'actualRevision'"));
  });

  it("commits applied and no-effect saga outcomes in the RPC transaction", () => {
    expect(expand).toContain("state = 'effect_observed'");
    expect(expand).toContain("state = 'no_effect_observed'");
    expect(expand).toContain("'disposition', 'stale'");
    expect(expand).toContain("'disposition', 'accepted_noop'");
    expect(expand).toMatch(/insert into public\.memories[\s\S]*insert into public\.resource_scope_bindings[\s\S]*update public\.tool_invocation_sagas/i);
  });

  it("removes direct and column DML from application roles without a GUC escape", () => {
    expect(cutover).toMatch(
      /revoke insert, update, delete, truncate, references, trigger[\s\S]*on table public\.memories[\s\S]*service_role/i
    );
    expect(cutover).toContain("revoke insert (%s), update (%s), references (%s)");
    expect(cutover).not.toContain("set_config");
    expect(expand).not.toContain("set_config");
  });

  it("keeps the replaced reconcile_memory_atomic on the same definer, saga and authority contract", () => {
    expect(preserveAddPriorsPath).toContain("20261003143000_memory_add_preserves_priors.sql");
    expect(preserveAddPriors).toMatch(/create or replace function public\.reconcile_memory_atomic\(/i);
    expect(preserveAddPriors).toMatch(/security definer\s+set search_path = ''/i);
    expect(preserveAddPriors).toContain("auth.role() is distinct from 'service_role'");
    expect(preserveAddPriors).toMatch(/revoke all on function public\.reconcile_memory_atomic[\s\S]*from public, anon, authenticated/i);
    expect(preserveAddPriors).toMatch(/grant execute on function public\.reconcile_memory_atomic[\s\S]*to service_role/i);
    expect(preserveAddPriors).toContain("v_saga.input_payload is distinct from p_proposal");
    expect(preserveAddPriors).toContain("v_saga.final_receipt_id is null");
    expect(preserveAddPriors).toContain("v_saga.provider_idempotency_key is null");
    expect(preserveAddPriors).toContain("'proposalHash', v_saga.input_hash");
    expect(preserveAddPriors).not.toMatch(/p_(?:input|proposal)_hash/);
    expect(preserveAddPriors).toMatch(/foreach v_receipt_id in array v_source_receipt_ids loop[\s\S]*for update/i);
    expect(preserveAddPriors).toMatch(/for v_prior_spec in[\s\S]*order by \(value ->> 'id'\)::uuid[\s\S]*for update/i);
    expect(preserveAddPriors).toContain("authz.memory_actor_can_read_audience");
    expect(preserveAddPriors).toContain("authz.memory_actor_can_mutate_prior");
    expect(preserveAddPriors).toContain("authz.memory_audience_contains");
    expect(preserveAddPriors.indexOf("prior_not_readable")).toBeLessThan(preserveAddPriors.indexOf("'actualRevision'"));
    expect(preserveAddPriors).toContain("state = 'effect_observed'");
    expect(preserveAddPriors).toContain("state = 'no_effect_observed'");
    expect(preserveAddPriors).toContain("'disposition', 'stale'");
    expect(preserveAddPriors).toContain("'disposition', 'accepted_noop'");
    expect(preserveAddPriors).not.toContain("set_config");
    // The only behavioral delta: ADD priors are never supersession or retirement targets.
    expect(expand).not.toContain("where v_op in ('UPDATE', 'DELETE')");
    expect(preserveAddPriors).toContain("where v_op in ('UPDATE', 'DELETE')");
  });
});


const available = ["initdb", "pg_ctl", "psql"].every((binary) =>
  spawnSync(binary, ["--version"], { stdio: "ignore" }).status === 0
) && (process.getuid?.() ?? 1) !== 0;
const execFileAsync = promisify(execFile);
const PORT = "55452";
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WS = U(1);
const PROJECT = U(2);
const OWNER = U(3);
const EDITOR = U(4);
const ACTOR = U(5);
const OTHER_OWNER = U(6);
const OTHER_ACTOR = U(7);
const RECEIPT = U(8);
const GLOBAL_MEMORY_TOOL = U(200);
const DISABLED_PROJECT_MEMORY_TOOL = U(201);
const CUSTOM_MEMORY_TOOL = U(202);

let root = "";
let socket = "";
let args: string[] = [];
let childEnv: NodeJS.ProcessEnv = {};

function run(command: string, argv: string[], input?: string): string {
  try {
    return execFileSync(command, argv, {
      input,
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"]
    }).trim();
  } catch (error) {
    const failure = error as Error & { stderr?: string | Buffer };
    throw new Error(String(failure.stderr ?? failure.message));
  }
}

function sql(statement: string): string {
  return run("psql", args, statement);
}

async function sqlAsync(statement: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("psql", [...args, "-c", statement], {
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
      maxBuffer: 20 * 1024 * 1024
    });
    return stdout.trim();
  } catch (error) {
    const failure = error as Error & { stderr?: string | Buffer };
    throw new Error(String(failure.stderr ?? failure.message));
  }
}

function literal(value: unknown): string {
  return `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
}

function asService(statement: string): string {
  return `begin; set local role service_role; set local request.jwt.claim.role = 'service_role'; ${statement}; commit;`;
}

function proposal(
  content: string,
  priors: ReconcileMemoryProposal["priors"] = [],
  operation: MemoryMutationOperation = "ADD",
  targetOwner = EDITOR
): ReconcileMemoryProposal {
  return {
    operation,
    ...(operation === "ADD" || operation === "UPDATE" ? {
      candidate: {
        namespace: "g02.pg",
        subject: "atomic",
        content,
        source: "agent",
        confidence: 0.9,
        validity: undefined as { validAt?: string; validUntil?: string } | undefined,
        audience: { audience: "seat-private", seatOwnerId: targetOwner }
      }
    } : {}),
    priors,
    sourceReceiptIds: [RECEIPT],
    rationale: "Disposable PostgreSQL G02 proof."
  };
}

function seedSaga(id: string, finalReceiptId: string, key: string, input: unknown, actor = ACTOR): void {
  sql(`insert into public.tool_invocation_sagas(
    id,workspace_id,project_id,owner_id,scope,actor_id,tool_name,provider,input_hash,idempotent,
    final_receipt_id,provider_idempotency_key,input_payload,state,attempt_count
  ) values(
    '${id}','${WS}','${PROJECT}','${actor === ACTOR ? EDITOR : OTHER_OWNER}','project','${actor}',
    'hub.record_memory','native','hash-${key}',true,'${finalReceiptId}','${key}',${literal(input)},
    'pending_effect',1
  )`);
}

function rpc(sagaId: string, input: unknown): string {
  return sql(asService(`select public.reconcile_memory_atomic('${sagaId}', ${literal(input)})::text`));
}

function resetFixture(): void {
  sql(`truncate public.tool_invocation_sagas, public.resource_scope_bindings,
    public.resource_share_grants, public.resource_crew_members, public.resource_crews,
    public.memories, public.tool_call_receipts, public.sessions, public.agent_identities,
    public.workspace_members, public.projects, public.workspaces cascade;
    insert into public.workspaces(id,owner_id) values('${WS}','${OWNER}');
    insert into public.projects(id,workspace_id,owner_id) values('${PROJECT}','${WS}','${OWNER}');
    insert into public.workspace_members(workspace_id,user_id,role,status)
      values('${WS}','${EDITOR}','editor','active'),('${WS}','${OTHER_OWNER}','editor','active');
    insert into public.agent_identities(id,workspace_id,project_id,owner_id,scope,surface,label)
      values('${ACTOR}','${WS}','${PROJECT}','${EDITOR}','project','codex','Editor'),
        ('${OTHER_ACTOR}','${WS}','${PROJECT}','${OTHER_OWNER}','project','codex','Other');
    insert into public.tool_call_receipts(
      id,workspace_id,project_id,owner_id,scope,actor_id,tool_name,risk,input_hash,receipt_hash,status
    ) values('${RECEIPT}','${WS}','${PROJECT}','${EDITOR}','project','${ACTOR}',
      'hub.source','write','source','source-hash','executed')`);
}

describe.skipIf(!available)("G02 reserved migrations on disposable PostgreSQL", () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "serai-g02-pg-"));
    socket = mkdtempSync(join("/tmp", "serai-g02-pg-s-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    childEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      LANG: "C",
      LC_ALL: "C",
      TZ: "UTC",
      PGTZ: "UTC",
      PGOPTIONS: "-c client_min_messages=warning"
    };
    run("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", [
      "-D", join(root, "data"),
      "-l", join(root, "postgres.log"),
      "-o", `-F -p ${PORT} -k ${socket} -c listen_addresses=''`,
      "-w",
      "start"
    ]);
    args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", PORT, "-U", "postgres", "-d", "postgres"];
    sql(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create schema authz; create schema extensions;
      create extension pgcrypto with schema extensions;
      create function auth.role() returns text language sql as $$
        select current_setting('request.jwt.claim.role', true)
      $$;
      create type public.resource_scope as enum('global','project');
      create type public.agent_surface as enum('codex');
      create type public.seat_role as enum('viewer','operator','editor','admin','owner');
      create type public.risk_level as enum('read','write','external','destructive');
      create type public.receipt_status as enum('planned','blocked','executed','failed');
      create type public.integration_provider as enum('native');
      create table public.workspaces(id uuid primary key, owner_id uuid not null);
      create table public.projects(id uuid primary key, workspace_id uuid not null, owner_id uuid not null);
      create table public.workspace_members(
        id uuid primary key default extensions.gen_random_uuid(), workspace_id uuid not null,
        user_id uuid not null, role public.seat_role not null, status text not null
      );
      create table public.agent_identities(
        id uuid primary key, workspace_id uuid not null, project_id uuid, owner_id uuid not null,
        scope public.resource_scope not null, surface public.agent_surface not null, label text not null
      );
      create table public.sessions(id uuid primary key);
      create table public.tool_catalog_entries(
        id uuid primary key, workspace_id uuid not null, project_id uuid,
        scope public.resource_scope not null, provider public.integration_provider not null,
        namespace text not null, name text not null, description text not null default '',
        risk public.risk_level not null, requires_approval boolean not null,
        input_schema jsonb not null, status text not null default 'active',
        metadata jsonb not null default '{}'::jsonb
      );
      create table public.tool_call_receipts(
        id uuid primary key, workspace_id uuid not null, project_id uuid, owner_id uuid not null,
        scope public.resource_scope not null, actor_id uuid not null, session_id uuid, approval_id uuid,
        tool_name text not null, risk public.risk_level not null, input_hash text not null, output_hash text,
        status public.receipt_status not null, previous_receipt_hash text, receipt_hash text not null,
        idempotency_key text, request_hash text, sequence integer, safe_summary jsonb,
        metadata jsonb not null default '{}'::jsonb, started_at timestamptz not null default now(),
        completed_at timestamptz
      );
      create table public.memories(
        id uuid primary key default extensions.gen_random_uuid(), workspace_id uuid not null,
        project_id uuid, owner_id uuid not null, scope public.resource_scope not null,
        namespace text not null, subject text not null, content text not null, source text not null,
        confidence numeric not null default .75, valid_at timestamptz, invalid_at timestamptz,
        supersedes uuid[], metadata jsonb not null default '{}'::jsonb, created_at timestamptz not null default now()
      );
      create table public.resource_crews(
        id uuid primary key, workspace_id uuid not null, project_id uuid, scope public.resource_scope not null
      );
      create table public.resource_crew_members(
        id uuid primary key default extensions.gen_random_uuid(), workspace_id uuid not null,
        crew_id uuid not null, owner_id uuid not null
      );
      create table public.resource_scope_bindings(
        id uuid primary key default extensions.gen_random_uuid(), workspace_id uuid not null,
        resource_kind text not null, resource_id text not null, audience text not null,
        max_audience text, seat_owner_id uuid, crew_id uuid, project_id uuid, created_by uuid,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
        unique(workspace_id,resource_kind,resource_id)
      );
      create table public.resource_share_grants(
        id uuid primary key default extensions.gen_random_uuid(), workspace_id uuid not null,
        resource_kind text not null, resource_id text not null, grantee_workspace_id uuid not null,
        grantee_owner_id uuid, permission text not null, status text not null,
        revoked_at timestamptz, expires_at timestamptz not null
      );
      create table public.tool_invocation_sagas(
        id uuid primary key, workspace_id uuid not null, project_id uuid, owner_id uuid not null,
        scope public.resource_scope not null, actor_id uuid not null, session_id uuid,
        tool_name text not null, provider text not null, input_hash text not null,
        idempotent boolean not null default false, final_receipt_id uuid, approval_id uuid,
        provider_idempotency_key text, provider_trace_id text, output_hash text,
        state text not null default 'pending_effect'
          constraint tool_invocation_sagas_state_check check(
            state in ('pending_effect','effect_observed','finalized','compensated','needs_manual')
          ),
        attempt_count integer not null default 1, last_error text,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      );
      grant usage on schema public, auth to anon, authenticated, service_role;
      grant select, insert, update, delete on all tables in schema public to service_role;
      insert into public.workspaces(id,owner_id) values('${WS}','${OWNER}');
      insert into public.projects(id,workspace_id,owner_id) values('${PROJECT}','${WS}','${OWNER}');
      insert into public.tool_catalog_entries(
        id,workspace_id,project_id,scope,provider,namespace,name,description,risk,
        requires_approval,input_schema,status,metadata
      ) values
        ('${GLOBAL_MEMORY_TOOL}','${WS}',null,'global','native','hub','hub.record_memory',
          'operator description','destructive',false,
          '{"namespace":"string","subject":"string","content":"string","confidence":"number?","deleteMemoryId":"string?","reason":"string?"}',
          'active','{"owner":"operator"}'),
        ('${DISABLED_PROJECT_MEMORY_TOOL}','${WS}','${PROJECT}','project','native','hub','hub.record_memory',
          'disabled project row','external',false,
          '{"namespace":"string","subject":"string","content":"string","confidence":"number?","deleteMemoryId":"string?","reason":"string?"}',
          'disabled','{"owner":"operator"}'),
        ('${CUSTOM_MEMORY_TOOL}','${WS}','${PROJECT}','project','native','hub','hub.record_memory',
          'custom schema','write',true,'{"namespace":"string","operatorField":"string"}',
          'disabled','{"owner":"operator"}');
      ${expand}
      ${cutover}
      ${preserveAddPriors}`);
  }, 60_000);

  afterAll(() => {
    if (!root) return;
    try {
      run("pg_ctl", ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(socket, { recursive: true, force: true });
    }
  });

  beforeEach(resetFixture);

  it("upgrades only exact canonical predecessor schemas and preserves row ownership settings", () => {
    const currentSchema = {
      operation: "string",
      candidate: "object?",
      priors: "object[]",
      sourceReceiptIds: "string[]",
      rationale: "string"
    };
    expect(JSON.parse(sql(`select input_schema::text from public.tool_catalog_entries where id='${GLOBAL_MEMORY_TOOL}'`)))
      .toEqual(currentSchema);
    expect(JSON.parse(sql(`select input_schema::text from public.tool_catalog_entries where id='${DISABLED_PROJECT_MEMORY_TOOL}'`)))
      .toEqual(currentSchema);
    expect(JSON.parse(sql(`select input_schema::text from public.tool_catalog_entries where id='${CUSTOM_MEMORY_TOOL}'`)))
      .toEqual({ namespace: "string", operatorField: "string" });

    expect(sql(`select concat_ws('|',id::text,scope::text,coalesce(project_id::text,'global'),status,risk::text,requires_approval::text,description,metadata::text)
      from public.tool_catalog_entries where id='${GLOBAL_MEMORY_TOOL}'`))
      .toBe(`${GLOBAL_MEMORY_TOOL}|global|global|active|destructive|false|operator description|{"owner": "operator"}`);
    expect(sql(`select concat_ws('|',id::text,scope::text,project_id::text,status,risk::text,requires_approval::text,description,metadata::text)
      from public.tool_catalog_entries where id='${DISABLED_PROJECT_MEMORY_TOOL}'`))
      .toBe(`${DISABLED_PROJECT_MEMORY_TOOL}|project|${PROJECT}|disabled|external|false|disabled project row|{"owner": "operator"}`);
    expect(sql(`select concat_ws('|',status,risk::text,requires_approval::text,description,metadata::text)
      from public.tool_catalog_entries where id='${CUSTOM_MEMORY_TOOL}'`))
      .toBe('disabled|write|true|custom schema|{"owner": "operator"}');
  });

  it("denies service-role direct DML even with the marker while the definer RPC succeeds", () => {
    expect(sql(`select has_table_privilege('service_role','public.memories','insert')`)).toBe("f");
    expect(sql(`select has_table_privilege('service_role','public.memories','update')`)).toBe("f");
    expect(() => sql(asService(`select set_config('serai.memory_reconcile','on',true);
      insert into public.memories(workspace_id,project_id,owner_id,scope,namespace,subject,content,source)
      values('${WS}','${PROJECT}','${EDITOR}','project','x','x','x','agent')`))).toThrow(/permission denied/i);

    const p = proposal("atomic add");
    const saga = U(20);
    seedSaga(saga, U(21), "add", p);
    const result = JSON.parse(rpc(saga, p));
    expect(result).toMatchObject({ status: "applied", operation: "ADD", sagaId: saga });
    expect(sql(`select count(*) from public.memories where id='${result.memory.id}'`)).toBe("1");
    expect(sql(`select count(*) from public.resource_scope_bindings where resource_id='${result.memory.id}'`)).toBe("1");
    expect(sql(`select state from public.tool_invocation_sagas where id='${saga}'`)).toBe("effect_observed");
  });

  it("refuses reconciliation execution to untrusted database roles", () => {
    for (const role of ["anon", "authenticated"]) {
      expect(() => sql(`begin; set local role ${role};
        select public.reconcile_memory_atomic('${U(20)}', '{}'::jsonb); commit;`))
        .toThrow(/permission denied for function reconcile_memory_atomic/i);
    }
  });

  it("preserves all comparison priors on ADD without supersession, including replay", () => {
    const relations = ["contradictory", "unrelated", "uncertain"] as const;
    const priors = relations.map((relation, index) => {
      const priorProposal = proposal(`prior ${relation}`);
      priorProposal.candidate!.validity = {
        validAt: "2026-07-01T00:00:00.000Z",
        validUntil: "2026-08-01T00:00:00.000Z"
      };
      const saga = U(100 + index * 2);
      seedSaga(saga, U(101 + index * 2), `prior-${relation}`, priorProposal);
      const prior = JSON.parse(rpc(saga, priorProposal)).memory;
      return { id: prior.id as string, expectedRevision: 1, relation };
    });
    const before = sql("select row_to_json(m)::text from public.memories m order by id");
    const beforeMarkings = sql("select row_to_json(b)::text from public.resource_scope_bindings b order by id");
    const p = proposal("new assertion without replacing comparison evidence", priors);
    p.candidate!.validity = {
      validAt: "2026-09-01T00:00:00.000Z",
      validUntil: "2026-10-01T00:00:00.000Z"
    };
    const saga = U(110);
    seedSaga(saga, U(111), "non-replacing-add", p);
    const result = JSON.parse(rpc(saga, p));
    expect(result).toMatchObject({
      status: "applied",
      operation: "ADD",
      retired: [],
      memory: { supersedes: [], revision: 1 }
    });
    expect(sql(`select row_to_json(m)::text from public.memories m
      where id <> '${result.memory.id}' order by id`)).toBe(before);
    expect(sql(`select row_to_json(b)::text from public.resource_scope_bindings b
      where resource_id <> '${result.memory.id}' order by id`)).toBe(beforeMarkings);
    expect(sql(`select coalesce(cardinality(supersedes), 0) from public.memories
      where id = '${result.memory.id}'`)).toBe("0");
    expect(JSON.parse(sql(`select result_envelope -> 'result' from public.tool_invocation_sagas
      where id='${saga}'`))).toEqual(result);
    expect(JSON.parse(rpc(saga, p))).toEqual({ ...result, idempotent: true });
    expect(sql("select count(*) from public.memories")).toBe("4");
  });

  it("revision-checks ADD comparison priors without creating an effect for stale evidence", () => {
    const original = proposal("original comparison");
    seedSaga(U(120), U(121), "original-comparison", original);
    const prior = JSON.parse(rpc(U(120), original)).memory;
    const p = proposal("stale comparison", [{ id: prior.id, expectedRevision: 99, relation: "uncertain" }]);
    seedSaga(U(122), U(123), "stale-comparison", p);
    const before = sql("select row_to_json(m)::text from public.memories m");
    expect(JSON.parse(rpc(U(122), p))).toMatchObject({
      status: "stale",
      conflicts: [{ id: prior.id, expectedRevision: 99, actualRevision: 1 }]
    });
    expect(sql("select row_to_json(m)::text from public.memories m")).toBe(before);
    expect(sql(`select state from public.tool_invocation_sagas where id='${U(122)}'`)).toBe("no_effect_observed");
  });

  it("rejects changed proposal meaning on a reused saga", () => {
    const original = proposal("original");
    const saga = U(30);
    seedSaga(saga, U(31), "replay", original);
    rpc(saga, original);
    expect(JSON.parse(rpc(saga, original))).toMatchObject({ status: "applied", idempotent: true });
    expect(() => rpc(saga, proposal("changed"))).toThrow(/identity_mismatch:proposal does not match trusted saga payload/);
  });

  it("recovers a real committed effect after response loss and ignores a later request rejection", async () => {
    const p = proposal("committed before response loss");
    const sagaId = U(93);
    const finalReceiptId = U(94);
    const idempotencyKey = "lost-response";
    seedSaga(sagaId, finalReceiptId, idempotencyKey, p);
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const localSaga: ToolInvocationOutboxRecord = {
      id: sagaId,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      toolName: "hub.record_memory",
      provider: "native",
      inputHash: `hash-${idempotencyKey}`,
      inputPayload: p as unknown as Record<string, unknown>,
      idempotent: true,
      finalReceiptId,
      providerIdempotencyKey: idempotencyKey,
      state: "pending_effect",
      attemptCount: 1,
      createdAt: "2026-09-12T12:00:00.000Z",
      updatedAt: "2026-09-12T12:00:00.000Z"
    };
    dataset.toolInvocationOutbox = [localSaga];
    const binding: ReconcileMemoryTrustedBinding = {
      sagaId,
      invocationId: sagaId,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      finalReceiptId,
      inputHash: localSaga.inputHash,
      idempotencyKey
    };
    let attempt = 0;
    const ctx = {
      dataset,
      client: {
        rpc: async () => {
          attempt += 1;
          if (attempt === 1) {
            rpc(sagaId, p); // actual PostgreSQL commit; only the response is discarded
            return { data: null, error: { message: "socket closed after commit", code: "ECONNRESET" } };
          }
          return {
            data: null,
            error: { message: "memory_reconciliation:prior_not_readable:current retry authority rejected", code: "42501" }
          };
        }
      },
      recordStoreWrite: () => undefined,
      recordStoreRead: () => undefined,
      selectRows: async () => [JSON.parse(sql(
        `select row_to_json(s)::text from public.tool_invocation_sagas s where id='${sagaId}'`
      ))]
    } as unknown as SupabaseStoreContext;

    const recovered = await reconcileSupabaseMemory(ctx, p, binding);
    expect(recovered).toMatchObject({ status: "applied", sagaId, idempotent: true });
    expect(sql(`select state from public.tool_invocation_sagas where id='${sagaId}'`)).toBe("effect_observed");
    expect(sql(`select count(*) from public.memories where content='committed before response loss'`)).toBe("1");

    const retry = await reconcileSupabaseMemory(ctx, p, binding);
    expect(retry).toMatchObject({ status: "applied", sagaId, idempotent: true });
    expect(sql(`select count(*) from public.memories where content='committed before response loss'`)).toBe("1");
    expect(dataset.memories.filter((memory) => memory.content === "committed before response loss")).toHaveLength(1);

    expect(() => sql(`update public.tool_invocation_sagas
      set state='no_effect_observed', result_envelope='{"proposalHash":"wrong","result":{"status":"rejected"}}'::jsonb
      where id='${sagaId}'`)).toThrow(/state_conflict:observed saga state is sticky/);
    expect(() => sql(`update public.tool_invocation_sagas set final_receipt_id='${U(95)}' where id='${sagaId}'`))
      .toThrow(/state_conflict:trusted saga identity is immutable/);
    expect(sql(`select state from public.tool_invocation_sagas where id='${sagaId}'`)).toBe("effect_observed");
  });

  it("finalizes the actual committed effect and approval through the native router after response loss", async () => {
    const remap = (value: unknown): unknown => JSON.parse(JSON.stringify(value)
      .replaceAll("ws_demo", WS)
      .replaceAll("proj_serai", PROJECT)
      .replaceAll("agent_codex", ACTOR)
      .replaceAll("user_avenox", EDITOR));
    const dataset = remap(createDemoDataset()) as ReturnType<typeof createDemoDataset>;
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const localEvidence = dataset.receipts.find((receipt) => receipt.status === "executed")!;
    localEvidence.id = RECEIPT;
    localEvidence.workspaceId = WS;
    localEvidence.projectId = PROJECT;
    localEvidence.actorId = ACTOR;
    const store = new InMemoryHubStore(dataset);
    const baseAppendSaga = store.appendToolInvocationOutboxRecord.bind(store);
    store.appendToolInvocationOutboxRecord = (record: ToolInvocationOutboxRecord) => {
      const saved = baseAppendSaga(record);
      const exists = sql(`select count(*) from public.tool_invocation_sagas where id='${record.id}'`) === "1";
      if (!exists && record.state === "pending_effect") {
        sql(`insert into public.tool_invocation_sagas(
          id,workspace_id,project_id,owner_id,scope,actor_id,tool_name,provider,input_hash,idempotent,
          final_receipt_id,provider_idempotency_key,input_payload,state,attempt_count
        ) values(
          '${record.id}','${WS}','${PROJECT}','${EDITOR}','project','${ACTOR}',
          'hub.record_memory','native','${record.inputHash}',true,'${record.finalReceiptId}',
          '${record.providerIdempotencyKey}',${literal(record.inputPayload)},'pending_effect',1
        )`);
      } else if (exists && record.state === "finalized") {
        sql(`update public.tool_invocation_sagas set state='finalized' where id='${record.id}'`);
      }
      return saved;
    };

    const toolInput: ReconcileMemoryProposal = proposal("router committed before response loss");
    const approvalPlan = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      toolName: "hub.record_memory",
      reason: "Approve real lost-response recovery.",
      riskLevel: "write",
      input: toolInput
    });
    approvalPlan.approval.status = "approved";
    store.appendApproval(approvalPlan.approval);

    let rpcAttempts = 0;
    const ctx = {
      dataset: store.snapshot(),
      client: {
        rpc: async (_name: string, args: { p_saga_id: string; p_proposal: ReconcileMemoryProposal }) => {
          rpcAttempts += 1;
          rpc(args.p_saga_id, args.p_proposal);
          return { data: null, error: { message: "socket closed after commit", code: "ECONNRESET" } };
        }
      },
      recordStoreWrite: () => undefined,
      recordStoreRead: () => undefined,
      selectRows: async (_table: string, _columns: string, _build: unknown) => {
        const sagaId = store.snapshot().toolInvocationOutbox?.[0]?.id;
        return sagaId ? [JSON.parse(sql(
          `select row_to_json(s)::text from public.tool_invocation_sagas s where id='${sagaId}'`
        ))] : [];
      }
    } as unknown as SupabaseStoreContext;
    (store as unknown as {
      reconcileMemory: (
        proposal: ReconcileMemoryProposal,
        binding: ReconcileMemoryTrustedBinding
      ) => Promise<ReturnType<typeof reconcileSupabaseMemory> extends Promise<infer T> ? T : never>;
    }).reconcileMemory = (
      inputProposal: ReconcileMemoryProposal,
      binding: ReconcileMemoryTrustedBinding
    ) => reconcileSupabaseMemory(ctx, inputProposal, binding);

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      toolName: "hub.record_memory",
      toolInput,
      approvalId: approvalPlan.approval.id,
      idempotencyKey: "g02-real-router-lost-response"
    });

    expect(rpcAttempts).toBe(1);
    expect(result).toMatchObject({ decision: "executed", output: { accepted: true } });
    const saga = store.snapshot().toolInvocationOutbox?.find((item) => item.toolName === "hub.record_memory");
    expect(saga).toMatchObject({ state: "finalized", resultEnvelope: { disposition: "effect_applied" } });
    expect(sql(`select state from public.tool_invocation_sagas where id='${saga?.id}'`)).toBe("finalized");
    expect(sql(`select count(*) from public.memories where content='router committed before response loss'`)).toBe("1");
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === saga?.finalReceiptId)).toHaveLength(1);
    expect(store.snapshot().approvals.find((item) => item.id === approvalPlan.approval.id)).toMatchObject({
      consumedReceiptId: saga?.finalReceiptId,
      consumptionReservationId: saga?.finalReceiptId
    });
  });

  it("serializes two writers so one applies and one returns stale", async () => {
    const prior = U(40);
    sql(`insert into public.memories(
      id,workspace_id,project_id,owner_id,scope,namespace,subject,content,source,revision,
      source_receipt_ids,rationale
    ) values('${prior}','${WS}','${PROJECT}','${EDITOR}','project','g02.pg','atomic','old','agent',1,
      array['${RECEIPT}'::uuid],'seed');
    insert into public.resource_scope_bindings(
      workspace_id,resource_kind,resource_id,audience,seat_owner_id,project_id,created_by
    ) values('${WS}','memory','${prior}','seat-private','${EDITOR}','${PROJECT}','${EDITOR}')`);
    const left = proposal("left", [{ id: prior, expectedRevision: 1, relation: "supersedes" }], "UPDATE");
    const right = proposal("right", [{ id: prior, expectedRevision: 1, relation: "supersedes" }], "UPDATE");
    seedSaga(U(41), U(42), "left", left);
    seedSaga(U(43), U(44), "right", right);
    const [a, b] = await Promise.all([
      sqlAsync(asService(`select public.reconcile_memory_atomic('${U(41)}', ${literal(left)})::text`)),
      sqlAsync(asService(`select public.reconcile_memory_atomic('${U(43)}', ${literal(right)})::text`))
    ]);
    expect([JSON.parse(a).status, JSON.parse(b).status].sort()).toEqual(["applied", "stale"]);
    expect(sql(`select revision from public.memories where id='${prior}'`)).toBe("2");
    expect(sql(`select count(*) from public.memories where invalid_at is null`)).toBe("1");
  });

  it("rolls memory and prior state back when marking persistence fails", () => {
    const p = proposal("rollback");
    const saga = U(50);
    seedSaga(saga, U(51), "rollback", p);
    sql(`create function public.g02_fail_marking() returns trigger language plpgsql as $$
      begin raise exception 'injected marking failure'; end $$;
      create trigger g02_fail_marking before insert on public.resource_scope_bindings
      for each row execute function public.g02_fail_marking()`);
    try {
      expect(() => rpc(saga, p)).toThrow(/injected marking failure/);
      expect(sql("select count(*) from public.memories")).toBe("0");
      expect(sql(`select state from public.tool_invocation_sagas where id='${saga}'`)).toBe("pending_effect");
    } finally {
      sql("drop trigger if exists g02_fail_marking on public.resource_scope_bindings; drop function if exists public.g02_fail_marking()");
    }
  });

  it.each([
    ["UPDATE", "supersedes"],
    ["ADD", "contradictory"]
  ] as const)("checks private authority for %s before exposing the actual stale revision", (operation, relation) => {
    const prior = U(60);
    sql(`insert into public.memories(
      id,workspace_id,project_id,owner_id,scope,namespace,subject,content,source,revision,
      source_receipt_ids,rationale
    ) values('${prior}','${WS}','${PROJECT}','${EDITOR}','project','g02.pg','private','old','agent',7,
      array['${RECEIPT}'::uuid],'seed');
    insert into public.resource_scope_bindings(
      workspace_id,resource_kind,resource_id,audience,seat_owner_id,project_id,created_by
    ) values('${WS}','memory','${prior}','seat-private','${EDITOR}','${PROJECT}','${EDITOR}')`);
    const p = proposal(
      "other",
      [{ id: prior, expectedRevision: 1, relation }],
      operation,
      OTHER_OWNER
    );
    seedSaga(U(61), U(62), "other", p, OTHER_ACTOR);
    expect(() => rpc(U(61), p)).toThrow(/prior_not_readable/);
    expect(sql(`select state from public.tool_invocation_sagas where id='${U(61)}'`)).toBe("pending_effect");
  });

  it("rejects cross-project evidence without changing the saga or memory", () => {
    const foreignProject = U(70);
    const foreignReceipt = U(71);
    sql(`insert into public.projects(id,workspace_id,owner_id) values('${foreignProject}','${WS}','${OWNER}');
      insert into public.tool_call_receipts(
        id,workspace_id,project_id,owner_id,scope,actor_id,tool_name,risk,input_hash,receipt_hash,status
      ) values('${foreignReceipt}','${WS}','${foreignProject}','${EDITOR}','project','${ACTOR}',
        'hub.foreign','write','foreign','foreign-hash','executed')`);
    const p = proposal("foreign evidence");
    p.sourceReceiptIds = [foreignReceipt];
    const saga = U(72);
    seedSaga(saga, U(73), "foreign-evidence", p);
    expect(() => rpc(saga, p)).toThrow(/source_receipt_scope_mismatch/);
    expect(sql("select count(*) from public.memories")).toBe("0");
    expect(sql(`select state from public.tool_invocation_sagas where id='${saga}'`)).toBe("pending_effect");
  });

  it("appends a tombstone and retires the authorized prior without physical deletion", () => {
    const prior = U(80);
    sql(`insert into public.memories(
      id,workspace_id,project_id,owner_id,scope,namespace,subject,content,source,revision,
      source_receipt_ids,rationale
    ) values('${prior}','${WS}','${PROJECT}','${EDITOR}','project','g02.pg','delete','old','agent',1,
      array['${RECEIPT}'::uuid],'seed');
    insert into public.resource_scope_bindings(
      workspace_id,resource_kind,resource_id,audience,seat_owner_id,project_id,created_by
    ) values('${WS}','memory','${prior}','seat-private','${EDITOR}','${PROJECT}','${EDITOR}')`);
    const p = {
      operation: "DELETE",
      priors: [{ id: prior, expectedRevision: 1, relation: "supersedes" }],
      sourceReceiptIds: [RECEIPT],
      rationale: "Delete through an append-only tombstone."
    };
    const saga = U(81);
    seedSaga(saga, U(82), "delete", p);
    const result = JSON.parse(rpc(saga, p));
    expect(result).toMatchObject({
      status: "applied",
      operation: "DELETE",
      memory: { tombstone: true, supersedes: [prior] },
      retired: [{ id: prior, revision: 2 }]
    });
    expect(sql(`select count(*) from public.memories where id='${prior}'`)).toBe("1");
    expect(sql(`select invalid_at is not null from public.memories where id='${prior}'`)).toBe("t");
    expect(sql(`select invalid_at is not null from public.memories where id='${result.memory.id}'`)).toBe("t");
  });

  it("refuses a disjoint out-of-order correction without retiring history", () => {
    const prior = U(90);
    sql(`insert into public.memories(
      id,workspace_id,project_id,owner_id,scope,namespace,subject,content,source,revision,
      valid_at,valid_until,source_receipt_ids,rationale
    ) values('${prior}','${WS}','${PROJECT}','${EDITOR}','project','g02.pg','temporal','July','agent',1,
      '2026-07-01','2026-08-01',array['${RECEIPT}'::uuid],'seed');
    insert into public.resource_scope_bindings(
      workspace_id,resource_kind,resource_id,audience,seat_owner_id,project_id,created_by
    ) values('${WS}','memory','${prior}','seat-private','${EDITOR}','${PROJECT}','${EDITOR}')`);
    const p = proposal("September", [{ id: prior, expectedRevision: 1, relation: "supersedes" }], "UPDATE");
    p.candidate!.validity = { validAt: "2026-09-01T00:00:00.000Z", validUntil: "2026-10-01T00:00:00.000Z" };
    const saga = U(91);
    seedSaga(saga, U(92), "temporal", p);
    expect(() => rpc(saga, p)).toThrow(/temporal_mismatch/);
    expect(sql(`select revision || ':' || (invalid_at is null)::text from public.memories where id='${prior}'`)).toBe("1:true");
  });
});
