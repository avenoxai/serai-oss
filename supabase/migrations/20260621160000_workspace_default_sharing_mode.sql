alter table public.workspaces
  add column if not exists default_sharing_mode text not null default 'private';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.workspaces'::regclass
      and conname = 'workspaces_default_sharing_mode_check'
  ) then
    alter table public.workspaces
      add constraint workspaces_default_sharing_mode_check
      check (default_sharing_mode in ('private', 'crew', 'project', 'workspace'));
  end if;
end $$;
