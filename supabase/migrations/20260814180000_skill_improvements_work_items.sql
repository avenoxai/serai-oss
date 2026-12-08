-- DESIGN-V2 P1: make the existing skill_improvements inbox usable as a
-- reconciler work-item queue. Authored forward-only; application is operator-owned.

alter table public.skill_improvements
  add column if not exists kind text,
  add column if not exists owner_kind text,
  add column if not exists evidence_hash text,
  add column if not exists done_predicate jsonb,
  add column if not exists ttl_expires_at timestamptz,
  add column if not exists escalated_at timestamptz,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.skill_improvements
  add constraint skill_improvements_kind_check check (
    kind is null
    or kind in (
      'merge-authoring',
      'repair-authoring',
      'redescribe',
      're-embed',
      'archive',
      'restore',
      'eligibility-change',
      'promote-review',
      'ingest-bridge',
      'diagnose-derank'
    )
  ),
  add constraint skill_improvements_owner_kind_check check (
    owner_kind is null or owner_kind in ('hub-auto', 'delegate', 'human')
  ),
  add constraint skill_improvements_done_predicate_object check (
    done_predicate is null or jsonb_typeof(done_predicate) = 'object'
  ),
  add constraint skill_improvements_metadata_object check (
    jsonb_typeof(metadata) = 'object'
  );

-- One open legacy row or one open row per work-item kind for a targeted skill.
drop index if exists public.skill_improvements_open_skill_idx;

create unique index skill_improvements_open_skill_kind_idx
  on public.skill_improvements(workspace_id, skill_id, coalesce(kind, 'legacy'))
  where cluster_id is null
    and skill_id is not null
    and status in ('open', 'in-progress');

-- Preserve both existing subject shapes and admit only the intentionally targetless
-- ingest bridge work item. Other kinds still require a skill or Forge cluster target.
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
    or
    (
      cluster_id is null
      and skill_id is null
      and cluster_revision is null
      and recommended_action is null
      and kind = 'ingest-bridge'
    )
  );

create index if not exists skill_improvements_open_owner_idx
  on public.skill_improvements(workspace_id, owner_kind, status, updated_at desc);

create index if not exists skill_improvements_ttl_idx
  on public.skill_improvements(workspace_id, ttl_expires_at)
  where status in ('open', 'in-progress') and ttl_expires_at is not null;
