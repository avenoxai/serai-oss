import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A real PostgreSQL cluster in single-user mode needs no listening socket or shared server.
// The fixture supplies only the pre-existing table this forward migration alters.
const available = process.getuid?.() !== 0 && ["initdb", "postgres"].every((command) =>
  spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0
);
const migration = join(import.meta.dirname, "../../../supabase/migrations/20261011120000_skill_candidate_row_revision.sql");

describe("skill candidate revision migration safety", () => {
  it("bounds lock acquisition and execution and revokes every hosted API role", () => {
    const sql = readFileSync(migration, "utf8");
    expect(sql).toContain("set local lock_timeout = '3s';");
    expect(sql).toContain("set local statement_timeout = '2min';");
    expect(sql).toContain(
      "revoke all on function public.advance_skill_candidate_row_revision() from public, anon, authenticated, service_role;"
    );
  });
});

describe.skipIf(!available)("skill candidate row revisions on real PostgreSQL", () => {
  let root: string;
  function sql(input: string): string {
    const result = spawnSync("postgres", ["--single", "-D", join(root, "data"), "-j", "postgres"], {
      // With -j a blank line ends the SQL batch. Remove interior blank lines in function bodies.
      input: `${input.replace(/\r\n/g, "\n").replace(/\n[ \t]*\n/g, "\n")}\n\n`,
      encoding: "utf8", timeout: 20_000
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/(?:ERROR|FATAL|PANIC):/);
    return result.stdout;
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "serai-skill-revision-pg-"));
    const init = spawnSync("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"], { encoding: "utf8" });
    expect(init.status, init.stderr).toBe(0);
    sql(`create role anon;
      create role authenticated;
      create role service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
    sql("create table public.skill_candidates (id integer primary key, workspace_id text not null, status text not null, draft_content text); insert into public.skill_candidates values (1, 'one', 'active', 'original');");
    sql(readFileSync(migration, "utf8"));
  }, 30_000);
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("removes the hosted API roles' default function execution grants", () => {
    sql(`do $$ declare api_role text; begin
      foreach api_role in array array['anon', 'authenticated', 'service_role'] loop
        if pg_catalog.has_function_privilege(api_role, 'public.advance_skill_candidate_row_revision()', 'execute') then
          raise exception '% retained function execution', api_role;
        end if;
      end loop;
    end $$;`);
  });

  it("backfills existing rows, advances every writer, and refuses a stale edit after an archive", () => {
    sql(`do $$ begin
      if (select revision from public.skill_candidates where id = 1) <> 0 then raise exception 'bad backfill'; end if;
      update public.skill_candidates set status = 'archived' where id = 1;
      update public.skill_candidates set status = 'active', draft_content = 'stale edit' where id = 1 and workspace_id = 'one' and revision = 0;
      if found then raise exception 'stale edit won'; end if;
      if not exists (select 1 from public.skill_candidates where id = 1 and revision = 1 and status = 'archived' and draft_content = 'original') then raise exception 'archive was lost'; end if;
    end $$;`);
  });

  it("ignores a caller-supplied revision and permits a fresh compare-and-set exactly once", () => {
    sql(`do $$ begin
      insert into public.skill_candidates (id, workspace_id, status, revision) values (2, 'one', 'active', 99);
      if (select revision from public.skill_candidates where id = 2) <> 0 then raise exception 'caller chose initial revision'; end if;
      update public.skill_candidates set revision = 0, draft_content = 'fresh' where id = 2 and revision = 0;
      if not found then raise exception 'fresh edit refused'; end if;
      if (select revision from public.skill_candidates where id = 2) <> 1 then raise exception 'writer reset revision'; end if;
      update public.skill_candidates set draft_content = 'second stale edit' where id = 2 and revision = 0;
      if found then raise exception 'second writer won'; end if;
      update public.skill_candidates set draft_content = 'wrong workspace' where id = 2 and workspace_id = 'other' and revision = 1;
      if found then raise exception 'workspace filter lost'; end if;
    end $$;`);
  });

  it("advances an unprivileged upsert without granting trigger function execution", () => {
    sql(`create role candidate_writer;
      grant usage on schema public to candidate_writer;
      grant select, insert, update on public.skill_candidates to candidate_writer;
      set role candidate_writer;
      insert into public.skill_candidates (id, workspace_id, status, draft_content, revision)
        values (3, 'one', 'active', 'first', 99);
      insert into public.skill_candidates (id, workspace_id, status, draft_content, revision)
        values (3, 'one', 'archived', 'upserted', 0)
        on conflict (id) do update set status = excluded.status, draft_content = excluded.draft_content, revision = excluded.revision;
      do $$ begin
        if pg_catalog.has_function_privilege(current_user, 'public.advance_skill_candidate_row_revision()', 'execute') then
          raise exception 'writer acquired function execution';
        end if;
        if not exists (select 1 from public.skill_candidates where id = 3 and revision = 1 and status = 'archived') then
          raise exception 'upsert reset the revision';
        end if;
        update public.skill_candidates set status = 'active', draft_content = 'stale' where id = 3 and revision = 0;
        if found then raise exception 'stale edit undid upsert'; end if;
      end $$;
      reset role;`);
  });
});
