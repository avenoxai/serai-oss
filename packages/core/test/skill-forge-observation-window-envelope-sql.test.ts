import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { postgresAvailable, startDisposablePostgres } from "./helpers/disposable-postgres.js";
import type { DisposablePostgres } from "./helpers/disposable-postgres.js";

// REFRESH-TIMEOUT-0925. `skill_forge_observation_window_projections` exposes four columns read from
// one lateral `select skill_forge_observation_projection_envelope(observation.id) as envelope`. The
// planner pulls that one-row subquery up and copies the call into each of the four expressions, so
// every window row ran the SECURITY DEFINER envelope (primary-key re-read, full-row to_jsonb with the
// embedding, SHA-256, delivery count) FOUR times. Live, that made the daemon's newest-first window the
// most expensive read in the hub (1.75 s mean page, ~55k shared buffers) and it lost the 8 s refresh
// budget over and over.
//
// These cases run the exact PostgREST page shapes the refresh issues against the real migration
// chain and count envelope executions through pg_stat_user_functions. They also pin that the rows
// the view returns are unchanged, and that its column contract, security_invoker and grants stay put.
const PORT = "55471";
const RARE_PROJECT_PORT = "55472";
const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");
const ENVELOPE = "skill_forge_observation_projection_envelope";
const WINDOW_VIEW = "skill_forge_observation_window_projections";

const describePostgres = postgresAvailable() ? describe : describe.skip;

describePostgres("skill observation window view on disposable PostgreSQL", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  const ownerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const otherProjectId = randomUUID();
  const actorId = randomUUID();
  // Newest-first positions (1-based) that carry accepted deliveries, and how many.
  const deliveriesByPosition = new Map<number, number>([[3, 4], [45, 2], [130, 1]]);
  const IN_SCOPE_ROWS = 220;
  const FOREIGN_PROJECT_ROWS = 30;
  const PAGE = 50;

  const observationId = (position: number): string =>
    `00000000-0000-4000-8000-${String(position).padStart(12, "0")}`;

  const seed = (): string => {
    const rows: string[] = [];
    for (let position = 1; position <= IN_SCOPE_ROWS; position += 1) {
      // Every tenth row is workspace-global; the refresh window reads `project_id is null or = P`.
      const global = position % 10 === 0;
      rows.push(`('${observationId(position)}', '${workspaceId}', ${global ? "null" : `'${projectId}'`}, '${ownerId}', '${global ? "global" : "project"}', '${actorId}', 'codex', 'Stop', 'fp-${position}', 'summary ${position} ${"x".repeat(200)}', '[${Array.from({ length: 24 }, (_, index) => ((position * 31 + index) % 97) / 97).join(",")}]', '{"position": ${position}}'::jsonb, timestamptz '2026-09-25 12:00:00+00' - interval '${position} minutes')`);
    }
    for (let index = 1; index <= FOREIGN_PROJECT_ROWS; index += 1) {
      // Interleaved in time with the in-scope rows, so the project filter has to do real work.
      rows.push(`('${randomUUID()}', '${workspaceId}', '${otherProjectId}', '${ownerId}', 'project', '${actorId}', 'codex', 'Stop', 'foreign-${index}', 'foreign ${index}', null, '{}'::jsonb, timestamptz '2026-09-25 12:00:30+00' - interval '${index * 7} minutes')`);
    }
    const deliveries: string[] = [];
    for (const [position, count] of deliveriesByPosition) {
      for (let delivery = 1; delivery <= count; delivery += 1) {
        const global = position % 10 === 0;
        deliveries.push(`('${workspaceId}', ${global ? "null" : `'${projectId}'`}, '${ownerId}', '${global ? "global" : "project"}', '${actorId}', 'unknown', 'codex', '${observationId(position)}', 'delivery-${position}-${delivery}', '${"a".repeat(63)}${delivery % 10}', 1, '{}', '{}', timestamptz '2026-09-25 12:00:00+00', '{}'::jsonb)`);
      }
    }
    // `replica` skips the FK triggers (workspace/project/actor parents are not the subject here) and
    // the sync-bus triggers, exactly as the other chain-backed SQL suites seed their fixtures.
    return `
      set session_replication_role = replica;
      insert into public.skill_forge_observations (
        id, workspace_id, project_id, owner_id, scope, actor_id, surface, event_name,
        workflow_fingerprint, summary, embedding, metadata, created_at
      ) values ${rows.join(",\n")};
      insert into public.skill_forge_observation_deliveries (
        workspace_id, project_id, owner_id, scope, actor_id, session_ref_kind, surface, observation_id,
        source_observation_id, identity_hash, contribution_count, source_receipt_ids, signal_kinds,
        observed_at, delivery_payload
      ) values ${deliveries.join(",\n")};
      set session_replication_role = origin;
      analyze public.skill_forge_observations;
      analyze public.skill_forge_observation_deliveries;
      -- Supabase grants table privileges to service_role through platform default privileges, not
      -- through the chain; the security_invoker view needs this one to be read AS service_role.
      grant select on public.skill_forge_observations to service_role;
    `;
  };

  /** The PostgREST statement `selectRecentEventRows` produces for one keyset page of the window. */
  const postgrestWindowPage = (
    cursor?: { createdAt: string; id: string },
    page: { projectId: string; limit: number } = { projectId, limit: PAGE }
  ): string => `
    with pgrst_source as (
      select "public"."${WINDOW_VIEW}".*
      from "public"."${WINDOW_VIEW}"
      where ("public"."${WINDOW_VIEW}"."project_id" is null
          or "public"."${WINDOW_VIEW}"."project_id" = '${page.projectId}')
        ${cursor
          ? `and ("public"."${WINDOW_VIEW}"."created_at" < '${cursor.createdAt}'
                or ("public"."${WINDOW_VIEW}"."created_at" = '${cursor.createdAt}'
                    and "public"."${WINDOW_VIEW}"."id" < '${cursor.id}'))`
          : ""}
        and "public"."${WINDOW_VIEW}"."workspace_id" = '${workspaceId}'
      order by "public"."${WINDOW_VIEW}"."created_at" desc, "public"."${WINDOW_VIEW}"."id" desc
      limit ${page.limit} offset 0
    )
    select null::bigint as total_result_set,
      pg_catalog.count(_postgrest_t) as page_total,
      coalesce(json_agg(_postgrest_t), '[]') as body
    from (select * from pgrst_source) _postgrest_t`;

  /**
   * Runs one page as service_role with function tracking on and returns the rows it produced plus
   * how many times the envelope executed. The forced flush and the barrier statement make this
   * backend's pending function counters visible to the read in the same session.
   */
  const measurePage = (
    cursor?: { createdAt: string; id: string },
    window?: { projectId: string; limit: number }
  ): {
    rows: Array<Record<string, string>>;
    envelopeCalls: number;
  } => {
    const output = sql(`
      select pg_stat_reset();
      set track_functions = 'all';
      set role service_role;
      select 'page:' || page.body::jsonb::text from (${postgrestWindowPage(cursor, window)}) page;
      reset role;
      select pg_stat_force_next_flush();
      select 'barrier';
      select 'calls:' || coalesce(sum(calls), 0)::text
      from pg_stat_user_functions
      where schemaname = 'public' and funcname = '${ENVELOPE}';
    `).split("\n");
    const page = output.find((line) => line.startsWith("page:"));
    const calls = output.find((line) => line.startsWith("calls:"));
    if (!page || !calls) throw new Error(`window page measurement produced no result: ${output.join(" | ")}`);
    return {
      rows: JSON.parse(page.slice("page:".length)) as Array<Record<string, string>>,
      envelopeCalls: Number(calls.slice("calls:".length))
    };
  };

  beforeAll(() => {
    pg = startDisposablePostgres(PORT);
    sql = pg.sql;
    pg.applyMigrationChain(migrationsDir);
    sql(seed());
  }, 180_000);

  afterAll(() => pg?.stop());

  it("evaluates the envelope once per row on the first newest-first page, not once per projected column", () => {
    const { rows, envelopeCalls } = measurePage();
    expect(rows).toHaveLength(PAGE);
    expect(rows.map((row) => row.id)).toEqual(
      Array.from({ length: PAGE }, (_, index) => observationId(index + 1))
    );
    // The ordered walk may read one row past the page to close its last created_at group. Four
    // calls per row (the pulled-up lateral) is what this pins against.
    expect(envelopeCalls).toBeGreaterThanOrEqual(PAGE);
    expect(envelopeCalls).toBeLessThanOrEqual(PAGE + 1);
  });

  it("keeps the same bound on a keyset continuation page", () => {
    const first = measurePage().rows;
    const last = first[first.length - 1]!;
    const { rows, envelopeCalls } = measurePage({ createdAt: last.created_at!, id: last.id! });
    expect(rows).toHaveLength(PAGE);
    expect(rows[0]!.id).toBe(observationId(PAGE + 1));
    expect(envelopeCalls).toBeGreaterThanOrEqual(PAGE);
    expect(envelopeCalls).toBeLessThanOrEqual(PAGE + 1);
  });

  it("returns exactly the envelope's codec, digest, order scheme and revision for every row", () => {
    const mismatches = sql(`
      select count(*)
      from public.${WINDOW_VIEW} window_row
      cross join lateral (select public.${ENVELOPE}(window_row.id) as envelope) direct
      where window_row.projection_codec is distinct from direct.envelope ->> 'projectionCodec'
         or window_row.projection_digest is distinct from direct.envelope ->> 'projectionDigest'
         or window_row.projection_order_scheme is distinct from direct.envelope #>> '{projectionOrder,scheme}'
         or window_row.projection_revision is distinct from direct.envelope #>> '{projectionOrder,revision}'
    `);
    expect(mismatches).toBe("0");
    expect(sql(`select count(*) from public.${WINDOW_VIEW}`)).toBe(String(IN_SCOPE_ROWS + FOREIGN_PROJECT_ROWS));
    // The digest is still the SHA-256 of the full canonical row, and the revision still counts the
    // accepted deliveries, including on a workspace-global row.
    for (const [position, count] of deliveriesByPosition) {
      const row = sql(`
        select projection_revision || '|' || projection_digest || '|' ||
          pg_catalog.encode(extensions.digest(pg_catalog.convert_to(pg_catalog.to_jsonb(observation)::text, 'UTF8'), 'sha256'), 'hex')
        from public.${WINDOW_VIEW} window_row
        join public.skill_forge_observations observation on observation.id = window_row.id
        where window_row.id = '${observationId(position)}'
      `).split("|");
      expect(row[0]).toBe(String(count));
      expect(row[1]).toMatch(/^[0-9a-f]{64}$/);
      expect(row[1]).toBe(row[2]);
    }
  });

  it("keeps the view's column contract, security_invoker and service-role-only grant", () => {
    expect(sql(`
      select string_agg(column_name || ':' || data_type, ',' order by ordinal_position)
      from information_schema.columns
      where table_schema = 'public' and table_name = '${WINDOW_VIEW}'
    `)).toBe([
      "id:uuid", "source_observation_id:text", "workspace_id:uuid", "project_id:uuid", "owner_id:uuid",
      "scope:USER-DEFINED", "actor_id:uuid", "session_id:uuid", "session_ref:text", "session_ref_kind:text",
      "surface:USER-DEFINED", "event_name:text", "workflow_fingerprint:text", "correction_hash:text",
      "summary:text", "signal_kinds:ARRAY", "source_receipt_ids:ARRAY", "embedding_provenance:jsonb",
      "mint_input_hash:text", "metadata:jsonb", "created_at:timestamp with time zone",
      "projection_codec:text", "projection_digest:text", "projection_order_scheme:text",
      "projection_revision:text"
    ].join(","));
    expect(sql(`
      select coalesce(array_to_string(reloptions, ','), '')
      from pg_class where oid = 'public.${WINDOW_VIEW}'::regclass
    `)).toContain("security_invoker=true");
    expect(sql(`
      select has_table_privilege('service_role', 'public.${WINDOW_VIEW}', 'select')::text || ','
        || has_table_privilege('anon', 'public.${WINDOW_VIEW}', 'select')::text || ','
        || has_table_privilege('authenticated', 'public.${WINDOW_VIEW}', 'select')::text
    `)).toBe("true,false,false");
  });

  it("does not run the envelope at all for a count that never reads the projected columns", () => {
    const output = sql(`
      select pg_stat_reset();
      set track_functions = 'all';
      select 'count:' || count(*)::text from public.${WINDOW_VIEW} where workspace_id = '${workspaceId}';
      select pg_stat_force_next_flush();
      select 'barrier';
      select 'calls:' || coalesce(sum(calls), 0)::text
      from pg_stat_user_functions
      where schemaname = 'public' and funcname = '${ENVELOPE}';
    `).split("\n");
    expect(output).toContain(`count:${IN_SCOPE_ROWS + FOREIGN_PROJECT_ROWS}`);
    expect(output).toContain("calls:0");
  });
});

// Review F2. The fence moves the envelope under whatever node sorts the window. For the dominant
// project that is the ordered `(workspace_id, created_at desc)` walk, so the envelope runs about once
// per page row. For a project holding only a few percent of the workspace's rows (live: 2,949 of
// 88,522) read with the refresh's 1,000-row page, the planner prefers a bitmap scan on
// `skill_forge_observations_fingerprint_idx` plus a full sort, and the envelope then runs once for
// every MATCHING row, not once per page row. That is below the old four-per-page-row cost while such a
// project is small, but it grows with the project; DB_PLAN §90 states it and REFRESH-TIMEOUT-0925-F6
// tracks the fix. This block pins the honest bound (at most the matching rows; a better plan also
// passes) on data shaped like live, in its own cluster so its bulk rows cannot move the plans above.
describePostgres("skill observation window view for a rare project on disposable PostgreSQL", () => {
  let pg: DisposablePostgres;
  let sql: DisposablePostgres["sql"];

  const workspaceId = randomUUID();
  const dominantProjectId = randomUUID();
  const rareProjectId = randomUUID();
  const ownerId = randomUUID();
  const actorId = randomUUID();
  const TOTAL_ROWS = 40_000;
  const PAGE_ROWS = 1_000;

  const pageCalls = (projectId: string): { rows: number; envelopeCalls: number } => {
    const output = sql(`
      select pg_stat_reset();
      set track_functions = 'all';
      set role service_role;
      select 'rows:' || page.page_total::text from (
        with pgrst_source as (
          select "public"."${WINDOW_VIEW}".* from "public"."${WINDOW_VIEW}"
          where ("public"."${WINDOW_VIEW}"."project_id" is null or "public"."${WINDOW_VIEW}"."project_id" = '${projectId}')
            and "public"."${WINDOW_VIEW}"."workspace_id" = '${workspaceId}'
          order by "public"."${WINDOW_VIEW}"."created_at" desc, "public"."${WINDOW_VIEW}"."id" desc
          limit ${PAGE_ROWS} offset 0
        )
        select pg_catalog.count(_postgrest_t) as page_total, coalesce(json_agg(_postgrest_t), '[]') as body
        from (select * from pgrst_source) _postgrest_t
      ) page;
      reset role;
      select pg_stat_force_next_flush();
      select 'barrier';
      select 'calls:' || coalesce(sum(calls), 0)::text from pg_stat_user_functions
      where schemaname = 'public' and funcname = '${ENVELOPE}';
    `).split("\n");
    const rows = output.find((line) => line.startsWith("rows:"));
    const calls = output.find((line) => line.startsWith("calls:"));
    if (!rows || !calls) throw new Error(`rare-project measurement produced no result: ${output.join(" | ")}`);
    return { rows: Number(rows.slice("rows:".length)), envelopeCalls: Number(calls.slice("calls:".length)) };
  };

  beforeAll(() => {
    pg = startDisposablePostgres(RARE_PROJECT_PORT);
    sql = pg.sql;
    pg.applyMigrationChain(migrationsDir);
    sql(`
      set session_replication_role = replica;
      insert into public.skill_forge_observations (
        workspace_id, project_id, owner_id, scope, actor_id, surface, event_name,
        workflow_fingerprint, summary, metadata, created_at
      )
      select '${workspaceId}', case when g % 33 = 0 then '${rareProjectId}'::uuid else '${dominantProjectId}'::uuid end,
        '${ownerId}', 'project', '${actorId}', 'codex', 'Stop', 'bulk-' || g, 'bulk observation ' || g,
        '{}'::jsonb, timestamptz '2026-09-25 12:00:00+00' - g * interval '1 minute'
      from generate_series(1, ${TOTAL_ROWS}) g;
      set session_replication_role = origin;
      analyze public.skill_forge_observations;
      grant select on public.skill_forge_observations to service_role;
    `);
  }, 180_000);

  afterAll(() => pg?.stop());

  it("runs the envelope at most once per matching row for a project holding ~3% of the rows, not per page row", () => {
    const matching = Number(sql(`
      select count(*) from public.skill_forge_observations
      where workspace_id = '${workspaceId}' and (project_id is null or project_id = '${rareProjectId}')
    `));
    expect(matching).toBe(Math.floor(TOTAL_ROWS / 33));

    const rare = pageCalls(rareProjectId);

    expect(rare.rows).toBe(PAGE_ROWS);
    expect(rare.envelopeCalls).toBeGreaterThanOrEqual(PAGE_ROWS);
    // The bound this fence guarantees here is the matching-row count, not the page.
    expect(rare.envelopeCalls).toBeLessThanOrEqual(matching);
  });

  it("keeps the dominant project on the ordered walk, about once per page row", () => {
    const dominant = pageCalls(dominantProjectId);

    expect(dominant.rows).toBe(PAGE_ROWS);
    expect(dominant.envelopeCalls).toBeGreaterThanOrEqual(PAGE_ROWS);
    expect(dominant.envelopeCalls).toBeLessThanOrEqual(PAGE_ROWS + 1);
  });
});
