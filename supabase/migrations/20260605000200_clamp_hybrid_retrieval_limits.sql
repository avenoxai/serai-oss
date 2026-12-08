-- Hard-cap the hybrid retrieval RPC's candidate/output limits and top-k the lexical arm
-- (optimization-readiness finding #8).
--
-- hybrid_retrieve_embeddings took caller-supplied candidate/output limits and only floored
-- them with `greatest(..., 1)` — there was no ceiling, so a caller (or a buggy budget
-- multiplier) could ask for an arbitrarily large candidate set or output. Separately, the
-- lexical arm ranked EVERY tsquery match (`search_tsv @@ tsq`) before fusion, while the
-- semantic arm already top-k'd to candidate_limit. On a large corpus a broad query could
-- therefore rank-sort a huge lexical match set before the final limit and ACL filter.
--
-- This migration is defense-in-depth around the TypeScript caller, which already derives
-- candidate_limit = max(80, maxItems*6) and output_limit = max(16..32, maxItems*4) from a
-- maxItems that is itself clamped in classify.ts/searchDocumentsSemantic. The caps here sit
-- ABOVE the largest value any in-repo caller produces (candidate 600, output 400 at the
-- clamped maxItems ceiling), so legitimate retrieval is unaffected; the ceilings only bite a
-- direct service-role caller that bypasses the TS clamps.
--
-- Two changes vs 20260531000400:
--   1. candidate_limit / output_limit gain a `least(..., HARD_CAP)` ceiling.
--   2. lexical_candidates is ordered by lexical score and limited to candidate_limit, so the
--      lexical arm is top-k before fusion — symmetric with semantic_candidates. The
--      pure-semantic-escape branch keys off `max(lexical_score)`, which is preserved by
--      keeping the highest-ranked lexical rows, so escape semantics are unchanged.
--
-- The signature is identical to 20260531000400, so a plain create-or-replace is safe (no
-- argument-list change, no drop, grants preserved).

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
    -- Floor at 1, ceiling at a hard cap above any in-repo caller's derived limit.
    least(greatest(coalesce(arg_candidate_limit, 80), 1), 1000) as candidate_limit,
    least(greatest(coalesce(arg_output_limit, 16), 1), 500) as output_limit,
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
  order by ts_rank_cd(weighted_embeddings.search_tsv, query.tsq) desc
  limit (select candidate_limit from query)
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

-- Re-assert the service-role-only grant (create-or-replace preserves it, but keep this
-- explicit so the privilege contract lives next to the definition).
revoke execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text
) from public, anon, authenticated;
grant execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text
) to service_role;
