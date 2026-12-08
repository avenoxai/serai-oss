import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// prland-0923 L7 (backlog PRLAND-0923-F1). Every claim path re-homes a provisional pen by running
// `update public.<table> set workspace_id/owner_id/project_id … where workspace_id = <pen>` over
// each table in agent_enrollment_rehome_tables(). Five registered tables carried a BEFORE UPDATE
// guard that refused that rewrite, so ONE such row in a pen aborted the whole claim and left the
// enrollment pending forever. `20260923051500_claim_rehome_admission_for_blocking_guards.sql`
// admits exactly the claim re-home shape in each guard.
//
// This file provisions its own cluster from the WHOLE tracked chain, so it runs on an ordinary gate
// wherever `initdb` exists and skips cleanly where it does not. Without that migration the
// re-home matrix and the catalog scan below fail; the WORM block passes either way, which is the
// point: the admission must not open anything else.
//
// Round 2 (reports/prland-0923/L7-INDEPENDENT-REVIEW.md). The admission trusts "a pending
// agent_enrollments row names this workspace", so the same migration revokes every write privilege
// on that table from the API roles and each guard also requires the source workspace to be owned by
// enroll_agent's system owner. The last three describe blocks fail against the round-1 body.
const PORT = "55479";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");

const describePostgres = postgresAvailable() ? describe : describe.skip;

const digest = (): string => createHash("sha256").update(randomUUID()).digest("hex");

type Kind = "sessions" | "worklog_entries" | "health_score_snapshots" | "war_room_events" | "tool_invocation_sagas";
const KINDS: readonly Kind[] = [
  "sessions",
  "worklog_entries",
  "health_score_snapshots",
  "war_room_events",
  "tool_invocation_sagas"
];
/** `war_room_events` carries no owner column; every other kind is re-owned by the claim. */
const OWNED: ReadonlySet<Kind> = new Set(KINDS.filter((kind) => kind !== "war_room_events"));

/** enroll_agent's `v_system_owner`: every provisional pen is owned by it until the claim deletes it. */
const SYSTEM_OWNER = "00000000-0000-4000-8000-000000000001";
const GUARD_FUNCTIONS = [
  "guard_session_binding_immutable",
  "forbid_worklog_entry_mutation",
  "forbid_health_score_snapshot_mutation",
  "reject_war_room_event_mutation",
  "guard_memory_reconciliation_saga_transition"
] as const;

type ClaimPath = "claim_agent" | "claim_agent_with_invitation" | "claim_agent_with_invitation_as_invitee";
const CLAIM_PATHS: readonly ClaimPath[] = [
  "claim_agent",
  "claim_agent_with_invitation",
  "claim_agent_with_invitation_as_invitee"
];

interface Pen {
  agentId: string;
  workspaceId: string;
  projectId: string;
  ownerId: string;
  claimHash: string;
}

describePostgres("agent claim re-home through append-only and binding guards (disposable PostgreSQL)", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  const targetOwnerId = randomUUID();
  const inviteeId = randomUUID();
  const inviteeEmail = "claim-invitee@example.invalid";
  const targetWorkspaceId = randomUUID();
  const targetProjectId = randomUUID();
  const inviterActorId = randomUUID();
  // An ordinary, already-claimed tenant: its rows are never inside a pending pen.
  const settledOwnerId = randomUUID();
  const settledWorkspaceId = randomUUID();
  const settledProjectId = randomUUID();
  const settledActorId = randomUUID();
  // A foreign tenant used as an illegitimate destination.
  const foreignOwnerId = randomUUID();
  const foreignWorkspaceId = randomUUID();
  const foreignProjectId = randomUUID();

  const authUser = (id: string, email: string): string => `
    insert into auth.users(id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values ('${id}', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      '${email}', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now());`;

  function enroll(): Pen {
    const claimHash = digest();
    const enrolled = JSON.parse(sql(`
      set role service_role;
      select row_to_json(enrollment)::text
      from public.enroll_agent(
        'codex', 'claim-rehome', 'Claim re-home', 'coding-agent', 'cli',
        '${digest()}', 'sat_rehome', '${claimHash}', 'SERAI-REHOME', 60, '{}'::jsonb
      ) enrollment
    `)) as { agent_id: string; provisional_workspace_id: string; provisional_project_id: string };
    return {
      agentId: enrolled.agent_id,
      workspaceId: enrolled.provisional_workspace_id,
      projectId: enrolled.provisional_project_id,
      ownerId: sql(`select owner_id from public.workspaces where id = '${enrolled.provisional_workspace_id}'`),
      claimHash
    };
  }

  /** One row of `kind` in the given scope, written the way a pre-claim agent's runtime writes it. */
  function seedRow(kind: Kind, scope: { workspaceId: string; projectId: string; ownerId: string; agentId: string }, sessionId?: string): string {
    const { workspaceId, projectId, ownerId, agentId } = scope;
    const session = sessionId ? `'${sessionId}'` : "null";
    const statements: Record<Kind, string> = {
      sessions: `insert into public.sessions(workspace_id, project_id, owner_id, scope, agent_id, title)
        values ('${workspaceId}', '${projectId}', '${ownerId}', 'project', '${agentId}', 'pre-claim session')`,
      worklog_entries: `insert into public.worklog_entries(workspace_id, project_id, owner_id, scope, actor_id,
          surface, session_id, kind, title, summary, refs)
        values ('${workspaceId}', '${projectId}', '${ownerId}', 'project', '${agentId}', 'codex', ${session},
          'decision', 'pre-claim decision', 'recorded before the human claimed', '{"weight": 0.5}'::jsonb)`,
      health_score_snapshots: `insert into public.health_score_snapshots(workspace_id, project_id, owner_id, scope,
          axes, missing_signals, score_version)
        values ('${workspaceId}', '${projectId}', '${ownerId}', 'project', '{"receipts": 0.5}'::jsonb,
          '["skills"]'::jsonb, 'v1')`,
      war_room_events: `insert into public.war_room_events(workspace_id, project_id, session_id, actor_id, surface,
          event_type, safe_title, safe_payload, idempotency_key)
        values ('${workspaceId}', '${projectId}', ${session}, '${agentId}', 'codex', 'tool_call_started',
          'pre-claim tool call', '{"tool": "hub.search", "weight": 0.5}'::jsonb, '${randomUUID()}')`,
      tool_invocation_sagas: `insert into public.tool_invocation_sagas(workspace_id, project_id, owner_id, scope,
          actor_id, session_id, tool_name, provider, input_hash, state, output_hash, input_payload)
        values ('${workspaceId}', '${projectId}', '${ownerId}', 'project', '${agentId}', ${session},
          'hub.record_memory', 'serai', '${"a".repeat(64)}', 'effect_observed', '${"b".repeat(64)}',
          '{"weight": 0.5}'::jsonb)`
    };
    return sql(`set role service_role; ${statements[kind]} returning id`);
  }

  /** Everything but the tenancy columns, and `updated_at`, which a sibling trigger restamps. */
  const evidence = (kind: Kind, id: string): string => sql(`
    select (to_jsonb(row_value) - 'workspace_id' - 'project_id' - 'owner_id' - 'updated_at')::text
    from public.${kind} row_value where id = '${id}'`);

  const tenancy = (kind: Kind, id: string): string => sql(`
    select concat_ws(':', workspace_id, project_id${OWNED.has(kind) ? ", owner_id" : ""})
    from public.${kind} where id = '${id}'`);

  /**
   * The service-role statement that runs one claim path for this claim code. The invitation paths
   * mint their invitation first. The bearer path claims under the inviter's owner (claim_agent's
   * caller); the email-bound path claims under the verified invitee.
   */
  function claimCall(path: ClaimPath, claimHash: string): { statement: string; ownerId: string } {
    if (path === "claim_agent") {
      return {
        statement: `set role service_role; select row_to_json(claimed)::text from public.claim_agent(
          '${claimHash}', '${targetWorkspaceId}', '${targetOwnerId}', '${targetProjectId}') claimed`,
        ownerId: targetOwnerId
      };
    }
    const code = digest();
    const invitee = path === "claim_agent_with_invitation_as_invitee";
    sql(`
      insert into public.join_invitations(workspace_id, project_id, seat_role, code_hash, code_preview,
        expires_at, created_by_actor_id, invite_email)
      values ('${targetWorkspaceId}', '${targetProjectId}', 'editor', '${code}', 'JI-REHOME',
        now() + interval '1 hour', '${inviterActorId}', ${invitee ? `'${inviteeEmail}'` : "null"})
    `);
    const call = invitee
      ? `public.claim_agent_with_invitation_as_invitee('${claimHash}', '${code}', '${inviteeId}', '${inviteeEmail}', null)`
      : `public.claim_agent_with_invitation('${claimHash}', '${code}', null, null, null)`;
    return {
      statement: `set role service_role; select row_to_json(claimed)::text from ${call} claimed`,
      ownerId: invitee ? inviteeId : targetOwnerId
    };
  }

  function claim(path: ClaimPath, pen: Pen): { rehomedCounts: Record<string, number>; ownerId: string } {
    const { statement, ownerId } = claimCall(path, pen.claimHash);
    const claimed = JSON.parse(sql(statement)) as { outcome?: string; rehomed_counts: Record<string, number> };
    if (path !== "claim_agent") expect(claimed.outcome).toBe("claimed");
    return { rehomedCounts: claimed.rehomed_counts, ownerId };
  }

  const expectClaimedAndPenRetired = (pen: Pen): void => {
    expect(sql(`select count(*) from public.workspaces where id = '${pen.workspaceId}'`)).toBe("0");
    expect(sql(`select status from public.agent_enrollments where agent_id = '${pen.agentId}'`)).toBe("claimed");
    expect(sql(`select workspace_id from public.agent_identities where id = '${pen.agentId}'`)).toBe(targetWorkspaceId);
  };

  /** A claim-shaped transaction run by hand: marker on, the pen's agent moved first, as each path does. */
  const insideClaimShape = (pen: Pen, destination: { workspaceId: string; ownerId: string }, statement: string): string => `
    begin;
    select set_config('serai.allow_version_ledger_rehome', 'on', true);
    update public.agent_identities set workspace_id = '${destination.workspaceId}', owner_id = '${destination.ownerId}',
      project_id = null, scope = 'global'
    where id = '${pen.agentId}';
    ${statement};
    commit;`;

  const REFUSAL: Record<Kind, RegExp> = {
    sessions: /workspace\/project\/agent ownership is immutable/,
    worklog_entries: /worklog_entries are append-only and cannot be updated/,
    health_score_snapshots: /health_score_snapshots are append-only and cannot be updated/,
    war_room_events: /war_room_events is append-only; UPDATE is forbidden/,
    tool_invocation_sagas: /trusted saga identity is immutable/
  };
  const settled = () => ({
    workspaceId: settledWorkspaceId, projectId: settledProjectId, ownerId: settledOwnerId, agentId: settledActorId
  });
  const moveTo = (kind: Kind, id: string, workspaceId: string, projectId: string, ownerId: string): string =>
    `update public.${kind} set workspace_id = '${workspaceId}', project_id = '${projectId}'${
      OWNED.has(kind) ? `, owner_id = '${ownerId}'` : ""} where id = '${id}'`;

  beforeAll(() => {
    pg = startDisposablePostgres(PORT);
    sql = pg.sql;
    // Supabase grants ALL on every new public table and sequence to the three API roles through
    // default privileges (production agent_enrollments carried `arwdDxtm` for each until this
    // change). Mirror that BEFORE the chain so each migration's own revokes are what this cluster
    // ends up with; a blanket grant after the chain would silently re-grant a revoked table.
    sql(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    `);
    pg.applyMigrationChain(migrationsDir);
    sql(`
      ${authUser(targetOwnerId, "claim-owner@example.invalid")}
      ${authUser(inviteeId, inviteeEmail)}
      ${authUser(settledOwnerId, "settled-owner@example.invalid")}
      ${authUser(foreignOwnerId, "foreign-owner@example.invalid")}
      insert into public.workspaces(id, owner_id, slug, name) values
        ('${targetWorkspaceId}', '${targetOwnerId}', 'claim-target-${targetWorkspaceId}', 'claim target'),
        ('${settledWorkspaceId}', '${settledOwnerId}', 'settled-${settledWorkspaceId}', 'settled tenant'),
        ('${foreignWorkspaceId}', '${foreignOwnerId}', 'foreign-${foreignWorkspaceId}', 'foreign tenant');
      insert into public.projects(id, workspace_id, owner_id, slug, name) values
        ('${targetProjectId}', '${targetWorkspaceId}', '${targetOwnerId}', 'default', 'claim target'),
        ('${settledProjectId}', '${settledWorkspaceId}', '${settledOwnerId}', 'default', 'settled tenant'),
        ('${foreignProjectId}', '${foreignWorkspaceId}', '${foreignOwnerId}', 'default', 'foreign tenant');
      insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name) values
        ('${inviterActorId}', '${targetWorkspaceId}', null, '${targetOwnerId}', 'global', 'codex', 'inviter', 'inviter'),
        ('${settledActorId}', '${settledWorkspaceId}', null, '${settledOwnerId}', 'global', 'codex', 'settled', 'settled');
    `);
  }, 180_000);

  afterAll(() => pg?.stop());

  describe("catalog", () => {
    it("leaves no re-home table with an UPDATE guard that is blind to the claim re-home, beyond the reviewed set", () => {
      // The class scan that would have caught every instance of this defect, including the next one:
      // a BEFORE UPDATE row trigger on a registered table whose body never consults the re-home
      // marker. What remains is reviewed: updated_at stamps, the skill candidate revision
      // counter (its real claim behavior is pinned below), and scope checks that pass because
      // their parent tables are re-homed earlier in the registry.
      const blind = sql(`
        with registry as (select unnest(public.agent_enrollment_rehome_tables()) as name)
        select coalesce(string_agg(format('%s:%s', c.relname, p.proname), ',' order by c.relname, p.proname), '')
        from registry
        join pg_class c on c.relname = registry.name and c.relnamespace = 'public'::regnamespace
        join pg_trigger tg on tg.tgrelid = c.oid and not tg.tgisinternal
          and (tg.tgtype & 1) = 1 and (tg.tgtype & 2) = 2 and (tg.tgtype & 16) = 16
        join pg_proc p on p.oid = tg.tgfoid
        where p.prosrc not like '%allow_version_ledger_rehome%'
      `).split(",").filter(Boolean);
      expect(blind).toEqual([
        "operation_dataset_links:enforce_operation_dataset_link_scope",
        "resource_share_grants:assert_resource_share_grant_target",
        "scratchpad_note_occurrences:enforce_scratchpad_note_occurrence_scope",
        "scratchpad_notes:set_scratchpad_notes_updated_at",
        "skill_candidates:advance_skill_candidate_row_revision",
        "tool_invocation_sagas:set_tool_invocation_sagas_updated_at",
        "workspace_setup_progress:set_workspace_setup_progress_updated_at",
        "workspace_tuning_overrides:set_workspace_tuning_overrides_updated_at"
      ]);
    });

    it.each(CLAIM_PATHS)("%s re-homes a skill candidate and advances its database-owned revision", (path) => {
      const pen = enroll();
      const skillId = randomUUID();
      sql(`insert into public.skill_candidates
          (id, workspace_id, project_id, owner_id, scope, name, trigger_reason, canonical_key, draft_content)
        values ('${skillId}', '${pen.workspaceId}', '${pen.projectId}', '${pen.ownerId}', 'project',
          'claim revision ${skillId}', 'seed', 'claim-revision-${skillId}', 'preserved skill body');`);
      const before = JSON.parse(sql(`select row_to_json(candidate)::text
        from public.skill_candidates candidate where id = '${skillId}'`)) as Record<string, unknown>;
      expect(before.revision).toBe(0);

      const { rehomedCounts, ownerId } = claim(path, pen);

      expect(rehomedCounts.skill_candidates).toBe(1);
      expect(JSON.parse(sql(`select row_to_json(candidate)::text
        from public.skill_candidates candidate where id = '${skillId}'`))).toEqual({
        ...before,
        workspace_id: targetWorkspaceId,
        project_id: targetProjectId,
        owner_id: ownerId,
        revision: 1
      });
      expectClaimedAndPenRetired(pen);
    });

    it.each([
      ["operation_dataset_links", ["datasets", "operations"]],
      ["resource_share_grants", [
        "memories", "skill_candidates", "skill_packages", "tool_call_receipts", "tool_catalog_entries",
        "context_sources", "documents", "facts", "integration_connections", "mcp_connections"
      ]],
      ["scratchpad_note_occurrences", ["scratchpad_notes"]]
    ])("re-homes every parent that %s's scope guard reads before the table itself", (child, parents) => {
      const position = (table: string): number =>
        Number(sql(`select coalesce(array_position(public.agent_enrollment_rehome_tables(), '${table}'), 0)`));
      expect(position(child)).toBeGreaterThan(0);
      for (const parent of parents) {
        expect(position(parent), parent).toBeGreaterThan(0);
        expect(position(parent), `${parent} before ${child}`).toBeLessThan(position(child));
      }
    });

    it("keeps each replaced guard's security mode, search_path and trigger bindings", () => {
      expect(sql(`
        select string_agg(format('%s|%s|%s', p.proname, p.prosecdef, array_to_string(p.proconfig, ';')), ',' order by p.proname)
        from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.proname in (
          'guard_session_binding_immutable', 'forbid_worklog_entry_mutation',
          'forbid_health_score_snapshot_mutation', 'reject_war_room_event_mutation',
          'guard_memory_reconciliation_saga_transition')
      `)).toBe([
        "forbid_health_score_snapshot_mutation|f|search_path=public",
        "forbid_worklog_entry_mutation|f|search_path=public",
        'guard_memory_reconciliation_saga_transition|t|search_path=""',
        "guard_session_binding_immutable|f|search_path=public",
        "reject_war_room_event_mutation|f|search_path=pg_catalog, public"
      ].join(","));
      // No runtime role gained EXECUTE on the two functions that had it revoked.
      for (const fn of ["reject_war_room_event_mutation", "guard_memory_reconciliation_saga_transition"]) {
        for (const role of ["anon", "authenticated", "service_role"]) {
          expect(sql(`select has_function_privilege('${role}', 'public.${fn}()', 'execute')`), `${role} on ${fn}`).toBe("f");
        }
      }
      // The triggers were not re-created: still one UPDATE guard per table, same function.
      expect(sql(`
        select string_agg(format('%s:%s', tg.tgrelid::regclass, p.proname), ','
          order by format('%s:%s', tg.tgrelid::regclass, p.proname))
        from pg_trigger tg join pg_proc p on p.oid = tg.tgfoid
        where not tg.tgisinternal and (tg.tgtype & 16) = 16 and p.proname in (
          'guard_session_binding_immutable', 'forbid_worklog_entry_mutation',
          'forbid_health_score_snapshot_mutation', 'reject_war_room_event_mutation',
          'guard_memory_reconciliation_saga_transition')
      `)).toBe([
        "health_score_snapshots:forbid_health_score_snapshot_mutation",
        "sessions:guard_session_binding_immutable",
        "tool_invocation_sagas:guard_memory_reconciliation_saga_transition",
        "war_room_events:reject_war_room_event_mutation",
        "worklog_entries:forbid_worklog_entry_mutation"
      ].join(","));
    });
  });

  describe("a pen holding one guarded row is claimable on every path", () => {
    const matrix = CLAIM_PATHS.flatMap((path) => KINDS.map((kind) => [path, kind] as const));

    it.each(matrix)("%s re-homes a pen holding one %s row", (path, kind) => {
      const pen = enroll();
      const rowId = seedRow(kind, pen);
      const before = evidence(kind, rowId);

      const { rehomedCounts, ownerId } = claim(path, pen);

      expect(rehomedCounts[kind]).toBe(1);
      expect(tenancy(kind, rowId)).toBe(
        [targetWorkspaceId, targetProjectId, ...(OWNED.has(kind) ? [ownerId] : [])].join(":")
      );
      // Only tenancy moved; the evidence itself is byte-identical.
      expect(evidence(kind, rowId)).toBe(before);
      expectClaimedAndPenRetired(pen);
    }, 60_000);

    it.each(CLAIM_PATHS)("%s re-homes a realistic pen holding every guarded kind at once", (path) => {
      // Session first, then rows that point at it, exactly as a pre-claim hook + governed call emits.
      const pen = enroll();
      const sessionId = seedRow("sessions", pen);
      const rows = KINDS.filter((kind) => kind !== "sessions")
        .map((kind) => [kind, seedRow(kind, pen, sessionId)] as const);

      const { rehomedCounts } = claim(path, pen);

      expect(rehomedCounts).toMatchObject(Object.fromEntries(KINDS.map((kind) => [kind, 1])));
      for (const [kind, id] of rows) {
        expect(sql(`select workspace_id from public.${kind} where id = '${id}'`), kind).toBe(targetWorkspaceId);
        // The session pointer survives the move (health snapshots carry none).
        if (kind !== "health_score_snapshots") {
          expect(sql(`select session_id from public.${kind} where id = '${id}'`), kind).toBe(sessionId);
        }
      }
      expectClaimedAndPenRetired(pen);
    }, 60_000);

    it.each(CLAIM_PATHS)("%s keeps a pen's workspace-global rows global", (path) => {
      // The loop maps a null project to null; the admission must accept that shape too.
      const pen = enroll();
      const worklogId = sql(`set role service_role;
        insert into public.worklog_entries(workspace_id, project_id, owner_id, scope, actor_id, surface, kind, title, summary)
        values ('${pen.workspaceId}', null, '${pen.ownerId}', 'global', '${pen.agentId}', 'codex', 'direction',
          'global direction', 'recorded before the human claimed') returning id`);
      const healthId = sql(`set role service_role;
        insert into public.health_score_snapshots(workspace_id, project_id, owner_id, scope, axes, score_version)
        values ('${pen.workspaceId}', null, '${pen.ownerId}', 'global', '{"receipts": 1}'::jsonb, 'v1') returning id`);

      const { rehomedCounts, ownerId } = claim(path, pen);

      expect(rehomedCounts).toMatchObject({ worklog_entries: 1, health_score_snapshots: 1 });
      expect(tenancy("worklog_entries", worklogId)).toBe(`${targetWorkspaceId}:${ownerId}`);
      expect(tenancy("health_score_snapshots", healthId)).toBe(`${targetWorkspaceId}:${ownerId}`);
      expectClaimedAndPenRetired(pen);
    }, 60_000);

    it("controls: the same hand-run claim shape is admitted, so the refusals below are about the shape", () => {
      const pen = enroll();
      const ids = KINDS.map((kind) => [kind, seedRow(kind, pen)] as const);
      const updates = ids.map(([kind, id]) => `update public.${kind} set workspace_id = '${targetWorkspaceId}',
        project_id = '${targetProjectId}'${OWNED.has(kind) ? `, owner_id = '${targetOwnerId}'` : ""} where id = '${id}'`);
      sql(insideClaimShape(pen, { workspaceId: targetWorkspaceId, ownerId: targetOwnerId }, updates.join(";\n")));
      for (const [kind, id] of ids) {
        expect(sql(`select workspace_id from public.${kind} where id = '${id}'`), kind).toBe(targetWorkspaceId);
      }
    });
  });

  describe("the append-only and binding guarantees still hold outside the claim re-home", () => {
    it.each(KINDS)("refuses an ordinary scope rewrite of %s by service_role", (kind) => {
      const id = seedRow(kind, settled());
      expect(pg.sqlExpectingFailure(`set role service_role; ${moveTo(kind, id, foreignWorkspaceId, foreignProjectId, foreignOwnerId)}`))
        .toMatch(REFUSAL[kind]);
      expect(sql(`select workspace_id from public.${kind} where id = '${id}'`)).toBe(settledWorkspaceId);
    });

    it.each(KINDS)("refuses a scope rewrite of a settled %s row even with the re-home marker set", (kind) => {
      const id = seedRow(kind, settled());
      expect(pg.sqlExpectingFailure(`
        begin;
        select set_config('serai.allow_version_ledger_rehome', 'on', true);
        ${moveTo(kind, id, foreignWorkspaceId, foreignProjectId, foreignOwnerId)};
        commit;`)).toMatch(REFUSAL[kind]);
    });

    it.each(KINDS)("refuses moving a pending pen's %s row anywhere but where the claim moved its agent", (kind) => {
      // Marker on, pen still pending, but the agent was never moved: this is not a claim.
      const pen = enroll();
      const id = seedRow(kind, pen);
      expect(pg.sqlExpectingFailure(`
        begin;
        select set_config('serai.allow_version_ledger_rehome', 'on', true);
        ${moveTo(kind, id, targetWorkspaceId, targetProjectId, targetOwnerId)};
        commit;`)).toMatch(REFUSAL[kind]);
      // …and a claim-shaped transaction that sends the row to a DIFFERENT workspace than the agent's.
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        moveTo(kind, id, foreignWorkspaceId, foreignProjectId, targetOwnerId)
      ))).toMatch(REFUSAL[kind]);
      expect(sql(`select workspace_id from public.${kind} where id = '${id}'`)).toBe(pen.workspaceId);
    });

    it.each(KINDS.filter((kind) => OWNED.has(kind)))("refuses a claim-shaped move of %s to an owner other than the claimant", (kind) => {
      const pen = enroll();
      const id = seedRow(kind, pen);
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        moveTo(kind, id, targetWorkspaceId, targetProjectId, foreignOwnerId)
      ))).toMatch(REFUSAL[kind]);
    });

    it.each(KINDS)("refuses a claim-shaped move of %s into a project of another workspace", (kind) => {
      const pen = enroll();
      const id = seedRow(kind, pen);
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        moveTo(kind, id, targetWorkspaceId, foreignProjectId, targetOwnerId)
      ))).toMatch(REFUSAL[kind]);
    });

    it.each([
      ["sessions", "title = 'rewritten'"],
      ["worklog_entries", "summary = 'rewritten'"],
      ["health_score_snapshots", "score_version = 'v2'"],
      ["war_room_events", "safe_title = 'rewritten'"],
      ["tool_invocation_sagas", "input_hash = '" + "c".repeat(64) + "'"]
    ] as const)("refuses a claim-shaped move of %s that rewrites evidence in the same UPDATE", (kind, rewrite) => {
      const pen = enroll();
      const id = seedRow(kind, pen);
      const before = evidence(kind, id);
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        `${moveTo(kind, id, targetWorkspaceId, targetProjectId, targetOwnerId).replace(" where id", `, ${rewrite} where id`)}`
      ))).toMatch(REFUSAL[kind]);
      // The whole transaction rolled back: nothing moved, nothing was rewritten.
      expect(sql(`select workspace_id from public.${kind} where id = '${id}'`)).toBe(pen.workspaceId);
      expect(evidence(kind, id)).toBe(before);
    });

    it.each(KINDS.flatMap((kind) => (["revoked", "expired", "claimed"] as const).map((status) => [kind, status] as const)))(
      "refuses the re-home of %s once the enrollment is %s",
      (kind, status) => {
        const pen = enroll();
        const id = seedRow(kind, pen);
        // As the table owner: after this migration no API role can write agent_enrollments.
        sql(`update public.agent_enrollments set status = '${status}'${
          status === "revoked" ? ", revoked_at = now()" : ""} where agent_id = '${pen.agentId}'`);
        expect(pg.sqlExpectingFailure(insideClaimShape(
          pen,
          { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
          moveTo(kind, id, targetWorkspaceId, targetProjectId, targetOwnerId)
        ))).toMatch(REFUSAL[kind]);
        expect(sql(`select workspace_id from public.${kind} where id = '${id}'`)).toBe(pen.workspaceId);
      }
    );

    it.each(["worklog_entries", "health_score_snapshots", "war_room_events"] as const)(
      "still refuses a no-op UPDATE of %s (append-only means no UPDATE at all)",
      (kind) => {
        const id = seedRow(kind, settled());
        expect(pg.sqlExpectingFailure(`set role service_role; update public.${kind} set id = id where id = '${id}'`))
          .toMatch(REFUSAL[kind]);
      }
    );

    it.each([
      ["worklog_entries", /worklog_entries are append-only and cannot be deleted/],
      ["health_score_snapshots", /health_score_snapshots are append-only and cannot be deleted/],
      ["war_room_events", /war_room_events is append-only; DELETE is forbidden/]
    ] as const)("still refuses DELETE and TRUNCATE of %s, marker or not", (kind, deleteRefusal) => {
      const id = seedRow(kind, settled());
      expect(pg.sqlExpectingFailure(`
        begin;
        select set_config('serai.allow_version_ledger_rehome', 'on', true);
        delete from public.${kind} where id = '${id}';
        commit;`)).toMatch(deleteRefusal);
      expect(pg.sqlExpectingFailure(`set role service_role; truncate public.${kind} cascade`))
        .toMatch(kind === "war_room_events" ? /war_room_events is append-only; TRUNCATE is forbidden/ : deleteRefusal);
      expect(sql(`select count(*) from public.${kind} where id = '${id}'`)).toBe("1");
    });

    it("still lets a session change its own state without touching its binding", () => {
      const id = seedRow("sessions", settled());
      sql(`set role service_role; update public.sessions set title = 'renamed in place' where id = '${id}'`);
      expect(sql(`select title from public.sessions where id = '${id}'`)).toBe("renamed in place");
    });

    it("still enforces the sticky saga state on an admitted re-home", () => {
      // The admission relaxes tenancy only; an observed effect still cannot revert to pending.
      const pen = enroll();
      const id = seedRow("tool_invocation_sagas", pen);
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        `${moveTo("tool_invocation_sagas", id, targetWorkspaceId, targetProjectId, targetOwnerId)};
         update public.tool_invocation_sagas set state = 'pending_effect' where id = '${id}'`
      ))).toMatch(/observed saga state is sticky/);
    });
  });

  // Round 2 (independent review M1, L1, L2). Every assertion below fails against the round-1 body of
  // 20260923051500: the service key could forge the pen fact the admission trusts, an exact-type
  // public.to_jsonb shadow voided the evidence comparison, and jsonb equality ignored numeric scale.
  describe("the trust root: only SECURITY DEFINER functions write agent_enrollments", () => {
    const API_ROLES = ["anon", "authenticated", "service_role"] as const;

    const forgedInsert = (workspaceId: string, agentId: string = settledActorId): string => `
      insert into public.agent_enrollments(agent_id, provisional_workspace_id, token_hash, token_preview,
        claim_code_hash, claim_code_preview, status, claim_expires_at)
      values ('${agentId}', '${workspaceId}', '${digest()}', 'sat_forged', '${digest()}', 'SERAI-FORGED',
        'pending', now() + interval '1 hour')`;

    it.each(API_ROLES.flatMap((role) => (["INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const).map((op) => [role, op] as const)))(
      "refuses %s a direct %s on agent_enrollments",
      (role, op) => {
        const pen = enroll();
        const statements = {
          INSERT: forgedInsert(settledWorkspaceId),
          UPDATE: `update public.agent_enrollments set provisional_workspace_id = '${settledWorkspaceId}'
            where agent_id = '${pen.agentId}'`,
          DELETE: `delete from public.agent_enrollments where agent_id = '${pen.agentId}'`,
          TRUNCATE: "truncate public.agent_enrollments"
        };
        // Rolled back either way, so a regression cannot leak a forged row into later cases.
        expect(pg.sqlExpectingFailure(`begin; set local role ${role}; ${statements[op]}; rollback;`))
          .toMatch(/permission denied for table agent_enrollments/);
        expect(sql(`select concat_ws(':', status, provisional_workspace_id) from public.agent_enrollments
          where agent_id = '${pen.agentId}'`)).toBe(`pending:${pen.workspaceId}`);
      }
    );

    it("keeps SELECT for the API roles and no write privilege at table or column level", () => {
      for (const role of API_ROLES) {
        expect(sql(`select has_table_privilege('${role}', 'public.agent_enrollments', 'SELECT')`), role).toBe("t");
        for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          expect(sql(`select has_table_privilege('${role}', 'public.agent_enrollments', '${privilege}')`), `${role} ${privilege}`)
            .toBe("f");
        }
        for (const privilege of ["INSERT", "UPDATE", "REFERENCES"]) {
          expect(sql(`select has_any_column_privilege('${role}', 'public.agent_enrollments', '${privilege}')`), `${role} column ${privilege}`)
            .toBe("f");
        }
      }
      // The web reads enrollments with the service key; that keeps working.
      const pen = enroll();
      expect(sql(`set role service_role; select status from public.agent_enrollments where agent_id = '${pen.agentId}'`))
        .toBe("pending");
    });

    it("still runs the FK actions on agent_enrollments when service_role deletes an identity or a workspace", () => {
      // Referential actions execute as the table owner, so the revoke must not break them.
      const workspaceId = randomUUID();
      const agentId = randomUUID();
      const claimedWorkspaceId = randomUUID();
      sql(`
        insert into public.workspaces(id, owner_id, slug, name) values
          ('${workspaceId}', '${settledOwnerId}', 'fk-${workspaceId}', 'fk cascade'),
          ('${claimedWorkspaceId}', '${settledOwnerId}', 'fk-${claimedWorkspaceId}', 'fk set null');
        insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name)
          values ('${agentId}', '${workspaceId}', null, '${settledOwnerId}', 'global', 'codex', 'fk', 'fk');
        insert into public.agent_enrollments(agent_id, token_hash, token_preview, status, claim_expires_at, claimed_workspace_id)
          values ('${agentId}', '${digest()}', 'sat_fk_cascade', 'claimed', now(), null),
                 ('${settledActorId}', '${digest()}', 'sat_fk_setnull', 'claimed', now(), '${claimedWorkspaceId}');
      `);
      sql(`set role service_role; delete from public.workspaces where id = '${claimedWorkspaceId}'`);
      expect(sql(`select count(*) from public.agent_enrollments where token_preview = 'sat_fk_setnull' and claimed_workspace_id is null`))
        .toBe("1");
      sql(`set role service_role; delete from public.agent_identities where id = '${agentId}'`);
      expect(sql(`select count(*) from public.agent_enrollments where agent_id = '${agentId}'`)).toBe("0");
    });

    it("stops the reviewer's three-request service-key attack at the forged enrollment", () => {
      // M1/C3: move the victim's agents out, forge a pending enrollment naming the victim
      // workspace, then claim it into another tenant. Step 2 is now refused, so step 3 has nothing
      // to claim and the victim's WORM rows never move.
      const victimOwnerId = randomUUID();
      const victimWorkspaceId = randomUUID();
      const victimProjectId = randomUUID();
      const victimAgentId = randomUUID();
      const parkingWorkspaceId = randomUUID();
      const claimHash = digest();
      sql(`
        ${authUser(victimOwnerId, `victim-${victimOwnerId}@example.invalid`)}
        insert into public.workspaces(id, owner_id, slug, name) values
          ('${victimWorkspaceId}', '${victimOwnerId}', 'victim-${victimWorkspaceId}', 'victim tenant'),
          ('${parkingWorkspaceId}', '${victimOwnerId}', 'parking-${parkingWorkspaceId}', 'attacker parking');
        insert into public.projects(id, workspace_id, owner_id, slug, name)
          values ('${victimProjectId}', '${victimWorkspaceId}', '${victimOwnerId}', 'default', 'victim');
        insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name)
          values ('${victimAgentId}', '${victimWorkspaceId}', null, '${victimOwnerId}', 'global', 'codex', 'victim', 'victim');
      `);
      const victim = { workspaceId: victimWorkspaceId, projectId: victimProjectId, ownerId: victimOwnerId, agentId: victimAgentId };
      const rows = (["sessions", "worklog_entries", "war_room_events"] as const).map((kind) => [kind, seedRow(kind, victim)] as const);

      sql(`set role service_role; update public.agent_identities set workspace_id = '${parkingWorkspaceId}' where id = '${victimAgentId}'`);
      expect(pg.sqlExpectingFailure(`begin; set local role service_role; ${forgedInsert(victimWorkspaceId, victimAgentId)}; rollback;`))
        .toMatch(/permission denied for table agent_enrollments/);
      expect(pg.sqlExpectingFailure(`set role service_role; select * from public.claim_agent(
        '${claimHash}', '${targetWorkspaceId}', '${targetOwnerId}', '${targetProjectId}')`))
        .toMatch(/invalid or already-used claim code/);

      for (const [kind, id] of rows) {
        expect(sql(`select workspace_id from public.${kind} where id = '${id}'`), kind).toBe(victimWorkspaceId);
      }
      expect(sql(`select count(*) from public.workspaces where id = '${victimWorkspaceId}'`)).toBe("1");
    });
  });

  describe("a forged pending enrollment naming a real workspace still cannot re-home its rows", () => {
    // Defence in depth for the day the root above regresses (a restored grant, a raw-SQL session):
    // the row is planted as the table owner, and each guard must still refuse because the named
    // workspace is not owned by enroll_agent's system owner.
    const matrix = CLAIM_PATHS.flatMap((path) => KINDS.map((kind) => [path, kind] as const));

    it.each(matrix)("%s refuses to move a real tenant's %s row", (path, kind) => {
      const victimWorkspaceId = randomUUID();
      const victimProjectId = randomUUID();
      const victimAgentId = randomUUID();
      const claimHash = digest();
      sql(`
        insert into public.workspaces(id, owner_id, slug, name)
          values ('${victimWorkspaceId}', '${settledOwnerId}', 'victim-${victimWorkspaceId}', 'victim tenant');
        insert into public.projects(id, workspace_id, owner_id, slug, name)
          values ('${victimProjectId}', '${victimWorkspaceId}', '${settledOwnerId}', 'default', 'victim');
        insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name)
          values ('${victimAgentId}', '${victimWorkspaceId}', '${victimProjectId}', '${settledOwnerId}', 'project',
            'codex', 'victim', 'victim');
      `);
      const id = seedRow(kind, {
        workspaceId: victimWorkspaceId, projectId: victimProjectId, ownerId: settledOwnerId, agentId: victimAgentId
      });
      const before = evidence(kind, id);
      sql(`
        insert into public.agent_enrollments(agent_id, provisional_workspace_id, token_hash, token_preview,
          claim_code_hash, claim_code_preview, status, claim_expires_at)
        values ('${victimAgentId}', '${victimWorkspaceId}', '${digest()}', 'sat_forged', '${claimHash}',
          'SERAI-FORGED', 'pending', now() + interval '1 hour');
      `);

      expect(pg.sqlExpectingFailure(claimCall(path, claimHash).statement)).toMatch(REFUSAL[kind]);

      expect(tenancy(kind, id)).toBe(
        [victimWorkspaceId, victimProjectId, ...(OWNED.has(kind) ? [settledOwnerId] : [])].join(":")
      );
      expect(evidence(kind, id)).toBe(before);
      expect(sql(`select count(*) from public.workspaces where id = '${victimWorkspaceId}'`)).toBe("1");
      expect(sql(`select workspace_id from public.agent_identities where id = '${victimAgentId}'`)).toBe(victimWorkspaceId);
      expect(sql(`select status from public.agent_enrollments where claim_code_hash = '${claimHash}'`)).toBe("pending");
    }, 60_000);

    it("pins the system owner the guards require to the one enroll_agent mints pens under", () => {
      const pen = enroll();
      expect(pen.ownerId).toBe(SYSTEM_OWNER);
      expect(sql(`select prosrc from pg_proc where oid = 'public.enroll_agent'::regproc`))
        .toContain(`v_system_owner constant uuid := '${SYSTEM_OWNER}'`);
      for (const fn of GUARD_FUNCTIONS) {
        expect(sql(`select prosrc from pg_proc where proname = '${fn}' and pronamespace = 'public'::regnamespace`), fn)
          .toContain(`pen.owner_id = '${SYSTEM_OWNER}'::uuid`);
      }
    });
  });

  describe("the evidence comparison is exact and cannot be shadowed", () => {
    it("uses a rescale that jsonb equality cannot see but its text can", () => {
      expect(sql(`select '{"weight": 0.50000}'::jsonb = '{"weight": 0.5}'::jsonb`)).toBe("t");
      expect(sql(`select '{"weight": 0.50000}'::jsonb::text = '{"weight": 0.5}'::jsonb::text`)).toBe("f");
    });

    it.each([
      ["worklog_entries", `refs = '{"weight": 0.50000}'::jsonb`],
      ["health_score_snapshots", `axes = '{"receipts": 0.50000}'::jsonb`],
      ["war_room_events", `safe_payload = '{"tool": "hub.search", "weight": 0.50000}'::jsonb`],
      ["tool_invocation_sagas", `input_payload = '{"weight": 0.50000}'::jsonb`]
    ] as const)("refuses a claim-shaped move of %s that rescales a jsonb number", (kind, rescale) => {
      // jsonb = compares numbers by value, so 0.5 and 0.50000 are "equal"; their text is not.
      const pen = enroll();
      const id = seedRow(kind, pen);
      const before = evidence(kind, id);
      expect(pg.sqlExpectingFailure(insideClaimShape(
        pen,
        { workspaceId: targetWorkspaceId, ownerId: targetOwnerId },
        moveTo(kind, id, targetWorkspaceId, targetProjectId, targetOwnerId).replace(" where id", `, ${rescale} where id`)
      ))).toMatch(REFUSAL[kind]);
      expect(evidence(kind, id)).toBe(before);
    });

    it.each([
      ["sessions", "title = 'REWRITTEN'"],
      ["worklog_entries", "summary = 'REWRITTEN'"],
      ["health_score_snapshots", "score_version = 'REWRITTEN'"],
      ["war_room_events", "safe_title = 'REWRITTEN'"]
    ] as const)("ignores an exact-type public.to_jsonb shadow on %s", (kind, rewrite) => {
      // L1: public.to_jsonb(<row type>) outranks pg_catalog.to_jsonb(anyelement) whatever the
      // search_path order; a guard calling it unqualified would compare '{}' with '{}'. Rolled back
      // either way, so the shadow never outlives the case.
      const pen = enroll();
      const id = seedRow(kind, pen);
      // The shadow is created after the claim moves its agent: the hub sync bus's statement
      // triggers call to_jsonb(record), which the shadow makes ambiguous. The guarded row UPDATE
      // then reaches the BEFORE row guard first, so a refusal here is the guard's own.
      expect(pg.sqlExpectingFailure(`
        begin;
        select set_config('serai.allow_version_ledger_rehome', 'on', true);
        update public.agent_identities set workspace_id = '${targetWorkspaceId}', owner_id = '${targetOwnerId}',
          project_id = null, scope = 'global'
        where id = '${pen.agentId}';
        create function public.to_jsonb(public.${kind}) returns jsonb
          language sql immutable as $shadow$ select '{}'::jsonb $shadow$;
        ${moveTo(kind, id, targetWorkspaceId, targetProjectId, targetOwnerId).replace(" where id", `, ${rewrite} where id`)};
        rollback;`)).toMatch(REFUSAL[kind]);
      expect(sql(`select count(*) from pg_proc where proname = 'to_jsonb' and pronamespace = 'public'::regnamespace`)).toBe("0");
    });

    it("schema-qualifies every catalog call in the five guard bodies", () => {
      for (const fn of GUARD_FUNCTIONS) {
        const body = sql(`select prosrc from pg_proc where proname = '${fn}' and pronamespace = 'public'::regnamespace`);
        expect(body, fn).not.toMatch(/(?<!pg_catalog\.)\b(?:to_jsonb|current_setting|format)\s*\(/);
        expect(body, fn).toMatch(/\)::text\s*=\s*\(pg_catalog\.to_jsonb\(old\)/);
      }
    });
  });

  // wave2-0924 W2-DB (backlog PRLAND-0923-F13). Thirteen older claim re-home admissions trusted "a
  // pending agent_enrollments row names OLD.workspace_id" without the system-owner check the five
  // guards above gained. 20260924010000 re-creates each with exactly one change: the join to the pen
  // workspace owned by enroll_agent's system owner. Every case below fails without that file — the
  // forged-enrollment moves are admitted, a forged claim moves a real tenant's WORM rows and deletes
  // its workspace — and passes with it.
  describe("the thirteen older claim re-home admissions also require an enroll_agent pen", () => {
    const OWNER_CHECK_MIGRATION = "20260924010000_marking_write_authority_and_rehome_owner_checks.sql";
    type OlderKind =
      | "tool_call_receipts" | "resource_versions" | "checkpoints" | "checkpoint_items" | "skill_tombstones"
      | "metric_snapshots" | "skill_attribution_events" | "skill_outcome_events" | "scratchpad_note_occurrences"
      | "context_exposures" | "forge_action_events" | "skill_forge_observation_deliveries" | "skill_forge_observations";
    const OLDER: readonly { kind: OlderKind; fn: string; definer: boolean; searchPath: string; owned: boolean; refusal: RegExp }[] = [
      { kind: "tool_call_receipts", fn: "assert_tool_call_receipt_chain", definer: true, searchPath: "search_path=public", owned: true,
        refusal: /tool_call_receipts rows are append-only \(only claim_agent re-home may update\)/ },
      { kind: "resource_versions", fn: "assert_resource_version_chain", definer: true, searchPath: "search_path=public", owned: true,
        refusal: /resource_versions rows are append-only \(only claim_agent re-home may update\)/ },
      { kind: "checkpoints", fn: "assert_checkpoint_chain", definer: true, searchPath: "search_path=public", owned: true,
        refusal: /checkpoints rows are append-only \(only claim_agent re-home may update\)/ },
      { kind: "checkpoint_items", fn: "assert_checkpoint_item_worm", definer: true, searchPath: "search_path=public", owned: false,
        refusal: /checkpoint_items rows are append-only \(only claim_agent re-home may update\)/ },
      { kind: "skill_tombstones", fn: "assert_skill_tombstone_worm", definer: true, searchPath: "search_path=public", owned: true,
        refusal: /skill_tombstones rows are append-only \(only claim_agent re-home may update\)/ },
      { kind: "metric_snapshots", fn: "forbid_metric_snapshot_mutation", definer: false, searchPath: "search_path=public", owned: false,
        refusal: /metric_snapshots are append-only \(only claim_agent re-home may update\)/ },
      { kind: "skill_attribution_events", fn: "forbid_skill_attribution_event_mutation", definer: false, searchPath: "search_path=public", owned: true,
        refusal: /skill_attribution_events are append-only \(only claim_agent re-home may update\)/ },
      { kind: "skill_outcome_events", fn: "forbid_skill_outcome_event_mutation", definer: false, searchPath: "search_path=public", owned: true,
        refusal: /skill_outcome_events are append-only \(only claim_agent re-home may update\)/ },
      { kind: "scratchpad_note_occurrences", fn: "forbid_scratchpad_note_occurrence_mutation", definer: false, searchPath: "search_path=public", owned: false,
        refusal: /scratchpad_note_occurrences are append-only \(only deterministic claim re-home may update\)/ },
      { kind: "context_exposures", fn: "guard_context_exposure_mutation", definer: false, searchPath: "search_path=public", owned: false,
        refusal: /context exposure decision evidence is immutable/ },
      { kind: "forge_action_events", fn: "forbid_forge_action_event_mutation", definer: false, searchPath: "search_path=public", owned: true,
        refusal: /forge_action_events are append-only \(only claim_agent re-home may update\)/ },
      { kind: "skill_forge_observation_deliveries", fn: "guard_skill_forge_observation_delivery_immutable", definer: false, searchPath: 'search_path=""', owned: true,
        refusal: /skill_forge_observation_deliveries rows are immutable/ },
      { kind: "skill_forge_observations", fn: "guard_skill_forge_observation_atomic_write", definer: false, searchPath: 'search_path=""', owned: true,
        refusal: /atomic_merge_required: direct skill observation mutation is disabled/ }
    ];
    const ANY_OLDER_REFUSAL = new RegExp(OLDER.map(({ refusal }) => refusal.source).join("|"));
    const OWNER_JOIN =
      /\n *join public\.workspaces pen\n *  on pen\.id = enrollment\.provisional_workspace_id\n * and pen\.owner_id = '00000000-0000-4000-8000-000000000001'::uuid/g;

    /** One row of every older kind (plus the unguarded parents they need), as the runtime writes them. */
    function seedOlderKinds(scope: { workspaceId: string; projectId: string; ownerId: string; agentId: string }): Record<OlderKind, string> {
      const { workspaceId: w, projectId: p, ownerId: o, agentId: a } = scope;
      const ids = Object.fromEntries(OLDER.map(({ kind }) => [kind, randomUUID()])) as Record<OlderKind, string>;
      const skillId = randomUUID();
      const noteId = randomUUID();
      const tag = randomUUID();
      sql(`
        begin;
        select set_config('serai.skill_observation_atomic', 'on', true);
        insert into public.skill_candidates(id, workspace_id, project_id, owner_id, scope, name, trigger_reason, canonical_key)
          values ('${skillId}', '${w}', '${p}', '${o}', 'project', 'skill ${tag}', 'seed', 'skill-${tag}');
        insert into public.scratchpad_notes(id, workspace_id, project_id, owner_id, scope, created_by, surface, runtime_family, title, body)
          values ('${noteId}', '${w}', '${p}', '${o}', 'project', '${a}', 'codex', 'codex', 'note ${tag}', 'body ${tag}');
        insert into public.tool_call_receipts(id, workspace_id, project_id, owner_id, scope, actor_id, tool_name, risk, input_hash,
            status, receipt_hash, sequence)
          values ('${ids.tool_call_receipts}', '${w}', '${p}', '${o}', 'project', '${a}', 'hub.search', 'read', '${digest()}',
            'executed', '${digest()}', 1);
        insert into public.resource_versions(id, workspace_id, project_id, owner_id, scope, resource_kind, resource_id,
            resource_name, version, content_hash, snapshot)
          values ('${ids.resource_versions}', '${w}', '${p}', '${o}', 'project', 'memory', '${randomUUID()}', 'memory ${tag}', 1,
            '${digest()}', '{"weight": 0.5}'::jsonb);
        insert into public.checkpoints(id, workspace_id, project_id, owner_id, scope, name, checkpoint_hash)
          values ('${ids.checkpoints}', '${w}', '${p}', '${o}', 'project', 'checkpoint ${tag}', '${digest()}');
        insert into public.checkpoint_items(id, workspace_id, project_id, scope, checkpoint_id, version_id)
          values ('${ids.checkpoint_items}', '${w}', '${p}', 'project', '${ids.checkpoints}', '${ids.resource_versions}');
        insert into public.skill_tombstones(id, workspace_id, project_id, owner_id, scope, slug, canonical_key, archived_skill_id, cause)
          values ('${ids.skill_tombstones}', '${w}', '${p}', '${o}', 'project', 'skill-${tag}', 'skill-${tag}', '${skillId}', 'manual');
        insert into public.metric_snapshots(id, workspace_id, project_id, metric_key, value, "window", source)
          values ('${ids.metric_snapshots}', '${w}', '${p}', 'hub.receipts', 0.5, '7d', 'manual');
        insert into public.skill_attribution_events(id, workspace_id, project_id, owner_id, scope, skill_id, event_kind,
            evidence_class, source_kind, polarity, source_hash)
          values ('${ids.skill_attribution_events}', '${w}', '${p}', '${o}', 'project', '${skillId}', 'offer', 'hint_offer',
            'context_frame', 'neutral', '${digest()}');
        insert into public.skill_outcome_events(id, workspace_id, project_id, owner_id, scope, skill_id, outcome)
          values ('${ids.skill_outcome_events}', '${w}', '${p}', '${o}', 'project', '${skillId}', 'helped');
        insert into public.scratchpad_note_occurrences(id, workspace_id, project_id, note_id, occurrence_key, actor_id, surface)
          values ('${ids.scratchpad_note_occurrences}', '${w}', '${p}', '${noteId}', 'occurrence-${tag}', '${a}', 'codex');
        insert into public.context_exposures(id, workspace_id, project_id, scope, source_kind, source_id, rank, score, selected)
          values ('${ids.context_exposures}', '${w}', '${p}', 'project', 'memory', 'memory-${tag}', 1, 0.5, true);
        insert into public.forge_action_events(id, workspace_id, project_id, owner_id, scope, decision_key, action_kind, reason)
          values ('${ids.forge_action_events}', '${w}', '${p}', '${o}', 'project', 'decision-${tag}', 'no-skill', 'nothing durable');
        insert into public.skill_forge_observations(id, workspace_id, project_id, owner_id, scope, actor_id, surface, event_name,
            workflow_fingerprint, summary)
          values ('${ids.skill_forge_observations}', '${w}', '${p}', '${o}', 'project', '${a}', 'codex', 'Stop', 'fp-${tag}', 'observed');
        insert into public.skill_forge_observation_deliveries(id, workspace_id, project_id, owner_id, scope, actor_id,
            session_ref_kind, surface, observation_id, source_observation_id, identity_hash, contribution_count,
            source_receipt_ids, signal_kinds, observed_at, delivery_payload)
          values ('${ids.skill_forge_observation_deliveries}', '${w}', '${p}', '${o}', 'project', '${a}', 'unknown', 'codex',
            '${ids.skill_forge_observations}', 'source-${tag}', '${digest()}', 1, '{}', '{}', now(), '{}'::jsonb);
        commit;
      `);
      return ids;
    }

    /** A real, already-claimed tenant holding one row of every older kind. */
    function realTenant(): { workspaceId: string; projectId: string; ownerId: string; agentId: string; ids: Record<OlderKind, string> } {
      const tenant = { workspaceId: randomUUID(), projectId: randomUUID(), ownerId: randomUUID(), agentId: randomUUID() };
      sql(`
        ${authUser(tenant.ownerId, `older-victim-${tenant.ownerId}@example.invalid`)}
        insert into public.workspaces(id, owner_id, slug, name)
          values ('${tenant.workspaceId}', '${tenant.ownerId}', 'older-victim-${tenant.workspaceId}', 'real tenant');
        insert into public.projects(id, workspace_id, owner_id, slug, name)
          values ('${tenant.projectId}', '${tenant.workspaceId}', '${tenant.ownerId}', 'default', 'real tenant');
        insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label, display_name)
          values ('${tenant.agentId}', '${tenant.workspaceId}', null, '${tenant.ownerId}', 'global', 'codex', 'victim', 'victim');
      `);
      return { ...tenant, ids: seedOlderKinds(tenant) };
    }

    /** Plants a pending enrollment naming a real workspace, as only a table-owner session still can. */
    function forgeEnrollment(tenant: { workspaceId: string; agentId: string }): string {
      const claimHash = digest();
      sql(`
        insert into public.agent_enrollments(agent_id, provisional_workspace_id, token_hash, token_preview,
          claim_code_hash, claim_code_preview, status, claim_expires_at)
        values ('${tenant.agentId}', '${tenant.workspaceId}', '${digest()}', 'sat_forged', '${claimHash}', 'SERAI-FORGED',
          'pending', now() + interval '1 hour');
      `);
      return claimHash;
    }

    const rowsStillIn = (workspaceId: string, ids: Record<OlderKind, string>): string[] =>
      OLDER.filter(({ kind }) => sql(`select workspace_id from public.${kind} where id = '${ids[kind]}'`) !== workspaceId)
        .map(({ kind }) => kind);

    /** The newest definition of `fn` in a migration BEFORE the owner-check file, byte for byte as prosrc. */
    function previousBody(fn: string): { migration: string; body: string } {
      const header = new RegExp(`create or replace function public\\.${fn}\\(\\)`, "i");
      const migration = readdirSync(migrationsDir)
        .filter((name) => /^\d{14}_.*\.sql$/.test(name) && name < OWNER_CHECK_MIGRATION)
        .sort()
        .filter((name) => header.test(readFileSync(join(migrationsDir, name), "utf8")))
        .at(-1);
      if (!migration) throw new Error(`no earlier definition of ${fn}`);
      const text = readFileSync(join(migrationsDir, migration), "utf8");
      const from = text.search(header);
      const tag = /\bas\s+(\$[A-Za-z_]*\$)/.exec(text.slice(from));
      if (!tag) throw new Error(`${migration}: no dollar-quoted body for ${fn}`);
      const start = from + tag.index + tag[0].length;
      return { migration, body: text.slice(start, text.indexOf(tag[1]!, start)) };
    }

    let tenant: ReturnType<typeof realTenant>;

    beforeAll(() => {
      tenant = realTenant();
      forgeEnrollment(tenant);
    }, 60_000);

    it.each(OLDER)("$fn: the previous body plus exactly the system-owner join, same security and search_path", ({ fn, definer, searchPath }) => {
      const now = sql(`select prosrc from pg_proc where oid = 'public.${fn}()'::regprocedure`);
      expect(now.match(OWNER_JOIN), `${fn} owner join`).toHaveLength(1);
      const { migration, body } = previousBody(fn);
      // sql() trims, and the join sits mid-body, so trimming both sides compares every other byte.
      expect(now.replace(OWNER_JOIN, ""), `${fn} vs ${migration}`).toBe(body.trim());
      expect(sql(`select format('%s|%s|%s', prosecdef, array_to_string(proconfig, ';'), pg_get_userbyid(proowner))
        from pg_proc where oid = 'public.${fn}()'::regprocedure`)).toBe(`${definer ? "t" : "f"}|${searchPath}|postgres`);
      if (definer) {
        for (const role of ["anon", "authenticated"]) {
          expect(sql(`select has_function_privilege('${role}', 'public.${fn}()', 'execute')`), `${role} on ${fn}`).toBe("f");
        }
      }
    });

    it.each(OLDER)("refuses a claim-shaped move of a real tenant's $kind row named by a forged pending enrollment", ({ kind, owned, refusal }) => {
      // Marker on, a pending enrollment names the tenant: exactly what the old admission trusted.
      const parent = kind === "scratchpad_note_occurrences"
        ? `update public.scratchpad_notes set workspace_id = '${targetWorkspaceId}', project_id = '${targetProjectId}',
             owner_id = '${targetOwnerId}' where workspace_id = '${tenant.workspaceId}';`
        : "";
      expect(pg.sqlExpectingFailure(`
        begin;
        select set_config('serai.allow_version_ledger_rehome', 'on', true);
        ${parent}
        update public.${kind} set workspace_id = '${targetWorkspaceId}', project_id = '${targetProjectId}'${
          owned ? `, owner_id = '${targetOwnerId}'` : ""} where id = '${tenant.ids[kind]}';
        rollback;`)).toMatch(refusal);
      expect(rowsStillIn(tenant.workspaceId, tenant.ids)).toEqual([]);
    });

    it.each(CLAIM_PATHS)(
      "%s: a forged enrollment moves nothing out of a real tenant holding all thirteen kinds; an enroll_agent pen holding them still claims",
      (path) => {
        const victim = realTenant();
        const claimHash = forgeEnrollment(victim);
        expect(pg.sqlExpectingFailure(claimCall(path, claimHash).statement)).toMatch(ANY_OLDER_REFUSAL);
        expect(rowsStillIn(victim.workspaceId, victim.ids)).toEqual([]);
        expect(sql(`select count(*) from public.workspaces where id = '${victim.workspaceId}'`)).toBe("1");
        expect(sql(`select status from public.agent_enrollments where claim_code_hash = '${claimHash}'`)).toBe("pending");

        const pen = enroll();
        const ids = seedOlderKinds(pen);
        const { rehomedCounts } = claim(path, pen);
        expect(rehomedCounts).toMatchObject(Object.fromEntries(OLDER.map(({ kind }) => [kind, 1])));
        expect(rowsStillIn(targetWorkspaceId, ids)).toEqual([]);
        expectClaimedAndPenRetired(pen);
      },
      60_000
    );
  });
});
