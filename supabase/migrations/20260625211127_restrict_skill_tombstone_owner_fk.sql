-- Skill tombstones are WORM rows, so their owner auth FK should reject user
-- deletion explicitly instead of relying on a cascading delete that the WORM
-- delete trigger later aborts. Keep this aligned with the append-only receipt,
-- event, handoff, version-ledger, and checkpoint tables.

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

select public.restrict_append_only_owner_fk('public.skill_tombstones'::regclass);

alter table public.skill_tombstones validate constraint skill_tombstones_owner_id_auth_users_fk;

drop function public.restrict_append_only_owner_fk(regclass);
