-- SER-C5: make the version ledger WORM at the database boundary.
--
-- 20260528000400 added predecessor hashes and chain guards, but those triggers only
-- fired for selected chain columns and did not cover DELETE/TRUNCATE or
-- checkpoint_items. A writer could still rewrite payload columns such as snapshot,
-- status, source_receipt_ids, or change_summary without tripping the chain guard.
--
-- The only sanctioned UPDATE shape is claim_agent re-home from the provisional
-- holding pen into the target workspace. It may change workspace_id/project_id and,
-- where present, owner_id. Every other column is byte-for-byte protected by the
-- jsonb comparison below, so future columns are protected by default.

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
    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
    then
      return new;
    end if;
    raise exception 'resource_versions rows are append-only (only ownership re-home may update)'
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
    if (to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')
    then
      return new;
    end if;
    raise exception 'checkpoints rows are append-only (only ownership re-home may update)'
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

create or replace function public.assert_checkpoint_item_worm()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'workspace_id' - 'project_id')
       = (to_jsonb(old) - 'workspace_id' - 'project_id')
    then
      return new;
    end if;
    raise exception 'checkpoint_items rows are append-only (only scope re-home may update)'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create or replace function public.reject_version_ledger_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_setting('serai.allow_version_ledger_delete', true) = 'on'
     or current_setting('serai.allow_receipt_delete', true) = 'on'
  then
    if tg_op = 'TRUNCATE' then
      return null;
    end if;
    return old;
  end if;

  raise exception 'version ledger rows are append-only and cannot be deleted or truncated'
    using errcode = '23514';
end;
$$;

revoke execute on function public.assert_resource_version_chain() from public, anon, authenticated;
revoke execute on function public.assert_checkpoint_chain() from public, anon, authenticated;
revoke execute on function public.assert_checkpoint_item_worm() from public, anon, authenticated;
revoke execute on function public.reject_version_ledger_delete() from public, anon, authenticated;

drop trigger if exists resource_versions_chain_guard on public.resource_versions;
create trigger resource_versions_chain_guard
before insert or update
on public.resource_versions
for each row
execute function public.assert_resource_version_chain();

drop trigger if exists checkpoints_chain_guard on public.checkpoints;
create trigger checkpoints_chain_guard
before insert or update
on public.checkpoints
for each row
execute function public.assert_checkpoint_chain();

drop trigger if exists checkpoint_items_worm_guard on public.checkpoint_items;
create trigger checkpoint_items_worm_guard
before update
on public.checkpoint_items
for each row
execute function public.assert_checkpoint_item_worm();

drop trigger if exists resource_versions_delete_guard on public.resource_versions;
create trigger resource_versions_delete_guard
before delete
on public.resource_versions
for each row
execute function public.reject_version_ledger_delete();

drop trigger if exists checkpoints_delete_guard on public.checkpoints;
create trigger checkpoints_delete_guard
before delete
on public.checkpoints
for each row
execute function public.reject_version_ledger_delete();

drop trigger if exists checkpoint_items_delete_guard on public.checkpoint_items;
create trigger checkpoint_items_delete_guard
before delete
on public.checkpoint_items
for each row
execute function public.reject_version_ledger_delete();

drop trigger if exists resource_versions_truncate_guard on public.resource_versions;
create trigger resource_versions_truncate_guard
before truncate
on public.resource_versions
for each statement
execute function public.reject_version_ledger_delete();

drop trigger if exists checkpoints_truncate_guard on public.checkpoints;
create trigger checkpoints_truncate_guard
before truncate
on public.checkpoints
for each statement
execute function public.reject_version_ledger_delete();

drop trigger if exists checkpoint_items_truncate_guard on public.checkpoint_items;
create trigger checkpoint_items_truncate_guard
before truncate
on public.checkpoint_items
for each statement
execute function public.reject_version_ledger_delete();
