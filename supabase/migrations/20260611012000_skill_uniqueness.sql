alter table public.skill_forge_clusters
  add column if not exists revision integer not null default 0;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;

do $$
declare
  duplicate_count integer;
begin
  select count(*)
  into duplicate_count
  from (
    select workspace_id, lower(name) as canonical_name
    from public.skill_candidates
    where status = 'active'
    group by workspace_id, lower(name)
    having count(*) > 1
  ) duplicates;

  if duplicate_count = 0 then
    create unique index if not exists skill_candidates_active_workspace_name_unique_idx
      on public.skill_candidates(workspace_id, lower(name))
      where status = 'active';
  else
    raise notice 'Skipping skill_candidates active-name unique index: % duplicate workspace/name groups exist. Run mergeSkills cleanup, then re-attempt.', duplicate_count;
  end if;
end
$$;

do $$
declare
  duplicate_count integer;
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'skill_candidates'
      and column_name = 'canonical_key'
  ) then
    select count(*)
    into duplicate_count
    from (
      select workspace_id, lower(canonical_key) as canonical_key
      from public.skill_candidates
      where status = 'candidate'
        and canonical_key is not null
      group by workspace_id, lower(canonical_key)
      having count(*) > 1
    ) duplicates;

    if duplicate_count = 0 then
      create unique index if not exists skill_candidates_candidate_canonical_key_unique_idx
        on public.skill_candidates(workspace_id, lower(canonical_key))
        where status = 'candidate' and canonical_key is not null;
    else
      raise notice 'Skipping skill_candidates candidate canonical-key unique index: % duplicate workspace/canonical-key groups exist. Run mergeSkills cleanup, then re-attempt.', duplicate_count;
    end if;
  else
    raise notice 'Skipping skill_candidates candidate canonical-key unique index: canonical_key column is not present.';
  end if;
end
$$;
