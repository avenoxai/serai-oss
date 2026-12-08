-- Hard-enforce canonical-key uniqueness for every live skill candidate row now that
-- 20260708000100 guarantees skill_candidates.canonical_key exists and is populated.
-- Existing duplicate rows are retained, deterministically linked to the winning row,
-- and moved out of the live partial-index predicate instead of being deleted.

with ranked_live_candidates as (
  select
    id,
    project_id,
    canonical_key,
    status as original_status,
    duplicate_of as original_duplicate_of,
    first_value(id) over canonical_key_group as canonical_skill_id,
    row_number() over canonical_key_group as dedupe_rank
  from public.skill_candidates
  where canonical_key is not null
    and status not in ('archived', 'deprecated')
  window canonical_key_group as (
    partition by
      workspace_id,
      coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
      lower(canonical_key)
    order by
      case status
        when 'active' then 0
        when 'approved' then 1
        when 'testing' then 2
        when 'draft' then 3
        when 'candidate' then 4
        else 5
      end,
      case when duplicate_of is null then 0 else 1 end,
      created_at asc,
      updated_at asc,
      id asc
  )
), duplicate_live_candidates as (
  select *
  from ranked_live_candidates
  where dedupe_rank > 1
)
update public.skill_candidates candidate
set
  status = 'deprecated',
  duplicate_of = duplicate_live_candidates.canonical_skill_id,
  metadata = jsonb_set(
    coalesce(candidate.metadata, '{}'::jsonb),
    '{canonicalKeyDeduplication}',
    jsonb_build_object(
      'migration', '20260708000200_skill_candidate_live_canonical_key_uniqueness',
      'winnerSkillId', duplicate_live_candidates.canonical_skill_id,
      'canonicalKey', duplicate_live_candidates.canonical_key,
      'projectId', coalesce(duplicate_live_candidates.project_id::text, 'global'),
      'originalStatus', duplicate_live_candidates.original_status::text,
      'originalDuplicateOf', duplicate_live_candidates.original_duplicate_of
    ),
    true
  )
from duplicate_live_candidates
where candidate.id = duplicate_live_candidates.id;

create unique index if not exists skill_candidates_live_canonical_key_unique_idx
  on public.skill_candidates(
    workspace_id,
    coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(canonical_key)
  )
  where canonical_key is not null
    and status not in ('archived', 'deprecated');
