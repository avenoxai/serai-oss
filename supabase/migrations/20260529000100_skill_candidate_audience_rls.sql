-- Skill candidates can contain draft code, evidence, trigger reasons, and
-- embeddings. Default them to the owning seat and route every candidate-backed
-- read through the resource audience model instead of workspace membership.

create or replace function public.can_read_skill_resource(
  target_workspace_id uuid,
  target_skill_id text,
  target_project_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_admin_workspace(target_workspace_id)
    or (
      exists (
        select 1
        from public.resource_scope_bindings binding
        where binding.workspace_id = target_workspace_id
          and binding.resource_kind = 'skill'
          and binding.resource_id = target_skill_id
      )
      and public.can_read_resource(
        target_workspace_id,
        'skill',
        target_skill_id,
        target_project_id,
        'read'
      )
    )
$$;

create or replace function public.ensure_skill_candidate_resource_binding()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.resource_scope_bindings (
    workspace_id,
    resource_kind,
    resource_id,
    audience,
    seat_owner_id,
    project_id,
    created_by,
    created_at,
    updated_at
  )
  values (
    new.workspace_id,
    'skill',
    new.id::text,
    'seat-private',
    new.owner_id,
    new.project_id,
    new.owner_id,
    coalesce(new.created_at, now()),
    coalesce(new.updated_at, new.created_at, now())
  )
  on conflict (workspace_id, resource_kind, resource_id) do nothing;
  return new;
end
$$;

drop trigger if exists skill_candidate_resource_binding_insert on public.skill_candidates;
create trigger skill_candidate_resource_binding_insert
after insert on public.skill_candidates
for each row
execute function public.ensure_skill_candidate_resource_binding();

insert into public.resource_scope_bindings (
  workspace_id,
  resource_kind,
  resource_id,
  audience,
  seat_owner_id,
  project_id,
  created_by,
  created_at,
  updated_at
)
select
  candidate.workspace_id,
  'skill',
  candidate.id::text,
  'seat-private',
  candidate.owner_id,
  candidate.project_id,
  candidate.owner_id,
  candidate.created_at,
  candidate.updated_at
from public.skill_candidates candidate
where not exists (
  select 1
  from public.resource_scope_bindings binding
  where binding.workspace_id = candidate.workspace_id
    and binding.resource_kind = 'skill'
    and binding.resource_id = candidate.id::text
);

drop policy if exists "read skill candidates" on skill_candidates;
create policy "read skill candidates"
on skill_candidates
for select
using (public.can_read_skill_resource(workspace_id, id::text, project_id));

drop policy if exists "read skill usage records" on skill_usage_records;
create policy "read skill usage records"
on skill_usage_records
for select
using (public.can_read_skill_resource(workspace_id, skill_id::text, project_id));

drop policy if exists "read skill forge reviews" on skill_forge_reviews;
create policy "read skill forge reviews"
on skill_forge_reviews
for select
using (
  (candidate_id is not null and public.can_read_skill_resource(workspace_id, candidate_id::text, project_id))
  or (target_skill_id is not null and public.can_read_skill_resource(workspace_id, target_skill_id::text, project_id))
  or (candidate_id is null and target_skill_id is null and (owner_id = auth.uid() or public.can_admin_workspace(workspace_id)))
);

drop policy if exists "read skill support files" on skill_support_files;
create policy "read skill support files"
on skill_support_files
for select
using (
  (candidate_id is not null and public.can_read_skill_resource(workspace_id, candidate_id::text, project_id))
  or (package_id is not null and public.can_read_skill_resource(workspace_id, package_id::text, project_id))
);

drop policy if exists "read skill forge feedback" on skill_forge_feedback;
create policy "read skill forge feedback"
on skill_forge_feedback
for select
using (
  candidate_id is null
    and public.can_read_workspace(workspace_id)
  or candidate_id is not null
    and public.can_read_skill_resource(workspace_id, candidate_id::text, project_id)
);
