-- Project durable Skill Forge discoveries into the existing improvement inbox without
-- manufacturing a skill_candidates row for targetless proposals.

alter table public.skill_improvements
  alter column skill_id drop not null,
  add column if not exists cluster_id uuid references public.skill_forge_clusters(id) on delete cascade,
  add column if not exists cluster_revision integer,
  add column if not exists recommended_action skill_forge_action;

alter table public.skill_improvements
  drop constraint if exists skill_improvements_subject_check;

alter table public.skill_improvements
  add constraint skill_improvements_subject_check check (
    (
      cluster_id is null
      and skill_id is not null
      and cluster_revision is null
      and recommended_action is null
    )
    or
    (
      cluster_id is not null
      and cluster_revision is not null
      and cluster_revision >= 0
      and recommended_action is not null
    )
  );

drop index if exists public.skill_improvements_open_skill_idx;

create unique index skill_improvements_open_skill_idx
  on public.skill_improvements(workspace_id, skill_id)
  where cluster_id is null and status in ('open', 'in-progress');

create unique index skill_improvements_open_cluster_idx
  on public.skill_improvements(workspace_id, cluster_id)
  where cluster_id is not null and status in ('open', 'in-progress');
