-- Push the per-viewer resource ACL into the retrieval data plane (defense-in-depth).
--
-- SupabaseHubStore reads through the service-role key (Postgres BYPASSRLS), and
-- hybrid_retrieve_embeddings was workspace-scoped only, returning raw `content` with no
-- per-seat/crew/grant filter. The TypeScript post-filter (retrieveForContextFromSqlRows /
-- searchDocumentsFromSemanticHits, both routed through canReadResource) remains the PRIMARY
-- and authoritative gate; this migration makes the database a real BACKSTOP so a future
-- caller that forgets the TS filter cannot leak seat-private content cross-tenant.
--
-- can_read_resource_as_viewer mirrors packages/core/src/sharing/visibility.ts canReadResource
-- exactly, but takes the viewer as explicit parameters because the service-role caller has
-- no auth.uid(). The store resolves the viewer (owner/role/crew) in TypeScript and passes it.
--
-- SAFETY INVARIANT: the DB gate must never be MORE restrictive than the TS gate, or it would
-- silently starve recall. Two rules enforce that:
--   * rows with no ACL resource key in source_metadata (chats / compaction artifacts, or rows
--     indexed before this migration) are already workspace/project-scoped by the RPC and are
--     re-checked in TS, so they pass the DB gate unconditionally (visible-at-scope);
--   * an unmarked resource keeps its scope-derived audience (the synthetic-marking fallback),
--     never seat-private — identical to resolveResourceMarking.

-- Viewer-parameterized variant of can_read_resource (20260528001500). Same structure and the
-- same synthetic-marking fallback, but every auth.uid()/can_read_workspace() is replaced by an
-- explicit viewer parameter so it is correct under the service-role (BYPASSRLS) connection.
create or replace function public.can_read_resource_as_viewer(
  target_workspace_id uuid,
  target_resource_kind text,
  target_resource_id text,
  target_project_id uuid,
  viewer_workspace_id uuid,
  viewer_owner_id uuid,
  viewer_project_id uuid,
  viewer_privileged boolean,
  viewer_crew_ids uuid[],
  required_permission text default 'read'
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with marking as (
    select
      binding.workspace_id,
      binding.resource_kind,
      binding.resource_id,
      binding.audience,
      binding.seat_owner_id,
      binding.crew_id,
      binding.project_id
    from public.resource_scope_bindings binding
    where binding.workspace_id = target_workspace_id
      and binding.resource_kind = target_resource_kind
      and binding.resource_id = target_resource_id
    union all
    select
      target_workspace_id,
      target_resource_kind,
      target_resource_id,
      case when target_project_id is null then 'workspace-shared' else 'project-shared' end,
      null::uuid,
      null::uuid,
      target_project_id
    where not exists (
      select 1
      from public.resource_scope_bindings existing
      where existing.workspace_id = target_workspace_id
        and existing.resource_kind = target_resource_kind
        and existing.resource_id = target_resource_id
    )
    limit 1
  )
  -- 1) Explicit grant overlay (intra- and cross-org); mirrors activeGrantForViewer + grantCoversViewer.
  select exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
        and grant_row.grantee_workspace_id = viewer_workspace_id
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = viewer_owner_id)
        and public.share_permission_covers(grant_row.permission, required_permission)
    )
    -- 2) The owning seat always reads its own seat-scoped resource at full fidelity.
    or exists (
      select 1
      from marking
      where marking.seat_owner_id is not null
        and viewer_owner_id is not null
        and marking.seat_owner_id = viewer_owner_id
    )
    -- 3) Same-workspace audience semantics. raw-io of a shared (non-owned) resource needs a grant.
    or (
      viewer_workspace_id = target_workspace_id
      and required_permission <> 'raw-io'
      and exists (
        select 1
        from marking
        where marking.workspace_id = target_workspace_id
          and (
            marking.audience = 'workspace-shared'
            or (
              marking.audience = 'project-shared'
              and (
                (viewer_project_id is not null and marking.project_id is not null and viewer_project_id = marking.project_id)
                or viewer_privileged
              )
            )
            or (
              marking.audience = 'seat-crew'
              and (
                (marking.crew_id is not null and marking.crew_id = any(viewer_crew_ids))
                or viewer_privileged
              )
            )
            or (marking.audience = 'seat-private' and viewer_privileged)
          )
      )
    )
$$;

-- create or replace cannot change an argument list, so retire the old 7-arg overload before
-- creating the viewer-aware one. Dropping the function also drops its grants, so no orphaned
-- un-gated path can survive.
drop function if exists public.hybrid_retrieve_embeddings(
  text,
  vector,
  uuid,
  uuid,
  integer,
  integer,
  jsonb
);

create or replace function hybrid_retrieve_embeddings(
  arg_query_text text,
  arg_query_embedding vector(1536),
  arg_target_workspace_id uuid,
  arg_target_project_id uuid default null,
  arg_candidate_limit integer default 80,
  arg_output_limit integer default 16,
  arg_source_weights jsonb default '{}'::jsonb,
  arg_viewer_owner_id uuid default null,
  arg_viewer_project_id uuid default null,
  arg_viewer_privileged boolean default false,
  arg_viewer_crew_ids uuid[] default '{}'::uuid[],
  arg_viewer_required_permission text default 'read'
)
returns table (
  id uuid,
  source_id uuid,
  source_kind text,
  title text,
  content text,
  scope_path text,
  semantic_path text,
  source_metadata jsonb,
  exact_score double precision,
  lexical_rrf double precision,
  semantic_rrf double precision,
  lexical_score double precision,
  semantic_score double precision,
  source_weight double precision,
  has_exact_anchor boolean,
  fused_relevance double precision,
  pure_semantic_escape boolean
)
language sql
stable
as $$
with query as (
  select
    coalesce(arg_query_text, '') as q,
    websearch_to_tsquery('english', coalesce(arg_query_text, '')) as tsq,
    arg_query_embedding as embedding,
    arg_target_workspace_id as workspace_id,
    arg_target_project_id as project_id,
    greatest(coalesce(arg_candidate_limit, 80), 1) as candidate_limit,
    greatest(coalesce(arg_output_limit, 16), 1) as output_limit,
    coalesce(arg_source_weights, '{}'::jsonb) as source_weights
), scoped_embeddings as (
  select e.*
  from embedding_all e, query
  where e.workspace_id = query.workspace_id
    and (e.project_id is null or (query.project_id is not null and e.project_id = query.project_id))
), weighted_embeddings as (
  select
    e.*,
    coalesce((query.source_weights ->> e.source_kind)::double precision, 1.0) as source_weight
  from scoped_embeddings e, query
), exact_anchors as (
  select distinct lower(trim(extracted.anchor)) as anchor
  from query
  cross join lateral (
    select (m.match)[1] as anchor
    from regexp_matches(query.q, '([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})', 'gi') as m(match)
    union all
    select (m.match)[1] as anchor
    from regexp_matches(query.q, '(ADR[-[:space:]]?[0-9]{1,4})', 'gi') as m(match)
    union all
    select (m.match)[1] as anchor
    from regexp_matches(query.q, '((\.{0,2}/)?[[:alnum:]_.-]+/[[:alnum:]_./-]+\.[[:alnum:]]+)', 'gi') as m(match)
  ) extracted
  where extracted.anchor is not null and length(trim(extracted.anchor)) > 0
), anchor_state as (
  select exists(select 1 from exact_anchors) as has_exact_anchor
), lexical_candidates as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, ts_rank_cd(weighted_embeddings.search_tsv, query.tsq) as lexical_score
  from weighted_embeddings, query
  where weighted_embeddings.search_tsv @@ query.tsq
), lexical_ranked as (
  select *, rank() over (order by lexical_score desc) as lexical_rank
  from lexical_candidates
), semantic_candidates as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, 1 - (weighted_embeddings.embedding <=> query.embedding) as semantic_score
  from weighted_embeddings, query
  where weighted_embeddings.embedding is not null
  order by weighted_embeddings.embedding <=> query.embedding
  limit (select candidate_limit from query)
), semantic_ranked as (
  select *, rank() over (order by semantic_score desc) as semantic_rank
  from semantic_candidates
), exact_match as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, 1.0 as exact_score
  from weighted_embeddings
  where exists (
    select 1
    from exact_anchors
    where lower(source_id::text) = exact_anchors.anchor
      or lower(semantic_path) = exact_anchors.anchor
      or lower(scope_path) = exact_anchors.anchor
      or position(exact_anchors.anchor in lower(concat_ws(' ', title, semantic_path, scope_path, source_id::text))) > 0
  )
), candidate_ids as (
  select lexical_ranked.id from lexical_ranked
  union
  select semantic_ranked.id from semantic_ranked
  union
  select exact_match.id from exact_match
), ranked as (
  select
    candidate_ids.id,
    coalesce(l.source_kind, s.source_kind, e.source_kind) as source_kind,
    coalesce(e.exact_score, 0) as exact_score,
    coalesce(l.source_weight / (60 + l.lexical_rank), 0) as lexical_rrf,
    coalesce(s.source_weight / (60 + s.semantic_rank), 0) as semantic_rrf,
    coalesce(l.lexical_score, 0) as lexical_score,
    coalesce(s.semantic_score, 0) as semantic_score,
    coalesce(e.source_weight, l.source_weight, s.source_weight, 1.0) as source_weight
  from candidate_ids
  left join lexical_ranked l using (id)
  left join semantic_ranked s using (id)
  left join exact_match e using (id)
), fused as (
  select ranked.*, anchor_state.has_exact_anchor,
    case
      when ranked.exact_score > 0 then 100 * ranked.source_weight
      when not anchor_state.has_exact_anchor and coalesce(max(ranked.lexical_score) over (), 0) < 0.05 then ranked.semantic_rrf
      else ranked.lexical_rrf + ranked.semantic_rrf
    end as fused_relevance,
    case when not anchor_state.has_exact_anchor and coalesce(max(ranked.lexical_score) over (), 0) < 0.05 then true else false end as pure_semantic_escape
  from ranked cross join anchor_state
)
select
  weighted_embeddings.id,
  weighted_embeddings.source_id,
  fused.source_kind,
  weighted_embeddings.title,
  weighted_embeddings.content,
  weighted_embeddings.scope_path,
  weighted_embeddings.semantic_path,
  weighted_embeddings.source_metadata,
  fused.exact_score,
  fused.lexical_rrf,
  fused.semantic_rrf,
  fused.lexical_score,
  fused.semantic_score,
  fused.source_weight,
  fused.has_exact_anchor,
  fused.fused_relevance,
  fused.pure_semantic_escape
from fused
join weighted_embeddings using (id)
where
  -- Rows without an ACL resource key are already workspace/project-scoped (scoped_embeddings)
  -- and are re-gated in TypeScript; let them through so the DB backstop never starves recall.
  coalesce(weighted_embeddings.source_metadata ->> 'aclResourceKind', '') = ''
  or public.can_read_resource_as_viewer(
       weighted_embeddings.workspace_id,
       weighted_embeddings.source_metadata ->> 'aclResourceKind',
       weighted_embeddings.source_metadata ->> 'aclResourceId',
       weighted_embeddings.project_id,
       arg_target_workspace_id,
       arg_viewer_owner_id,
       arg_viewer_project_id,
       coalesce(arg_viewer_privileged, false),
       coalesce(arg_viewer_crew_ids, '{}'::uuid[]),
       coalesce(arg_viewer_required_permission, 'read')
     )
order by fused.fused_relevance desc
limit (select output_limit from query);
$$;

-- Keep the RPC and the new predicate service-role only (the store is the sole caller).
revoke execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) from public, anon, authenticated;
grant execute on function public.can_read_resource_as_viewer(
  uuid, text, text, uuid, uuid, uuid, uuid, boolean, uuid[], text
) to service_role;

revoke execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text
) from public, anon, authenticated;
grant execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text
) to service_role;
