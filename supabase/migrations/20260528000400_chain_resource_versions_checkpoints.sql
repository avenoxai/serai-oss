alter table public.resource_versions
  add column if not exists previous_content_hash text;

alter table public.checkpoints
  add column if not exists previous_checkpoint_hash text;

do $$
declare
  fk record;
begin
  for fk in
    select constraint_name
    from information_schema.key_column_usage
    where table_schema = 'public'
      and table_name = 'resource_versions'
      and column_name = 'parent_version_id'
  loop
    execute format('alter table public.resource_versions drop constraint if exists %I', fk.constraint_name);
  end loop;

  alter table public.resource_versions
    add constraint resource_versions_parent_version_id_fkey
    foreign key (parent_version_id)
    references public.resource_versions(id)
    on delete restrict
    not valid;
end;
$$;

create or replace function public.assert_resource_version_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_parent_id uuid;
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    raise exception 'resource_versions chain columns are append-only'
      using errcode = '23514';
  end if;

  if new.version = 1 then
    if new.parent_version_id is not null or new.previous_content_hash is not null then
      raise exception 'first resource version must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  select prior.id, prior.content_hash
    into expected_parent_id, expected_previous_hash
  from public.resource_versions prior
  where prior.workspace_id = new.workspace_id
    and prior.resource_kind = new.resource_kind
    and prior.resource_id = new.resource_id
    and prior.version = new.version - 1
  for share;

  if expected_parent_id is null then
    raise exception 'resource version predecessor is missing for version %', new.version
      using errcode = '23514';
  end if;

  if new.parent_version_id is null or new.parent_version_id <> expected_parent_id then
    raise exception 'resource version parent does not match the immediate predecessor'
      using errcode = '23514';
  end if;

  if new.previous_content_hash is null or new.previous_content_hash <> expected_previous_hash then
    raise exception 'resource version predecessor content hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists resource_versions_chain_guard on public.resource_versions;

create trigger resource_versions_chain_guard
before insert or update of workspace_id, resource_kind, resource_id, version, parent_version_id, content_hash, previous_content_hash
on public.resource_versions
for each row
execute function public.assert_resource_version_chain();

create or replace function public.assert_checkpoint_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  expected_previous_hash text;
begin
  if tg_op = 'UPDATE' then
    raise exception 'checkpoints chain columns are append-only'
      using errcode = '23514';
  end if;

  select prior.checkpoint_hash
    into expected_previous_hash
  from public.checkpoints prior
  where prior.workspace_id = new.workspace_id
    and (
      (new.project_id is null and prior.project_id is null)
      or (new.project_id is not null and (prior.project_id is null or prior.project_id = new.project_id))
    )
  order by prior.created_at desc, prior.id desc
  limit 1
  for share;

  if expected_previous_hash is null then
    if new.previous_checkpoint_hash is not null then
      raise exception 'first checkpoint in scope must not declare a predecessor'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.previous_checkpoint_hash is null or new.previous_checkpoint_hash <> expected_previous_hash then
    raise exception 'checkpoint predecessor hash mismatch'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists checkpoints_chain_guard on public.checkpoints;

create trigger checkpoints_chain_guard
before insert or update of workspace_id, project_id, checkpoint_hash, previous_checkpoint_hash, created_at
on public.checkpoints
for each row
execute function public.assert_checkpoint_chain();
