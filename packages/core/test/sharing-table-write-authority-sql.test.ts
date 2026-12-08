import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// wave2-0924 W2-DB (backlog W2DB-0924-F1, the same class as PRLAND-0923-F18). Until
// 20260924030000_sharing_tables_write_authority.sql the five sibling sharing tables carried
// Supabase's default ALL for anon/authenticated (live relacl `arwdDxtm`) and one write policy
// `FOR ALL USING/WITH CHECK (can_write_workspace(workspace_id))`, so any editor's JWT could share a
// workspace resource with another workspace, join another seat's crew, or forge and erase the
// promotion and contribution evidence. Every application write goes through the service-role
// runtime store, so the fix revokes direct DML from the API roles and narrows the write policies as
// a second fence: crews to their creator or an admin/owner, crew members to the crew's creator or an
// admin/owner, and grants, promotions and contributors to an admin/owner.
//
// Own cluster, whole tracked chain, Supabase default privileges mirrored BEFORE the chain. Every
// case fails without the migration: each carries at least one assertion about the new authority,
// and the cases that also pin an unchanged path say so in their title.
const PORT = "55493";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");

const describePostgres = postgresAvailable() ? describe : describe.skip;

type Role = "authenticated" | "anon" | "service_role";
type Table = "resource_crews" | "resource_crew_members" | "resource_share_grants" | "resource_promotions" | "resource_contributors";
const TABLES: readonly Table[] = [
  "resource_crews",
  "resource_crew_members",
  "resource_share_grants",
  "resource_promotions",
  "resource_contributors"
];

const digest = (): string => createHash("sha256").update(randomUUID()).digest("hex");

describePostgres("sharing table write authority (disposable PostgreSQL)", () => {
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
  const granteeWorkspaceId = randomUUID();
  const targetSkillId = randomUUID();

  const authUser = (id: string, label: string): string => `
    insert into auth.users(id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('${id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      '${label}-${id}@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now());`;

  /** One statement under an API role, the way PostgREST runs it: role switch plus JWT claims. */
  const as = (role: Role, userId: string | null, statement: string, options: { restoreWriteGrant?: Table } = {}): string => `
    begin;
    ${options.restoreWriteGrant ? `grant insert, update, delete on table public.${options.restoreWriteGrant} to authenticated;` : ""}
    set local role ${role};
    ${userId ? `set local request.jwt.claim.sub = '${userId}';` : ""}
    set local request.jwt.claim.role = '${role}';
    ${statement};
    rollback;`;

  const affected = (userId: string, dml: string, restoreWriteGrant: Table): number =>
    Number(sql(as("authenticated", userId, `with changed as (${dml} returning 1) select count(*) from changed`, { restoreWriteGrant })));

  /** The INSERT the governed path would issue for one row, `by` being the row's provenance seat. */
  function insertStatement(table: Table, by: string, context: { crewId?: string } = {}): string {
    const tag = randomUUID();
    switch (table) {
      case "resource_crews":
        return `insert into public.resource_crews(id, workspace_id, scope, name, slug, created_by)
          values ('${tag}', '${workspaceId}', 'global', 'crew ${tag}', 'crew-${tag}', '${by}')`;
      case "resource_crew_members":
        return `insert into public.resource_crew_members(id, workspace_id, crew_id, owner_id, role, added_by)
          values ('${tag}', '${workspaceId}', '${context.crewId}', '${by}', 'editor', '${by}')`;
      case "resource_share_grants":
        return `insert into public.resource_share_grants(id, workspace_id, resource_kind, resource_id, grantee_workspace_id,
            permission, status, granted_by, expires_at)
          values ('${tag}', '${workspaceId}', 'skill', '${targetSkillId}', '${granteeWorkspaceId}', 'read', 'active', '${by}',
            now() + interval '1 day')`;
      case "resource_promotions":
        return `insert into public.resource_promotions(id, workspace_id, resource_kind, resource_id, from_audience, to_audience,
            status, policy_decision, requested_by)
          values ('${tag}', '${workspaceId}', 'memory', '${randomUUID()}', 'seat-private', 'workspace-shared', 'pending',
            'needs_approval', '${by}')`;
      case "resource_contributors":
        return `insert into public.resource_contributors(id, workspace_id, resource_kind, resource_id, canonical_key,
            contributor_owner_id, content_hash, contribution_kind)
          values ('${tag}', '${workspaceId}', 'skill', '${targetSkillId}', 'skill-${tag}', '${by}', '${digest()}', 'author')`;
    }
  }

  /** A row the governed path wrote (here as the table owner), with `by` as its provenance seat. */
  function seed(table: Table, by: string): { id: string; crewId?: string } {
    if (table === "resource_crew_members") {
      // The member row is about the OTHER editor, in a crew `by` created.
      const crewId = seed("resource_crews", by).id;
      const id = randomUUID();
      sql(`insert into public.resource_crew_members(id, workspace_id, crew_id, owner_id, role, added_by)
        values ('${id}', '${workspaceId}', '${crewId}', '${editorId}', 'editor', '${by}')`);
      return { id, crewId };
    }
    const statement = insertStatement(table, by);
    const id = /values \('([0-9a-f-]{36})'/.exec(statement)![1]!;
    sql(statement);
    return { id };
  }

  const UPDATE: Record<Table, string> = {
    resource_crews: "name = 'renamed'",
    resource_crew_members: "role = 'admin'",
    resource_share_grants: "permission = 'raw-io'",
    resource_promotions: "status = 'applied'",
    resource_contributors: "contribution_kind = 'merge'"
  };
  const update = (table: Table, id: string): string => `update public.${table} set ${UPDATE[table]} where id = '${id}'`;
  const remove = (table: Table, id: string): string => `delete from public.${table} where id = '${id}'`;
  const row = (table: Table, id: string): string =>
    sql(`select coalesce((select (to_jsonb(r) - 'updated_at')::text from public.${table} r where id = '${id}'), 'absent')`);
  const relacl = (table: Table): string => sql(`select relacl::text from pg_class where oid = 'public.${table}'::regclass`);
  const denied = (table: Table): RegExp => new RegExp(`permission denied for table ${table}`);
  const rlsDenied = (table: Table): RegExp => new RegExp(`new row violates row-level security policy for table "${table}"`);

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
      insert into public.workspaces(id, owner_id, slug, name) values
        ('${workspaceId}', '${ownerId}', 'sharing-${workspaceId}', 'sharing authority'),
        ('${granteeWorkspaceId}', '${outsiderId}', 'grantee-${granteeWorkspaceId}', 'grantee');
      insert into public.projects(id, workspace_id, owner_id, slug, name)
        values ('${projectId}', '${workspaceId}', '${ownerId}', 'default', 'sharing authority');
      insert into public.workspace_members(workspace_id, user_id, role, status) values
        ('${workspaceId}', '${adminId}', 'admin', 'active'),
        ('${workspaceId}', '${creatorId}', 'editor', 'active'),
        ('${workspaceId}', '${editorId}', 'editor', 'active'),
        ('${workspaceId}', '${viewerId}', 'viewer', 'active');
      insert into public.skill_candidates(id, workspace_id, project_id, owner_id, scope, name, trigger_reason, canonical_key)
        values ('${targetSkillId}', '${workspaceId}', '${projectId}', '${creatorId}', 'project', 'shared skill', 'seed', 'shared-skill');
    `);
  }, 180_000);

  afterAll(() => pg?.stop());

  describe("table privileges, read from pg_class.relacl", () => {
    it.each(TABLES)("%s: the API roles keep SELECT only, the service-role writer keeps its grant", (table) => {
      expect(relacl(table)).toBe(
        "{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=r/postgres,service_role=arwdDxtm/postgres}"
      );
      for (const role of ["anon", "authenticated"]) {
        for (const privilege of ["INSERT", "UPDATE", "REFERENCES"]) {
          expect(sql(`select has_any_column_privilege('${role}', 'public.${table}', '${privilege}')`), `${role} column ${privilege}`)
            .toBe("f");
        }
      }
    });
  });

  describe("no API-role JWT writes a sharing row directly", () => {
    const matrix = TABLES.flatMap((table) => (["insert", "update", "delete"] as const).map((op) => [table, op] as const));

    it.each(matrix)("%s: refuses an editor JWT a direct %s", (table, op) => {
      const seeded = seed(table, creatorId);
      const before = row(table, seeded.id);
      const statement = op === "insert"
        ? insertStatement(table, editorId, { crewId: seeded.crewId ?? seed("resource_crews", creatorId).id })
        : op === "update" ? update(table, seeded.id) : remove(table, seeded.id);
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, statement))).toMatch(denied(table));
      expect(row(table, seeded.id)).toBe(before);
      expect(before).not.toBe("absent");
    });

    it.each(TABLES)("%s: refuses anon every direct write", (table) => {
      const seeded = seed(table, creatorId);
      const crewId = seeded.crewId ?? seed("resource_crews", creatorId).id;
      for (const statement of [insertStatement(table, creatorId, { crewId }), update(table, seeded.id), remove(table, seeded.id)]) {
        expect(pg.sqlExpectingFailure(as("anon", null, statement)), statement).toMatch(denied(table));
      }
      expect(row(table, seeded.id)).not.toBe("absent");
    });

    it.each(TABLES)("%s: refuses even a workspace admin's and the owner's JWT: every write goes through the governed path", (table) => {
      const seeded = seed(table, creatorId);
      for (const who of [adminId, ownerId, creatorId]) {
        expect(pg.sqlExpectingFailure(as("authenticated", who, update(table, seeded.id))), who).toMatch(denied(table));
      }
    });
  });

  // Defence in depth for the day a write grant comes back. Each statement runs inside a
  // rolled-back transaction that first restores INSERT/UPDATE/DELETE on that table to authenticated.
  describe("the second fence: with a write grant restored, RLS admits only the right actor", () => {
    it.each(["update", "delete"] as const)("resource_crews %s: the crew's creator or an admin/owner, no other editor or viewer", (op) => {
      const { id } = seed("resource_crews", creatorId);
      const dml = op === "update" ? update("resource_crews", id) : remove("resource_crews", id);
      expect(affected(editorId, dml, "resource_crews"), "other editor").toBe(0);
      expect(affected(viewerId, dml, "resource_crews"), "viewer").toBe(0);
      expect(affected(creatorId, dml, "resource_crews"), "creator").toBe(1);
      expect(affected(adminId, dml, "resource_crews"), "admin").toBe(1);
      expect(affected(ownerId, dml, "resource_crews"), "owner").toBe(1);
    });

    it("resource_crews insert: an editor may create its own crew, never one recorded as another seat's", () => {
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, insertStatement("resource_crews", creatorId),
        { restoreWriteGrant: "resource_crews" }))).toMatch(rlsDenied("resource_crews"));
      expect(affected(editorId, insertStatement("resource_crews", editorId), "resource_crews")).toBe(1);
      expect(affected(adminId, insertStatement("resource_crews", creatorId), "resource_crews")).toBe(1);
    });

    it.each(["update", "delete"] as const)(
      "resource_crew_members %s: the crew's creator or an admin/owner, not the member itself nor another editor",
      (op) => {
        // The member row is about editorId, in a crew creatorId created.
        const { id } = seed("resource_crew_members", creatorId);
        const dml = op === "update" ? update("resource_crew_members", id) : remove("resource_crew_members", id);
        expect(affected(editorId, dml, "resource_crew_members"), "the member itself").toBe(0);
        expect(affected(viewerId, dml, "resource_crew_members"), "viewer").toBe(0);
        expect(affected(creatorId, dml, "resource_crew_members"), "crew creator").toBe(1);
        expect(affected(adminId, dml, "resource_crew_members"), "admin").toBe(1);
        expect(affected(ownerId, dml, "resource_crew_members"), "owner").toBe(1);
      }
    );

    it("resource_crew_members insert: nobody joins another seat's crew; its creator and an admin may add members", () => {
      const crewId = seed("resource_crews", creatorId).id;
      const join = (by: string, addedBy: string): string => `
        insert into public.resource_crew_members(workspace_id, crew_id, owner_id, role, added_by)
        values ('${workspaceId}', '${crewId}', '${editorId}', 'editor', '${addedBy}')`;
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, join(editorId, editorId),
        { restoreWriteGrant: "resource_crew_members" }))).toMatch(rlsDenied("resource_crew_members"));
      expect(pg.sqlExpectingFailure(as("authenticated", creatorId, join(creatorId, editorId),
        { restoreWriteGrant: "resource_crew_members" }))).toMatch(rlsDenied("resource_crew_members"));
      expect(affected(creatorId, join(creatorId, creatorId), "resource_crew_members")).toBe(1);
      expect(affected(adminId, join(adminId, adminId), "resource_crew_members")).toBe(1);
    });

    it.each(["resource_share_grants", "resource_promotions", "resource_contributors"] as const)(
      "%s: admin/owner only, even for the seat recorded as its grantor, requester or contributor",
      (table) => {
        const { id } = seed(table, creatorId);
        for (const dml of [update(table, id), remove(table, id)]) {
          expect(affected(creatorId, dml, table), `provenance seat: ${dml}`).toBe(0);
          expect(affected(editorId, dml, table), `other editor: ${dml}`).toBe(0);
          expect(affected(adminId, dml, table), `admin: ${dml}`).toBe(1);
          expect(affected(ownerId, dml, table), `owner: ${dml}`).toBe(1);
        }
        expect(pg.sqlExpectingFailure(as("authenticated", creatorId, insertStatement(table, creatorId), { restoreWriteGrant: table })))
          .toMatch(rlsDenied(table));
        expect(affected(adminId, insertStatement(table, adminId), table)).toBe(1);
      }
    );

    it("replaces each editor-wide FOR ALL policy with per-command policies for authenticated only", () => {
      const expected = (table: Table, label: string, suffix: string): string[] => [
        `${table}:delete ${label} ${suffix}|d|{authenticated}`,
        `${table}:insert ${label} ${suffix}|a|{authenticated}`,
        `${table}:read ${label}|r|{-}`,
        `${table}:update ${label} ${suffix}|w|{authenticated}`
      ];
      expect(sql(`
        select string_agg(format('%s:%s|%s|%s', polrelid::regclass, polname, polcmd, polroles::regrole[]::text), ','
          order by polrelid::regclass::text, polname)
        from pg_policy where polrelid in (${TABLES.map((table) => `'public.${table}'::regclass`).join(", ")})
      `).split(",")).toEqual([
        ...expected("resource_contributors", "resource contributors", "as admin"),
        ...expected("resource_crew_members", "resource crew members", "as crew creator or admin"),
        ...expected("resource_crews", "resource crews", "as creator or admin"),
        ...expected("resource_promotions", "resource promotions", "as admin"),
        ...expected("resource_share_grants", "resource share grants", "as admin")
      ]);
    });
  });

  describe("the governed writers and the member read are unchanged", () => {
    it.each(TABLES)("%s: service_role still inserts, updates and deletes; an editor JWT is refused the same insert", (table) => {
      const crewId = seed("resource_crews", creatorId).id;
      const statement = insertStatement(table, creatorId, { crewId });
      expect(pg.sqlExpectingFailure(as("authenticated", editorId, statement))).toMatch(denied(table));
      const id = /values \('([0-9a-f-]{36})'/.exec(statement)![1]!;
      sql(`begin; set local role service_role; ${statement}; ${update(table, id)}; commit;`);
      expect(row(table, id)).not.toBe("absent");
      sql(`begin; set local role service_role; ${remove(table, id)}; commit;`);
      expect(row(table, id)).toBe("absent");
    });

    it("claim_agent (SECURITY DEFINER) still re-homes a pen's crews, members, grants, promotions and contributors", () => {
      for (const table of TABLES) {
        expect(sql(`select has_table_privilege('authenticated', 'public.${table}', 'UPDATE')`), table).toBe("f");
      }
      const claimHash = digest();
      const pen = JSON.parse(sql(`
        set role service_role;
        select row_to_json(enrollment)::text from public.enroll_agent(
          'codex', 'sharing-pen', 'Sharing pen', 'coding-agent', 'cli', '${digest()}', 'sat_sharing',
          '${claimHash}', 'SERAI-SHARING', 60, '{}'::jsonb) enrollment`)) as { provisional_workspace_id: string };
      const w = pen.provisional_workspace_id;
      const o = sql(`select owner_id from public.workspaces where id = '${w}'`);
      const [skill, crew, member, grant, promotion, contributor] = Array.from({ length: 6 }, () => randomUUID());
      sql(`begin; set local role service_role;
        insert into public.skill_candidates(id, workspace_id, owner_id, scope, name, trigger_reason, canonical_key)
          values ('${skill}', '${w}', '${o}', 'global', 'pen skill', 'seed', 'pen-skill-${skill}');
        insert into public.resource_crews(id, workspace_id, scope, name, slug, created_by)
          values ('${crew}', '${w}', 'global', 'pen crew', 'pen-crew', '${o}');
        insert into public.resource_crew_members(id, workspace_id, crew_id, owner_id, added_by)
          values ('${member}', '${w}', '${crew}', '${o}', '${o}');
        insert into public.resource_share_grants(id, workspace_id, resource_kind, resource_id, grantee_workspace_id, permission,
            granted_by, expires_at)
          values ('${grant}', '${w}', 'skill', '${skill}', '${granteeWorkspaceId}', 'read', '${o}', now() + interval '1 day');
        insert into public.resource_promotions(id, workspace_id, resource_kind, resource_id, from_audience, to_audience, status,
            policy_decision, requested_by)
          values ('${promotion}', '${w}', 'skill', '${skill}', 'seat-private', 'project-shared', 'applied', 'allow', '${o}');
        insert into public.resource_contributors(id, workspace_id, resource_kind, resource_id, canonical_key,
            contributor_owner_id, content_hash, contribution_kind)
          values ('${contributor}', '${w}', 'skill', '${skill}', 'pen-skill-${skill}', '${o}', '${digest()}', 'author');
        commit;`);
      sql(`begin; set local role service_role;
        select * from public.claim_agent('${claimHash}', '${workspaceId}', '${ownerId}', '${projectId}');
        commit;`);
      const ids: Record<Table, string> = {
        resource_crews: crew!, resource_crew_members: member!, resource_share_grants: grant!,
        resource_promotions: promotion!, resource_contributors: contributor!
      };
      for (const table of TABLES) {
        expect(sql(`select workspace_id from public.${table} where id = '${ids[table]}'`), table).toBe(workspaceId);
      }
    });

    it.each(TABLES)("%s: a member's JWT still reads its workspace's rows, an outsider's reads none, and neither writes", (table) => {
      const { id } = seed(table, creatorId);
      const read = `select count(*) from public.${table} where id = '${id}'`;
      expect(sql(as("authenticated", editorId, read)), "editor").toBe("1");
      expect(sql(as("authenticated", viewerId, read)), "viewer").toBe("1");
      expect(sql(as("authenticated", outsiderId, read)), "outsider").toBe(table === "resource_share_grants" ? "1" : "0");
      expect(pg.sqlExpectingFailure(as("authenticated", viewerId, remove(table, id)))).toMatch(denied(table));
    });
  });
});
