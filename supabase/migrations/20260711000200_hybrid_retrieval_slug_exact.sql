-- slug-exact: add a knob-gated whole-query title/path/source-id equality branch.
--
-- The appended boolean defaults false, preserving the current 17-arg behavior for existing callers.
-- Exact slug matching uses the same base-query boundary as the legacy exact-anchor branch.
--
-- The TS arm keeps two texts apart (retrieval/engine.ts resolveRetrievalQueryContext): the
-- goal/intent-expanded `query` feeds semantic/lexical ranking, while `exactAnchorQuery` — the
-- bare task/taskHint/eventName — is the ONLY source of exact-match anchors, so an ADR id, UUID,
-- path, or ticket-like token present merely in session intent or active goal text can never earn
-- exact-anchor priority. The SQL arm extracted anchors from arg_query_text (the expanded text),
-- reopening exactly that intent-only anchor class (72h F-CTX-SQL-EXACT-ANCHOR-DRIFT).
--
-- arg_exact_anchor_text carries the base query; the anchor CTE reads it. Default null falls back
-- to arg_query_text, preserving byte-identical behavior for callers that don't pass it (the
-- document-context paths, where the query text IS the anchor text).
--
-- Signature change => drop the old 17-arg function first (same pattern as 20260703000500),
-- then recreate with search_path + ACL intact.

drop function if exists public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text
);

create or replace function public.hybrid_retrieve_embeddings(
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
  arg_viewer_required_permission text default 'read',
  arg_pure_semantic_boundary double precision default 0,
  arg_exact_match_score_multiplier double precision default 100,
  arg_document_id uuid default null,
  arg_rrf_k integer default 60,
  arg_exact_anchor_text text default null,
  arg_slug_exact_enabled boolean default false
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
  select raw.*,
    least(raw.candidate_limit, greatest(raw.output_limit, raw.output_limit * 3)) as rerank_limit
  from (
    select
      coalesce(arg_query_text, '') as q,
      coalesce(arg_exact_anchor_text, arg_query_text, '') as anchor_q,
      lower(trim(coalesce(arg_exact_anchor_text, arg_query_text, ''))) as slug_anchor,
      coalesce(arg_slug_exact_enabled, false) as slug_exact_enabled,
      websearch_to_tsquery('english', coalesce(arg_query_text, '')) as tsq,
      arg_query_embedding as embedding,
      arg_target_workspace_id as workspace_id,
      arg_target_project_id as project_id,
      arg_document_id as document_id,
      least(greatest(coalesce(arg_candidate_limit, 80), 1), 1000) as candidate_limit,
      least(greatest(coalesce(arg_output_limit, 16), 1), 500) as output_limit,
      coalesce(arg_source_weights, '{}'::jsonb) as source_weights,
      greatest(coalesce(arg_pure_semantic_boundary, 0), 0) as pure_semantic_boundary,
      greatest(coalesce(arg_exact_match_score_multiplier, 100), 0) as exact_match_score_multiplier,
      least(greatest(coalesce(arg_rrf_k, 60), 1), 1000) as rrf_k
  ) raw
), scoped_embeddings as (
  select e.*
  from embedding_all e, query
  where e.workspace_id = query.workspace_id
    and (e.project_id is null or (query.project_id is not null and e.project_id = query.project_id))
    -- T3 per-document scope: when a document id is supplied, only that document's
    -- chunks compete — the doc-context path must never surface sibling documents.
    and (query.document_id is null
         or (e.source_kind = 'docs' and e.source_metadata ->> 'documentId' = query.document_id::text))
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
    from regexp_matches(query.anchor_q, '([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})', 'gi') as m(match)
    union all
    select (m.match)[1] as anchor
    from regexp_matches(query.anchor_q, '(ADR[-[:space:]]?[0-9]{1,4})', 'gi') as m(match)
    union all
    select (m.match)[1] as anchor
    from regexp_matches(query.anchor_q, '(([[:alpha:]]{2,}[[:alnum:]]{0,12}|e)-[0-9]{2,10})', 'gi') as m(match)
    union all
    select (m.match)[1] as anchor
    from regexp_matches(query.anchor_q, '((\.{0,2}/)?[[:alnum:]_.-]+/[[:alnum:]_./-]+\.[[:alnum:]]+)', 'gi') as m(match)
  ) extracted
  where extracted.anchor is not null and length(trim(extracted.anchor)) > 0
), lexical_candidates as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, ts_rank_cd(weighted_embeddings.search_tsv, query.tsq) as lexical_score
  from weighted_embeddings, query
  where weighted_embeddings.search_tsv @@ query.tsq
  order by ts_rank_cd(weighted_embeddings.search_tsv, query.tsq) desc, weighted_embeddings.id asc
  limit (select candidate_limit from query)
), lexical_ranked as (
  select *, rank() over (order by lexical_score desc, id asc) as lexical_rank
  from lexical_candidates
), semantic_candidates as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, 1 - (weighted_embeddings.embedding <=> query.embedding) as semantic_score
  from weighted_embeddings, query
  where weighted_embeddings.embedding is not null
  order by weighted_embeddings.embedding <=> query.embedding asc, weighted_embeddings.id asc
  limit (select candidate_limit from query)
), semantic_ranked as (
  select *, rank() over (order by semantic_score desc, id asc) as semantic_rank
  from semantic_candidates
), anchor_match as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, 1.0 as exact_score
  from weighted_embeddings
  where exists (
    select 1
    from exact_anchors
    where lower(source_id::text) = exact_anchors.anchor
      or lower(semantic_path) = exact_anchors.anchor
      or lower(scope_path) = exact_anchors.anchor
      or position(exact_anchors.anchor in lower(concat_ws(' ', title, content, semantic_path, scope_path, source_id::text))) > 0
  )
), slug_match as (
  select weighted_embeddings.id, weighted_embeddings.source_kind, weighted_embeddings.source_weight, 1.0 as exact_score
  from weighted_embeddings, query
  where query.slug_exact_enabled
    and length(query.slug_anchor) > 0
    and (
      lower(weighted_embeddings.title) = query.slug_anchor
      or lower(weighted_embeddings.semantic_path) = query.slug_anchor
      or lower(weighted_embeddings.scope_path) = query.slug_anchor
      or lower(weighted_embeddings.source_id::text) = query.slug_anchor
    )
), exact_match as (
  select * from anchor_match
  union
  select * from slug_match
), anchor_state as (
  select (
    exists(select 1 from exact_anchors)
    or exists(select 1 from slug_match)
  ) as has_exact_anchor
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
    coalesce(l.source_weight / (query.rrf_k + l.lexical_rank), 0) as lexical_rrf,
    coalesce(s.source_weight / (query.rrf_k + s.semantic_rank), 0) as semantic_rrf,
    coalesce(l.lexical_score, 0) as lexical_score,
    coalesce(s.semantic_score, 0) as semantic_score,
    coalesce(e.source_weight, l.source_weight, s.source_weight, 1.0) as source_weight
  from candidate_ids
  cross join query
  left join lexical_ranked l using (id)
  left join semantic_ranked s using (id)
  left join exact_match e using (id)
), fused as (
  select
    ranked.*,
    anchor_state.has_exact_anchor,
    case
      when anchor_state.has_exact_anchor then false
      when query.pure_semantic_boundary <= 0 then coalesce(max(ranked.lexical_score) over (), 0) = 0
      else coalesce(max(ranked.lexical_score) over (), 0) < query.pure_semantic_boundary
    end as pure_semantic_escape,
    query.exact_match_score_multiplier
  from ranked
  cross join anchor_state
  cross join query
), scored as (
  select
    fused.*,
    case
      when fused.exact_score > 0 then fused.exact_match_score_multiplier * fused.source_weight
      when fused.pure_semantic_escape then fused.semantic_rrf
      else fused.lexical_rrf + fused.semantic_rrf
    end as scored_relevance
  from fused
)
select
  weighted_embeddings.id,
  weighted_embeddings.source_id,
  scored.source_kind,
  weighted_embeddings.title,
  weighted_embeddings.content,
  weighted_embeddings.scope_path,
  weighted_embeddings.semantic_path,
  weighted_embeddings.source_metadata,
  scored.exact_score,
  scored.lexical_rrf,
  scored.semantic_rrf,
  scored.lexical_score,
  scored.semantic_score,
  scored.source_weight,
  scored.has_exact_anchor,
  scored.scored_relevance as fused_relevance,
  scored.pure_semantic_escape
from scored
join weighted_embeddings using (id)
where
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
order by scored.scored_relevance desc, weighted_embeddings.id asc
limit (select rerank_limit from query);
$$;

alter function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text, boolean
) set search_path = public, extensions;

revoke execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text, boolean
) from public, anon, authenticated;
grant execute on function public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text, boolean
) to service_role;
