import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// honest-0921 L3, round 2. `skill-forge-observation-atomic-postgres.test.ts` proves this predicate
// far more thoroughly, but it is `describe.skip` unless SERAI_DB02_DATABASE_URL is exported, so it
// ran ZERO times between 2026-09-12 and 2026-09-21 — which is why nothing caught the live defect:
// production refused every Skill Forge observation with `observation_actor_authority_mismatch` for
// eight days because agent-first enrollment makes the observing identity `scope='global'` /
// `project_id is null` while the observation carries the bound repository's project.
//
// This file provisions its OWN cluster and applies the real migration chain, so it runs on an
// ordinary gate wherever `initdb` exists, and it skips cleanly where it does not. It covers the
// cells that actually moved plus the neighbours that must NOT move. The offline pin in
// schema-contract.test.ts checks the SQL text; this checks the behaviour.
const PORT = "55463";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");

const describePostgres = postgresAvailable() ? describe : describe.skip;

describePostgres("skill observation actor authority on disposable PostgreSQL", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  const ownerId = randomUUID();
  const foreignOwnerId = randomUUID();
  const workspaceId = randomUUID();
  const foreignWorkspaceId = randomUUID();
  const projectAId = randomUUID();
  const projectBId = randomUUID();
  const globalActorId = randomUUID();
  const projectActorId = randomUUID();
  const foreignOwnerActorId = randomUUID();
  const foreignWorkspaceActorId = randomUUID();
  const projectASessionId = randomUUID();
  const projectBSessionId = randomUUID();

  /**
   * Only the identity columns the predicate reads. `session_replication_role = replica` skips the
   * FK to `auth.users` and the sync-bus triggers, exactly as the DB02 suite's fixtures do.
   */
  const seed = `
    set session_replication_role = replica;
    insert into public.workspaces(id, owner_id, slug, name) values
      ('${workspaceId}', '${ownerId}', 'ga-${workspaceId}', 'actor authority fixture'),
      ('${foreignWorkspaceId}', '${foreignOwnerId}', 'ga-${foreignWorkspaceId}', 'foreign workspace');
    insert into public.projects(id, workspace_id, owner_id, slug, name) values
      ('${projectAId}', '${workspaceId}', '${ownerId}', 'ga-a-${projectAId}', 'project A'),
      ('${projectBId}', '${workspaceId}', '${ownerId}', 'ga-b-${projectBId}', 'project B');
    insert into public.agent_identities(
      id, workspace_id, project_id, owner_id, scope, surface, label, display_name
    ) values
      ('${globalActorId}', '${workspaceId}', null, '${ownerId}', 'global', 'codex', 'ga', 'global actor'),
      ('${projectActorId}', '${workspaceId}', '${projectAId}', '${ownerId}', 'project', 'codex', 'pa', 'project actor'),
      ('${foreignOwnerActorId}', '${workspaceId}', null, '${foreignOwnerId}', 'global', 'codex', 'fo', 'foreign-owner actor'),
      ('${foreignWorkspaceActorId}', '${foreignWorkspaceId}', null, '${ownerId}', 'global', 'codex', 'fw', 'foreign-workspace actor');
    insert into public.sessions(id, workspace_id, project_id, owner_id, scope, agent_id, title) values
      ('${projectASessionId}', '${workspaceId}', '${projectAId}', '${ownerId}', 'project', '${globalActorId}', 'global actor in project A'),
      ('${projectBSessionId}', '${workspaceId}', '${projectBId}', '${ownerId}', 'project', '${globalActorId}', 'global actor in project B');
    set session_replication_role = origin;
  `;

  const observation = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    version: "skill-forge-observation-delivery.v1",
    id: randomUUID(),
    source_observation_id: `ga:${randomUUID()}`,
    workspace_id: workspaceId,
    project_id: projectAId,
    owner_id: ownerId,
    scope: "project",
    actor_id: globalActorId,
    // `unknown` skips the session authority check entirely, so a refusal can only come from the
    // actor predicate. Cases that mean to exercise the session check override all three fields.
    session_id: null,
    session_ref: null,
    session_ref_kind: "unknown",
    surface: "codex",
    event_name: "Stop",
    workflow_fingerprint: "a".repeat(64),
    correction_hash: null,
    summary: "workspace-global observing authority",
    signal_kinds: [],
    source_receipt_ids: [],
    embedding: null,
    embedding_provenance: null,
    mint_input_hash: null,
    metadata: {},
    observed_at: "2026-09-21T12:00:00.000Z",
    ...overrides
  });

  const rpc = (payload: Record<string, unknown>): string =>
    `set role service_role; select public.merge_skill_forge_observation_atomic('${
      JSON.stringify(payload).replaceAll("'", "''")
    }'::jsonb)::text;`;

  const merge = (payload: Record<string, unknown>): Record<string, string> =>
    JSON.parse(sql(rpc(payload))) as Record<string, string>;
  const mergeRefused = (payload: Record<string, unknown>): string => pg.sqlExpectingFailure(rpc(payload));

  beforeAll(() => {
    pg = startDisposablePostgres(PORT);
    sql = pg.sql;
    pg.applyMigrationChain(migrationsDir);
    sql(seed);
  }, 180_000);

  afterAll(() => pg?.stop());

  it("carries the widened predicate and no longer carries the single-arm one", () => {
    // Guards the whole file: if the chain somehow stopped short of 20260921000300, every behavioural
    // expectation below would be asserting the OLD function and this pin says so first.
    const body = sql(`
      select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'merge_skill_forge_observation_atomic'
    `);
    expect(body).toContain("(a.scope = 'global' and a.project_id is null)");
    expect(body).not.toMatch(/a\.owner_id = v_owner_id\s*\n?\s*and a\.project_id is not distinct from v_project_id/);
    expect(sql(`
      select concat_ws(':', pg_get_userbyid(p.proowner), p.prosecdef::text, array_to_string(p.proconfig, ','))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'merge_skill_forge_observation_atomic'
    `)).toBe('postgres:true:search_path=""');
  });

  it("(a) accepts a workspace-global actor delivering a PROJECT-scoped observation", () => {
    // The exact shape production refused for eight days.
    const accepted = merge(observation());
    expect(accepted).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(sql(`
      select concat_ws(':', scope, project_id, actor_id) from public.skill_forge_observations
      where id = '${accepted.canonical_id}'
    `)).toBe(`project:${projectAId}:${globalActorId}`);
  });

  it("(a) reaches a SECOND project of the same workspace, and an exact retry is a no-op", () => {
    const payload = observation({ project_id: projectBId, workflow_fingerprint: "1".repeat(64) });
    const accepted = merge(payload);
    expect(accepted).toMatchObject({ replayed: false, occurrenceDelta: 1 });
    expect(sql(`
      select concat_ws(':', scope, project_id, actor_id) from public.skill_forge_observations
      where id = '${accepted.canonical_id}'
    `)).toBe(`project:${projectBId}:${globalActorId}`);
    expect(merge(payload)).toMatchObject({
      replayed: true, occurrenceDelta: 0, provenanceDelta: 0, canonical_id: accepted.canonical_id
    });
  });

  it("(c) still refuses a project-scoped actor reaching a sibling project", () => {
    expect(mergeRefused(observation({
      actor_id: projectActorId, project_id: projectBId, workflow_fingerprint: "2".repeat(64)
    }))).toContain("observation_actor_authority_mismatch");
  });

  it("(d) still refuses a project-scoped actor observing globally", () => {
    expect(mergeRefused(observation({
      actor_id: projectActorId, project_id: null, scope: "global", workflow_fingerprint: "3".repeat(64)
    }))).toContain("observation_actor_authority_mismatch");
  });

  it.each([
    ["a foreign workspace", { actor_id: foreignWorkspaceActorId }],
    ["a foreign owner", { actor_id: foreignOwnerActorId }]
  ])("still refuses a global actor of %s", (_label, overrides) => {
    // Global scope is not a passport: the arm is bounded by the SAME workspace and owner.
    expect(mergeRefused(observation({ ...overrides, workflow_fingerprint: "4".repeat(64) })))
      .toContain("observation_actor_authority_mismatch");
  });

  it("still refuses an actor row that does not exist", () => {
    expect(mergeRefused(observation({ actor_id: randomUUID(), workflow_fingerprint: "5".repeat(64) })))
      .toContain("observation_actor_authority_mismatch");
  });

  it("still binds the session to the observation's own project, even for a global actor", () => {
    // The shape the widened arm could plausibly have loosened: the actor now passes for BOTH
    // projects, so `s.project_id is not distinct from v_project_id` is the only term keeping an
    // observation and the session it cites in the same project.
    expect(mergeRefused(observation({
      project_id: projectAId,
      session_id: projectBSessionId,
      session_ref: projectBSessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "6".repeat(64)
    }))).toContain("observation_session_authority_mismatch");

    // …and the matching session is accepted, so the refusal above is about the project, not about
    // a global actor being unable to cite a session at all.
    expect(merge(observation({
      project_id: projectAId,
      session_id: projectASessionId,
      session_ref: projectASessionId,
      session_ref_kind: "uuid",
      workflow_fingerprint: "7".repeat(64)
    }))).toMatchObject({ replayed: false, occurrenceDelta: 1 });
  });

  it("leaves the project authority check in front of the predicate intact", () => {
    // A project of no workspace must fail as a PROJECT refusal — the global arm never admits it.
    expect(mergeRefused(observation({
      project_id: randomUUID(), workflow_fingerprint: "8".repeat(64)
    }))).toContain("observation_project_authority_mismatch");
  });

  it("wrote exactly the accepted deliveries and nothing for a refusal", () => {
    // Three acceptances across this file: (a) into project A, (a) into project B, and the
    // matching-session case. The exact retry replayed without appending, and not one of the seven
    // refusals left a durable trace — each raised before any DML, so the transaction wrote nothing.
    expect(sql(`
      select count(*) from public.skill_forge_observation_deliveries where workspace_id = '${workspaceId}'
    `)).toBe("3");
    // Distinct workflow fingerprints, so each acceptance is its own canonical row rather than an
    // occurrence bump on a shared one.
    expect(sql(`
      select count(*) from public.skill_forge_observations where workspace_id = '${workspaceId}'
    `)).toBe("3");
  });
});
