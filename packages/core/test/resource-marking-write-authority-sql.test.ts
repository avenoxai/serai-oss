import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// wave2-0924 W2-DB (backlog PRLAND-0923-F18, PRLAND-0923-F14). Until
// 20260924010000_marking_write_authority_and_rehome_owner_checks.sql the API roles held Supabase's
// default ALL on public.resource_scope_bindings (live relacl `anon=arwdDxtm, authenticated=arwdDxtm`)
// and the only write policy was `FOR ALL USING/WITH CHECK (can_write_workspace(workspace_id))`, so
// any editor could rewrite or delete ANOTHER seat's audience marking with their own JWT. Every
// application write goes through the service-role runtime store (the governed sharing path), so
// the fix takes direct DML away from anon/authenticated and narrows the write policies to the
// marking's creator or a workspace admin/owner as a second fence. The same file drops PostgreSQL 17
// MAINTAIN from agent_enrollments (F14).
//
// This file provisions its own cluster from the WHOLE tracked chain, with Supabase's default
// privileges mirrored BEFORE the chain (production reached its grants that way; a blanket grant
// afterwards would silently re-grant a revoked table). Every case below fails without the
// migration: each one carries at least one assertion about the new authority, and the cases that
// also pin an unchanged path (service role, definer writers, member reads) say so in their title.
const PORT = "55487";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");

const describePostgres = postgresAvailable() ? describe : describe.skip;

type Role = "authenticated" | "anon" | "service_role";

const digest = (): string => createHash("sha256").update(randomUUID()).digest("hex");

describePostgres("resource marking write authority (disposable PostgreSQL)", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  const ownerId = randomUUID();
  const adminId = randomUUID();
  const creatorId = randomUUID();
  const editorId = randomUUID();
  const viewerId = randomUUID();
  const outsiderId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();

  const authUser = (id: string, label: string): string => `
    insert into auth.users(id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('${id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      '${label}-${id}@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now());`;

  /** One statement under an API role, the way PostgREST runs it: role switch plus JWT claims. */
  const as = (role: Role, userId: string | null, statement: string, options: { restoreWriteGrant?: boolean } = {}): string => `
    begin;
    ${options.restoreWriteGrant
      ? "grant insert, update, delete on table public.resource_scope_bindings to authenticated;"
      : ""}
    set local role ${role};
    ${userId ? `set local request.jwt.claim.sub = '${userId}';` : ""}
    set local request.jwt.claim.role = '${role}';
    ${statement};
    rollback;`;

  /** Row count of a DML statement run under a role (always rolled back). */
  const affected = (role: Role, userId: string | null, dml: string, options: { restoreWriteGrant?: boolean } = {}): number =>
    Number(sql(as(role, userId, `with changed as (${dml} returning 1) select count(*) from changed`, options)));

  /** A marking written the way the sharing path persists one: as the table owner here. */
  function mark(input: { createdBy: string | null; seatOwnerId?: string | null; audience?: string }): string {
    const resourceId = randomUUID();
    const audience = input.audience ?? "seat-private";
    const seatOwner = input.seatOwnerId === undefined ? input.createdBy : input.seatOwnerId;
    sql(`
      insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience, seat_owner_id,
        project_id, created_by)
      values ('${workspaceId}', 'memory', '${resourceId}', '${audience}', ${seatOwner ? `'${seatOwner}'` : "null"},
        '${projectId}', ${input.createdBy ? `'${input.createdBy}'` : "null"})`);
    return resourceId;
  }

  const marking = (resourceId: string): string => sql(`
    select coalesce(string_agg(concat_ws('|', audience, coalesce(seat_owner_id::text, ''), coalesce(created_by::text, '')), ','), 'absent')
    from public.resource_scope_bindings
    where workspace_id = '${workspaceId}' and resource_kind = 'memory' and resource_id = '${resourceId}'`);

  const relacl = (table: string): string =>
    sql(`select relacl::text from pg_class where oid = 'public.${table}'::regclass`);

  beforeAll(() => {
    pg = startDisposablePostgres(PORT);
    sql = pg.sql;
    sql(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    `);
    pg.applyMigrationChain(migrationsDir);
    sql(`
      ${authUser(ownerId, "owner")}
      ${authUser(adminId, "admin")}
      ${authUser(creatorId, "creator")}
      ${authUser(editorId, "editor")}
      ${authUser(viewerId, "viewer")}
      ${authUser(outsiderId, "outsider")}
      insert into public.workspaces(id, owner_id, slug, name)
        values ('${workspaceId}', '${ownerId}', 'marking-${workspaceId}', 'marking authority');
      insert into public.projects(id, workspace_id, owner_id, slug, name)
        values ('${projectId}', '${workspaceId}', '${ownerId}', 'default', 'marking authority');
      insert into public.workspace_members(workspace_id, user_id, role, status) values
        ('${workspaceId}', '${adminId}', 'admin', 'active'),
        ('${workspaceId}', '${creatorId}', 'editor', 'active'),
        ('${workspaceId}', '${editorId}', 'editor', 'active'),
        ('${workspaceId}', '${viewerId}', 'viewer', 'active');
    `);
  }, 180_000);

  afterAll(() => pg?.stop());

  describe("table privileges, read from pg_class.relacl", () => {
    it("resource_scope_bindings: the API roles keep SELECT only, the service-role writer keeps its grant", () => {
      expect(relacl("resource_scope_bindings")).toBe(
        "{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=r/postgres,service_role=arwdDxtm/postgres}"
      );
      for (const role of ["anon", "authenticated"]) {
        for (const privilege of ["INSERT", "UPDATE", "REFERENCES"]) {
          expect(sql(`select has_any_column_privilege('${role}', 'public.resource_scope_bindings', '${privilege}')`), `${role} column ${privilege}`)
            .toBe("f");
        }
      }
    });

    it("agent_enrollments: SELECT only for every API role, PostgreSQL 17 MAINTAIN included", () => {
      // 20260923051500 revoked the writes but left `m` (live: anon=rm, authenticated=rm, service_role=rm).
      expect(relacl("agent_enrollments")).toBe(
        "{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=r/postgres,service_role=r/postgres}"
      );
    });
  });

  describe("no API-role JWT writes a marking directly", () => {
    it.each([
      ["widen another seat's private marking to workspace-shared",
        (r: string) => `update public.resource_scope_bindings set audience = 'workspace-shared', seat_owner_id = null where resource_id = '${r}'`],
      ["take over another seat's private marking",
        (r: string) => `update public.resource_scope_bindings set seat_owner_id = '${editorId}', created_by = '${editorId}' where resource_id = '${r}'`],
      ["delete another seat's marking",
        (r: string) => `delete from public.resource_scope_bindings where resource_id = '${r}'`],
      ["upsert over another seat's marking on the store's conflict target",
        (r: string) => `insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience, created_by)
          values ('${workspaceId}', 'memory', '${r}', 'workspace-shared', '${editorId}')
          on conflict (workspace_id, resource_kind, resource_id) do update set audience = excluded.audience, seat_owner_id = null`]
    ] as const)("refuses an editor JWT that tries to %s", (_label, statement) => {
      const resourceId = mark({ createdBy: creatorId });
      const before = marking(resourceId);
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, statement(resourceId))))
        .toMatch(/permission denied for table resource_scope_bindings/);
      expect(marking(resourceId)).toBe(before);
      expect(before).toBe(`seat-private|${creatorId}|${creatorId}`);
    });

    it("refuses an editor JWT that inserts a marking naming another seat as its creator", () => {
      const resourceId = randomUUID();
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, `
        insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience, seat_owner_id, created_by)
        values ('${workspaceId}', 'memory', '${resourceId}', 'seat-private', '${creatorId}', '${creatorId}')`)))
        .toMatch(/permission denied for table resource_scope_bindings/);
      expect(marking(resourceId)).toBe("absent");
    });

    it.each(["insert", "update", "delete"] as const)("refuses anon a direct %s", (op) => {
      const resourceId = mark({ createdBy: creatorId });
      const statements = {
        insert: `insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience)
          values ('${workspaceId}', 'memory', '${randomUUID()}', 'workspace-shared')`,
        update: `update public.resource_scope_bindings set audience = 'workspace-shared', seat_owner_id = null
          where resource_id = '${resourceId}'`,
        delete: `delete from public.resource_scope_bindings where resource_id = '${resourceId}'`
      };
      expect(pg.sqlExpectingFailure(as("anon", null, statements[op])))
        .toMatch(/permission denied for table resource_scope_bindings/);
      expect(marking(resourceId)).toBe(`seat-private|${creatorId}|${creatorId}`);
    });

    it.each([
      ["the marking's own creator", () => creatorId],
      ["a workspace admin", () => adminId],
      ["the workspace owner", () => ownerId]
    ] as const)("refuses %s a direct write too: every marking change goes through the governed service-role path", (_label, who) => {
      const resourceId = mark({ createdBy: creatorId });
      expect(pg.sqlExpectingFailure(as("authenticated", who(), `
        update public.resource_scope_bindings set audience = 'workspace-shared', seat_owner_id = null
        where resource_id = '${resourceId}'`)))
        .toMatch(/permission denied for table resource_scope_bindings/);
      expect(marking(resourceId)).toBe(`seat-private|${creatorId}|${creatorId}`);
    });
  });

  // Defence in depth for the day a write grant comes back (a blanket `grant … on all tables in
  // schema public`, a platform default-privilege re-apply). Each statement below runs inside a
  // rolled-back transaction that first restores INSERT/UPDATE/DELETE to authenticated.
  describe("the second fence: with a write grant restored, RLS admits only the creator or an admin/owner", () => {
    const restoreWriteGrant = true;

    it.each(["update", "delete"] as const)(
      "%s: refuses a non-creator editor and a viewer, admits the creator, an admin and the owner",
      (op) => {
        const resourceId = mark({ createdBy: creatorId });
        const dml = op === "update"
          ? `update public.resource_scope_bindings set audience = 'project-shared', seat_owner_id = null where resource_id = '${resourceId}'`
          : `delete from public.resource_scope_bindings where resource_id = '${resourceId}'`;
        expect(affected("authenticated", editorId, dml, { restoreWriteGrant }), "other editor").toBe(0);
        expect(affected("authenticated", viewerId, dml, { restoreWriteGrant }), "viewer").toBe(0);
        expect(affected("authenticated", outsiderId, dml, { restoreWriteGrant }), "outsider").toBe(0);
        expect(affected("authenticated", creatorId, dml, { restoreWriteGrant }), "creator").toBe(1);
        expect(affected("authenticated", adminId, dml, { restoreWriteGrant }), "admin").toBe(1);
        expect(affected("authenticated", ownerId, dml, { restoreWriteGrant }), "owner").toBe(1);
        expect(marking(resourceId)).toBe(`seat-private|${creatorId}|${creatorId}`);
      }
    );

    it("insert: refuses a forged creator or another seat's private seat, admits an editor's own and an admin's", () => {
      const insert = (createdBy: string, seatOwnerId: string): string => `
        insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience, seat_owner_id, created_by)
        values ('${workspaceId}', 'memory', '${randomUUID()}', 'seat-private', '${seatOwnerId}', '${createdBy}')`;
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, insert(creatorId, creatorId), { restoreWriteGrant })))
        .toMatch(/new row violates row-level security policy for table "resource_scope_bindings"/);
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, insert(editorId, creatorId), { restoreWriteGrant })))
        .toMatch(/new row violates row-level security policy for table "resource_scope_bindings"/);
      expect(pg.sqlExpectingFailure(as("authenticated", viewerId, insert(viewerId, viewerId), { restoreWriteGrant })))
        .toMatch(/new row violates row-level security policy for table "resource_scope_bindings"/);
      expect(affected("authenticated", editorId, insert(editorId, editorId), { restoreWriteGrant })).toBe(1);
      expect(affected("authenticated", adminId, insert(creatorId, creatorId), { restoreWriteGrant })).toBe(1);
    });

    it("update: the creator cannot hand the marking's creator or private seat to another seat", () => {
      const resourceId = mark({ createdBy: creatorId });
      for (const assignment of [`created_by = '${editorId}'`, `seat_owner_id = '${editorId}'`]) {
        expect(pg.sqlExpectingFailure(as("authenticated", creatorId,
          `update public.resource_scope_bindings set ${assignment} where resource_id = '${resourceId}'`, { restoreWriteGrant })), assignment)
          .toMatch(/new row violates row-level security policy for table "resource_scope_bindings"/);
      }
      // An admin may re-seat it (break-glass reassignment stays an admin decision).
      expect(affected("authenticated", adminId,
        `update public.resource_scope_bindings set seat_owner_id = '${editorId}' where resource_id = '${resourceId}'`, { restoreWriteGrant }))
        .toBe(1);
      expect(marking(resourceId)).toBe(`seat-private|${creatorId}|${creatorId}`);
    });

    it("a marking with no recorded creator (a migration backfill) is admin/owner-only", () => {
      const resourceId = mark({ createdBy: null, audience: "project-shared", seatOwnerId: null });
      const dml = `update public.resource_scope_bindings set audience = 'workspace-shared' where resource_id = '${resourceId}'`;
      expect(affected("authenticated", creatorId, dml, { restoreWriteGrant })).toBe(0);
      expect(affected("authenticated", editorId, dml, { restoreWriteGrant })).toBe(0);
      expect(affected("authenticated", adminId, dml, { restoreWriteGrant })).toBe(1);
    });

    it("replaces the editor-wide FOR ALL policy with per-command creator-or-admin policies for authenticated only", () => {
      expect(sql(`
        select string_agg(format('%s|%s|%s', polname, polcmd, polroles::regrole[]::text), ',' order by polname)
        from pg_policy where polrelid = 'public.resource_scope_bindings'::regclass
      `)).toBe([
        "delete resource scope bindings as creator or admin|d|{authenticated}",
        "insert resource scope bindings as creator or admin|a|{authenticated}",
        "read resource scope bindings|r|{-}",
        "update resource scope bindings as creator or admin|w|{authenticated}"
      ].join(","));
    });
  });

  describe("the governed writers and the member read are unchanged", () => {
    it("service_role (the runtime store) still upserts and deletes any seat's marking; an editor JWT is refused the same upsert", () => {
      const resourceId = mark({ createdBy: creatorId });
      // The statement persistResourceMarking issues: an upsert on the full business key.
      const upsert = `insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience,
          max_audience, seat_owner_id, crew_id, project_id, created_by)
        values ('${workspaceId}', 'memory', '${resourceId}', 'project-shared', null, null, null, '${projectId}', '${creatorId}')
        on conflict (workspace_id, resource_kind, resource_id) do update set audience = excluded.audience,
          seat_owner_id = excluded.seat_owner_id, project_id = excluded.project_id`;
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, upsert)))
        .toMatch(/permission denied for table resource_scope_bindings/);
      sql(`begin; set local role service_role; ${upsert}; commit;`);
      expect(marking(resourceId)).toBe(`project-shared||${creatorId}`);
      sql(`begin; set local role service_role; delete from public.resource_scope_bindings where resource_id = '${resourceId}'; commit;`);
      expect(marking(resourceId)).toBe("absent");
    });

    it("the SECURITY DEFINER skill-candidate trigger still auto-marks a new candidate that no API role could mark", () => {
      expect(sql("select has_table_privilege('authenticated', 'public.resource_scope_bindings', 'INSERT')")).toBe("f");
      const skillId = randomUUID();
      sql(`begin; set local role service_role;
        insert into public.skill_candidates(id, workspace_id, project_id, owner_id, scope, name, trigger_reason, canonical_key)
        values ('${skillId}', '${workspaceId}', '${projectId}', '${creatorId}', 'project', 'marked skill', 'seed', 'marked-${skillId}');
        commit;`);
      expect(sql(`select concat_ws('|', audience, seat_owner_id, created_by) from public.resource_scope_bindings
        where resource_kind = 'skill' and resource_id = '${skillId}'`)).toBe(`seat-private|${creatorId}|${creatorId}`);
    });

    it("claim_agent (SECURITY DEFINER) still re-homes a pen's marking that no API role may update", () => {
      expect(sql("select has_table_privilege('authenticated', 'public.resource_scope_bindings', 'UPDATE')")).toBe("f");
      const claimHash = digest();
      const pen = JSON.parse(sql(`
        set role service_role;
        select row_to_json(enrollment)::text from public.enroll_agent(
          'codex', 'marking-pen', 'Marking pen', 'coding-agent', 'cli', '${digest()}', 'sat_marking',
          '${claimHash}', 'SERAI-MARKING', 60, '{}'::jsonb) enrollment`)) as { provisional_workspace_id: string };
      const resourceId = randomUUID();
      sql(`begin; set local role service_role;
        insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience)
        values ('${pen.provisional_workspace_id}', 'memory', '${resourceId}', 'workspace-shared');
        commit;`);
      sql(`begin; set local role service_role;
        select * from public.claim_agent('${claimHash}', '${workspaceId}', '${ownerId}', '${projectId}');
        commit;`);
      expect(sql(`select workspace_id from public.resource_scope_bindings where resource_id = '${resourceId}'`)).toBe(workspaceId);
    });

    it("a member's JWT still reads its workspace's markings, an outsider's reads none, and neither writes", () => {
      const resourceId = mark({ createdBy: creatorId });
      const read = `select count(*) from public.resource_scope_bindings where resource_id = '${resourceId}'`;
      expect(sql(as("authenticated", editorId, read)).split("\n").at(-1)).toBe("1");
      expect(sql(as("authenticated", viewerId, read)).split("\n").at(-1)).toBe("1");
      expect(sql(as("authenticated", outsiderId, read)).split("\n").at(-1)).toBe("0");
      expect(pg.sqlExpectingFailure(as("authenticated", outsiderId, `
        insert into public.resource_scope_bindings(workspace_id, resource_kind, resource_id, audience, created_by)
        values ('${workspaceId}', 'memory', '${randomUUID()}', 'workspace-shared', '${outsiderId}')`)))
        .toMatch(/permission denied for table resource_scope_bindings/);
    });
  });
});
