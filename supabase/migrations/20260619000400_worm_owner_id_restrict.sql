-- P2 (schema review 2026-06-18): make the two WORM version-ledger tables consistent
-- with their audit siblings.
--
-- resource_versions and checkpoints both carry the full append-only guard set (chain +
-- delete + truncate), yet their owner_id -> auth.users FK is still ON DELETE CASCADE,
-- while all 8 tables enrolled by restrict_append_only_owner_fk() (20260528000200) are
-- RESTRICT. With CASCADE, deleting an auth user CASCADEs into the ledger and then aborts
-- on the delete guard -- the two mechanisms disagree. RESTRICT makes the refusal explicit
-- and uniform. Verified live: 0 orphan owner_id rows on both, so VALIDATE is safe.
-- Reuses the same generic helper as the original append-only owner pass.

create or replace function public.restrict_append_only_owner_fk(target_table regclass)
returns void
language plpgsql
set search_path = public
as $$
declare
  existing_constraint record;
  owner_constraint text := replace(target_table::text, '.', '_') || '_owner_id_auth_users_fk';
  owner_column_exists boolean;
begin
  select exists (
    select 1
    from pg_attribute
    where attrelid = target_table
      and attname = 'owner_id'
      and not attisdropped
  )
  into owner_column_exists;

  if not owner_column_exists then
    return;
  end if;

  for existing_constraint in
    select c.conname
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid
     and a.attnum = c.conkey[1]
    where c.conrelid = target_table
      and c.contype = 'f'
      and c.confrelid = 'auth.users'::regclass
      and cardinality(c.conkey) = 1
      and a.attname = 'owner_id'
  loop
    execute format('alter table %s drop constraint %I', target_table, existing_constraint.conname);
  end loop;

  execute format(
    'alter table %s add constraint %I foreign key (owner_id) references auth.users(id) on delete restrict not valid',
    target_table,
    owner_constraint
  );
end;
$$;

select public.restrict_append_only_owner_fk('public.resource_versions'::regclass);
select public.restrict_append_only_owner_fk('public.checkpoints'::regclass);

-- 0 orphans live -> validate immediately so the constraint is fully enforced, not just NOT VALID.
alter table public.resource_versions validate constraint resource_versions_owner_id_auth_users_fk;
alter table public.checkpoints validate constraint checkpoints_owner_id_auth_users_fk;

drop function public.restrict_append_only_owner_fk(regclass);
