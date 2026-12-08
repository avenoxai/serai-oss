import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SPLIT_MIGRATION = "20260825120000_split_hub_event_retention_war_room.sql";
const WORM_MIGRATION = "20260912060847_war_room_worm_and_legacy_purge_fence.sql";
const PORT = "55446";
const MAX_SOCKET_PATH_BYTES = 103;
const REQUIRED_BINARIES = ["postgres", "initdb", "pg_ctl", "psql"] as const;

const migrationSql = (name: string): string => readFileSync(
  join(import.meta.dirname, "..", "..", "..", "supabase", "migrations", name),
  "utf8"
);

function fixtureEnvironment(home: string): NodeJS.ProcessEnv {
  return {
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
}

function postgresAvailable(): boolean {
  if (process.platform === "win32" || (process.getuid?.() ?? 1) === 0) return false;
  const probeHome = mkdtempSync(join(tmpdir(), "serai-worm-pg-probe-"));
  try {
    const env = fixtureEnvironment(probeHome);
    return REQUIRED_BINARIES.every((binary) =>
      spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0
    );
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

function executableFailure(error: unknown): Error {
  const failure = error as Error & { stderr?: Buffer | string };
  return new Error(String(failure.stderr ?? "").trim() || failure.message);
}

function runExecutable(command: string, args: string[], home: string, input?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      env: fixtureEnvironment(home),
      input,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000
    });
  } catch (error) {
    throw executableFailure(error);
  }
}

interface DisposablePostgres {
  sql(statement: string): string;
  sqlAsync(statement: string): Promise<string>;
  stop(): void;
}

const execFileAsync = promisify(execFile);

function startPostgres(): DisposablePostgres {
  const root = mkdtempSync(join(tmpdir(), "serai-worm-pg-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const log = join(root, "postgres.log");
  const socket = mkdtempSync(join("/tmp", "serai-worm-pg-s-"));
  const socketFile = join(socket, `.s.PGSQL.${PORT}`);
  if (Buffer.byteLength(socketFile, "utf8") > MAX_SOCKET_PATH_BYTES) {
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    throw new Error(`Disposable PostgreSQL socket exceeds ${MAX_SOCKET_PATH_BYTES} bytes`);
  }
  mkdirSync(home, { recursive: true });
  let started = false;
  try {
    runExecutable("initdb", [
      "--pgdata", data,
      "--auth", "trust",
      "--username", "postgres",
      "--encoding", "UTF8",
      "--no-locale"
    ], home);
    runExecutable("pg_ctl", [
      "-D", data,
      "-l", log,
      "-o", `-F -p ${PORT} -k ${socket} -c listen_addresses=''`,
      "-w",
      "start"
    ], home);
    started = true;
    const psqlArgs = [
      "-X",
      "-qAt",
      "-v", "ON_ERROR_STOP=1",
      "-v", "VERBOSITY=verbose",
      "-h", socket,
      "-p", PORT,
      "-U", "postgres",
      "-d", "postgres"
    ];
    const sql = (statement: string): string => runExecutable("psql", psqlArgs, home, statement).trim();
    const sqlAsync = async (statement: string): Promise<string> => {
      try {
        const { stdout } = await execFileAsync("psql", [...psqlArgs, "-c", statement], {
          encoding: "utf8",
          env: fixtureEnvironment(home),
          maxBuffer: 10 * 1024 * 1024,
          timeout: 60_000
        });
        return stdout.trim();
      } catch (error) {
        throw executableFailure(error);
      }
    };
    return {
      sql,
      sqlAsync,
      stop: () => {
        try {
          if (started) {
            runExecutable("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], home);
            started = false;
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
          rmSync(socket, { recursive: true, force: true });
        }
      }
    };
  } catch (error) {
    if (started) {
      try {
        runExecutable("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], home);
      } catch {
        // Preserve the setup failure from the isolated fixture.
      }
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    throw error;
  }
}

const U = (suffix: number): string => `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const WS = U(1);
const PROJECT = U(2);
const SESSION = U(3);
const ACTOR = U(4);
const SEAT = U(5);
const LIVE_ITEM = U(6);
const PAYLOAD = U(7);
const APPROVAL = U(8);
const RECEIPT = U(9);
const HANDOFF = U(10);

const FIXTURE_SCHEMA = `
create schema extensions;
create extension pgcrypto with schema extensions;
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create table workspaces (id uuid primary key);
create table projects (id uuid primary key, workspace_id uuid not null references workspaces(id) on delete cascade);
create table sessions (id uuid primary key);
create table agent_identities (id uuid primary key);
create table seat_profiles (id uuid primary key);
create table workflow_live_items (id uuid primary key);
create table encrypted_payloads (id uuid primary key);
create table approval_requests (id uuid primary key);
create table tool_call_receipts (id uuid primary key);
create table agent_handoffs (id uuid primary key);
create sequence war_room_event_sequence;
create table war_room_events (
  id uuid primary key,
  sequence bigint not null default nextval('war_room_event_sequence'),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  session_id uuid references sessions(id) on delete set null,
  actor_id uuid references agent_identities(id) on delete set null,
  seat_profile_id uuid references seat_profiles(id) on delete set null,
  live_item_id uuid references workflow_live_items(id) on delete set null,
  payload_ref uuid references encrypted_payloads(id) on delete set null,
  approval_id uuid references approval_requests(id) on delete set null,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  handoff_id uuid references agent_handoffs(id) on delete set null,
  safe_title text not null,
  idempotency_key text,
  occurred_at timestamptz not null default now(),
  constraint war_room_events_idempotency_unique unique (workspace_id, project_id, idempotency_key)
);

create table hook_events (
  id uuid primary key,
  workspace_id uuid not null,
  project_id uuid,
  owner_id uuid not null,
  scope text not null,
  actor_id uuid not null,
  session_id uuid,
  event_name text not null,
  tool_name text,
  decision text not null,
  reason text not null,
  receipt_id uuid,
  approval_id uuid,
  payload_hash text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create table hook_closeout_checkpoints (
  id uuid primary key,
  hook_event_id uuid not null references hook_events(id) on delete restrict
);
create table fixture_global_lifecycle_holds (id uuid primary key, active boolean not null);

create function public.active_global_lifecycle_hold_count() returns bigint
language sql stable as $$ select count(*) from fixture_global_lifecycle_holds where active $$;
create function public.assert_no_active_global_lifecycle_holds() returns void
language plpgsql as $$ begin
  if public.active_global_lifecycle_hold_count() > 0 then
    raise exception using errcode = '55000', message = 'global lifecycle hold is active';
  end if;
end $$;

grant usage on schema public, extensions to service_role;
grant select, insert, update, delete, truncate on all tables in schema public to service_role;
grant usage, select on sequence war_room_event_sequence to service_role;
`;

const parentSeed = `
insert into workspaces values ('${WS}');
insert into projects values ('${PROJECT}', '${WS}');
insert into sessions values ('${SESSION}');
insert into agent_identities values ('${ACTOR}');
insert into seat_profiles values ('${SEAT}');
insert into workflow_live_items values ('${LIVE_ITEM}');
insert into encrypted_payloads values ('${PAYLOAD}');
insert into approval_requests values ('${APPROVAL}');
insert into tool_call_receipts values ('${RECEIPT}');
insert into agent_handoffs values ('${HANDOFF}');
`;

function eventInsert(id: string, title = "original", idempotencyKey = `key-${id}`): string {
  return `insert into war_room_events(
    id, workspace_id, project_id, session_id, actor_id, seat_profile_id, live_item_id,
    payload_ref, approval_id, receipt_id, handoff_id, safe_title, idempotency_key, occurred_at
  ) values (
    '${id}', '${WS}', '${PROJECT}', '${SESSION}', '${ACTOR}', '${SEAT}', '${LIVE_ITEM}',
    '${PAYLOAD}', '${APPROVAL}', '${RECEIPT}', '${HANDOFF}', '${title}', '${idempotencyKey}',
    '2026-01-01T00:00:00Z'
  )`;
}

function asService(statement: string): string {
  return `set role service_role; ${statement}; reset role;`;
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const describePostgres = postgresAvailable() ? describe : describe.skip;

describePostgres("war-room WORM migration on disposable PostgreSQL", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  beforeAll(() => {
    pg = startPostgres();
    sql = pg.sql;
    sql(FIXTURE_SCHEMA);
    sql(migrationSql(SPLIT_MIGRATION));
    // Apply the complete forward migration twice. Replaying must replace the function and
    // triggers cleanly without ever requiring an UPDATE/DELETE of retained evidence.
    sql(migrationSql(WORM_MIGRATION));
    sql(migrationSql(WORM_MIGRATION));
    sql(parentSeed);
  }, 60_000);

  afterAll(() => pg?.stop());

  it("compiles the full successor migration twice and exposes both WORM triggers", () => {
    expect(sql(`select string_agg(tgname || ':' || pg_get_triggerdef(oid), E'\\n' order by tgname)
      from pg_trigger where tgrelid='war_room_events'::regclass and not tgisinternal`))
      .toContain("war_room_events_reject_update_delete");
    expect(sql(`select string_agg(tgname || ':' || pg_get_triggerdef(oid), E'\\n' order by tgname)
      from pg_trigger where tgrelid='war_room_events'::regclass and not tgisinternal`))
      .toContain("war_room_events_reject_truncate");
  });

  it("allows inserts and idempotent DO NOTHING replay while preserving identity and sequence", () => {
    const id = U(20);
    sql(asService(eventInsert(id)));
    const before = sql(`select id || '|' || sequence || '|' || safe_title from war_room_events where id='${id}'`);
    expect(sql(asService(`${eventInsert(id, "changed", `key-${id}`)} on conflict (id) do nothing returning id`))).toBe("");
    expect(sql(`select id || '|' || sequence || '|' || safe_title from war_room_events where id='${id}'`)).toBe(before);
    expect(() => sql(asService(
      `${eventInsert(id, "changed", `key-${id}`)} on conflict (id) do update set safe_title=excluded.safe_title`
    ))).toThrow(/55000:.*append-only; UPDATE is forbidden/);
  });

  it.each([
    ["UPDATE", `update war_room_events set safe_title='changed' where id='${U(20)}'`],
    ["DELETE", `delete from war_room_events where id='${U(20)}'`],
    ["TRUNCATE", "truncate table war_room_events"]
  ])("rejects direct service-role %s", (operation, statement) => {
    expect(() => sql(asService(statement))).toThrow(new RegExp(`55000:.*${operation} is forbidden`));
  });

  it("blocks receipt/live-item SET NULL and project/workspace CASCADE writers without a bypass", () => {
    for (const statement of [
      `delete from tool_call_receipts where id='${RECEIPT}'`,
      `delete from workflow_live_items where id='${LIVE_ITEM}'`,
      `delete from projects where id='${PROJECT}'`,
      `delete from workspaces where id='${WS}'`
    ]) {
      expect(() => sql(asService(statement))).toThrow(/55000:.*war_room_events is append-only/);
    }
    expect(sql(`select count(*) from war_room_events where id='${U(20)}'`)).toBe("1");
    expect(sql(`select count(*) from tool_call_receipts where id='${RECEIPT}'`)).toBe("1");
    expect(sql(`select count(*) from workflow_live_items where id='${LIVE_ITEM}'`)).toBe("1");
    expect(sql(`select count(*) from projects where id='${PROJECT}'`)).toBe("1");
    expect(sql(`select count(*) from workspaces where id='${WS}'`)).toBe("1");
  });

  it("retains the legacy signature as a denial and removes every runtime execution grant", () => {
    expect(sql(`select has_function_privilege('service_role', 'public.purge_expired_hub_events(integer)', 'EXECUTE')`))
      .toBe("f");
    expect(sql(`select has_function_privilege('anon', 'public.purge_expired_hub_events(integer)', 'EXECUTE')`))
      .toBe("f");
    expect(sql(`select has_function_privilege('authenticated', 'public.purge_expired_hub_events(integer)', 'EXECUTE')`))
      .toBe("f");
    expect(() => sql("select public.purge_expired_hub_events(90)"))
      .toThrow(/0A000:.*is disabled; use the frozen hook-retention plan\/apply contract/);
    expect(() => sql(asService("select public.purge_expired_hub_events(90)")))
      .toThrow(/42501:.*permission denied for function purge_expired_hub_events/);
  });

  it("keeps checkpointed hook rows out of the exact frozen candidate set", () => {
    const deletable = U(30);
    const checkpointed = U(31);
    sql(`insert into hook_events(id,workspace_id,project_id,owner_id,scope,actor_id,event_name,decision,reason,created_at)
      values ('${deletable}','${WS}','${PROJECT}','${ACTOR}','project','${ACTOR}','Stop','allow','deletable','2026-01-01Z'),
             ('${checkpointed}','${WS}','${PROJECT}','${ACTOR}','project','${ACTOR}','Stop','allow','checkpointed','2026-01-01Z');
      insert into hook_closeout_checkpoints values ('${U(32)}','${checkpointed}');`);
    const plan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2026-02-01Z','2026-02-01Z')"
    )) as { coverage_hash: string; hook_events: number };
    expect(plan.hook_events).toBe(1);
    expect(JSON.parse(sql(
      `select public.apply_frozen_hub_event_retention('2026-02-01Z','2026-02-01Z','${plan.coverage_hash}')`
    ))).toEqual({ hook_events: 1 });
    expect(sql(`select count(*) from hook_events where id='${checkpointed}'`)).toBe("1");
    expect(sql(`select count(*) from hook_events where id='${deletable}'`)).toBe("0");
  });

  it("fingerprints complete hook content deterministically across session settings", () => {
    const id = U(35);
    sql(`insert into hook_events(
      id,workspace_id,project_id,owner_id,scope,actor_id,session_id,event_name,tool_name,
      decision,reason,payload_hash,metadata,created_at
    ) values (
      '${id}','${WS}','${PROJECT}','${ACTOR}','project','${ACTOR}','${SESSION}',
      'Stop','shell','allow','stable content','payload-hash','{"nested":{"value":1}}',
      '2026-03-01T12:34:56.123456+03:00'
    )`);
    const utc = sql(`set timezone='UTC'; set datestyle='ISO, MDY';
      select public.hook_event_retention_fingerprint(event) from hook_events event where id='${id}'`);
    const auckland = sql(`set timezone='Pacific/Auckland'; set datestyle='German, DMY';
      select public.hook_event_retention_fingerprint(event) from hook_events event where id='${id}'`);
    expect(auckland).toBe(utc);
    expect(utc).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses same-id content drift after planning", () => {
    const plan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2026-04-01Z','2026-04-01Z')"
    )) as { coverage_hash: string };
    sql(`update hook_events set reason='changed after planning' where id='${U(35)}'`);
    expect(() => sql(
      `select public.apply_frozen_hub_event_retention('2026-04-01Z','2026-04-01Z','${plan.coverage_hash}')`
    )).toThrow(/hub event retention coverage changed after planning/);
    expect(sql(`select reason from hook_events where id='${U(35)}'`)).toBe("changed after planning");
  });

  it("holds an atomic content/membership lock through exact-row DELETE", async () => {
    const id = U(36);
    sql(`insert into hook_events(id,workspace_id,project_id,owner_id,scope,actor_id,event_name,decision,reason,created_at)
      values ('${id}','${WS}','${PROJECT}','${ACTOR}','project','${ACTOR}','Stop','allow','lock target','2026-03-15Z');
      create function fixture_pause_hook_delete() returns trigger language plpgsql as $$ begin
        if old.id = '${id}'::uuid then perform pg_sleep(1); end if;
        return old;
      end $$;
      create trigger fixture_pause_hook_delete before delete on hook_events
        for each row execute function fixture_pause_hook_delete();`);
    const plan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2026-05-01Z','2026-05-01Z')"
    )) as { coverage_hash: string };

    const apply = pg.sqlAsync(
      `set application_name='g03-apply'; select public.apply_frozen_hub_event_retention(` +
      `'2026-05-01Z','2026-05-01Z','${plan.coverage_hash}')`
    );
    await waitUntil(
      () => sql("select count(*) from pg_stat_activity where application_name='g03-apply' and wait_event='PgSleep'") === "1",
      "the frozen applier to reach its DELETE"
    );
    const writer = pg.sqlAsync(
      `set application_name='g03-writer'; update hook_events set reason='concurrent rewrite' where id='${id}'`
    );
    await waitUntil(
      () => sql("select count(*) from pg_stat_activity where application_name='g03-writer' and wait_event_type='Lock'") === "1",
      "the concurrent writer to block on the frozen apply lock"
    );

    await expect(apply).resolves.toMatch(/"hook_events"\s*:\s*[1-9]/);
    await expect(writer).resolves.toBe("");
    expect(sql(`select count(*) from hook_events where id='${id}'`)).toBe("0");
    sql("drop trigger fixture_pause_hook_delete on hook_events; drop function fixture_pause_hook_delete()");
  }, 10_000);

  it("refuses hash, membership, and hold drift and permits repeatable empty-plan apply", () => {
    const emptyPlan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2000-01-01Z','2000-01-01Z')"
    )) as { coverage_hash: string };
    for (let replay = 0; replay < 2; replay += 1) {
      expect(JSON.parse(sql(
        `select public.apply_frozen_hub_event_retention('2000-01-01Z','2000-01-01Z','${emptyPlan.coverage_hash}')`
      ))).toEqual({ hook_events: 0 });
    }
    const legacyEmptyHash = sql(
      "select encode(extensions.digest(convert_to('', 'UTF8'), 'sha256'), 'hex')"
    );
    expect(legacyEmptyHash).not.toBe(emptyPlan.coverage_hash);
    expect(() => sql(
      `select public.apply_frozen_hub_event_retention('2000-01-01Z','2000-01-01Z','${legacyEmptyHash}')`
    )).toThrow(/hub event retention coverage changed after planning/);
    expect(() => sql(
      "select public.apply_frozen_hub_event_retention('2000-01-01Z','2000-01-01Z','not-the-plan-hash')"
    )).toThrow(/hub event retention coverage changed after planning/);

    const membershipPlan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2026-03-01Z','2026-03-01Z')"
    )) as { coverage_hash: string };
    sql(`insert into hook_events(id,workspace_id,project_id,owner_id,scope,actor_id,event_name,decision,reason,created_at)
      values ('${U(33)}','${WS}','${PROJECT}','${ACTOR}','project','${ACTOR}','Stop','allow','late member','2026-02-01Z')`);
    expect(() => sql(
      `select public.apply_frozen_hub_event_retention('2026-03-01Z','2026-03-01Z','${membershipPlan.coverage_hash}')`
    )).toThrow(/hub event retention coverage changed after planning/);

    const holdPlan = JSON.parse(sql(
      "select public.plan_frozen_hub_event_retention('2026-04-01Z','2026-04-01Z')"
    )) as { coverage_hash: string };
    sql(`insert into fixture_global_lifecycle_holds values ('${U(34)}', true)`);
    expect(() => sql(
      `select public.apply_frozen_hub_event_retention('2026-04-01Z','2026-04-01Z','${holdPlan.coverage_hash}')`
    )).toThrow(/55000:.*global lifecycle hold is active/);
  });
});
