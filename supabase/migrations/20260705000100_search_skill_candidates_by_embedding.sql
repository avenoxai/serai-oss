-- skills.continuous-learning.v1 D2: store-side ANN over skill_candidates.
--
-- The dedup + hint pipelines used to scan the fully-hydrated in-memory catalog; at thousands of
-- skills that is memory + latency the hub should not pay. This RPC is the Supabase side of
-- SkillsRepository.searchSkillsByEmbedding: the nearest skill candidates to a query embedding,
-- ranked by cosine distance over the existing `skill_candidates_embedding_idx`
-- (ivfflat vector_cosine_ops, migration 20260520000300). TypeScript only CALLS this function — no
-- SQL is assembled in the app layer (see commit 28769cad, "remove stale hybrid retrieval SQL
-- builder"; SQL execution lives in the RPC).
--
-- Load-bearing space filter: guardedCosineSimilarity (skill-forge/embeddings.ts) refuses to
-- compare vectors across embedding spaces, and this RPC MUST do the same. The catalog mixes remote
-- (openai-compatible) and legacy (gemini / lexical) vectors carrying different embedding_metadata;
-- a query only ranks skills whose (provider, model, inputVersion, dims) exactly match the query's
-- space, so a cross-space cosine value is never produced.

create or replace function public.search_skill_candidates_by_embedding(
  arg_query_embedding vector(1536),
  arg_target_workspace_id uuid,
  arg_embedding_provider text,
  arg_embedding_model text,
  arg_embedding_input_version text,
  arg_embedding_dims integer,
  arg_target_project_id uuid default null,
  arg_match_limit integer default 50,
  arg_include_archived boolean default false
)
returns setof skill_candidates
language sql
stable
as $$
  select sc.*
  from skill_candidates sc
  where sc.workspace_id = arg_target_workspace_id
    -- scope: workspace-global rows always, plus the queried project's rows (mirrors `inScope`).
    and (sc.project_id is null or (arg_target_project_id is not null and sc.project_id = arg_target_project_id))
    and sc.embedding is not null
    and sc.duplicate_of is null
    -- status: retired skills are excluded unless the caller opts in.
    and (coalesce(arg_include_archived, false) or sc.status not in ('archived', 'deprecated'))
    -- space guard: only rank skills embedded in the query's exact provider/model/inputVersion/dims.
    and coalesce(sc.embedding_metadata ->> 'provider', '') = arg_embedding_provider
    and coalesce(sc.embedding_metadata ->> 'model', '') = arg_embedding_model
    and coalesce(sc.embedding_metadata ->> 'inputVersion', '') = arg_embedding_input_version
    and coalesce((sc.embedding_metadata ->> 'dims')::integer, 0) = arg_embedding_dims
  order by sc.embedding <=> arg_query_embedding
  limit greatest(coalesce(arg_match_limit, 50), 1);
$$;

alter function public.search_skill_candidates_by_embedding(
  vector, uuid, text, text, text, integer, uuid, integer, boolean
) set search_path = public, extensions;

revoke execute on function public.search_skill_candidates_by_embedding(
  vector, uuid, text, text, text, integer, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.search_skill_candidates_by_embedding(
  vector, uuid, text, text, text, integer, uuid, integer, boolean
) to service_role;
