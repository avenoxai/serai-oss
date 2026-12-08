revoke all on table public.encrypted_payloads from public, anon, authenticated;
revoke all on table public.encryption_key_records from public, anon, authenticated;

grant select, insert, update, delete on table public.encrypted_payloads to service_role;
grant select, insert, update, delete on table public.encryption_key_records to service_role;

drop policy if exists "read encrypted payload metadata" on public.encrypted_payloads;
drop policy if exists "write encrypted payloads" on public.encrypted_payloads;

create policy "admin read encrypted payload rows"
  on public.encrypted_payloads
  for select
  to authenticated
  using (public.can_admin_workspace(workspace_id));

create policy "admin write encrypted payload rows"
  on public.encrypted_payloads
  for all
  to authenticated
  using (public.can_admin_workspace(workspace_id))
  with check (public.can_admin_workspace(workspace_id));

create or replace function public.list_encryption_key_metadata(
  p_workspace_id uuid,
  p_project_id uuid default null
)
returns table (
  id uuid,
  scope public.resource_scope,
  project_id uuid,
  key_scope public.encryption_key_scope,
  provider public.encryption_provider,
  status public.encryption_status,
  version integer,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    key_row.id,
    key_row.scope,
    key_row.project_id,
    key_row.key_scope,
    key_row.provider,
    key_row.status,
    key_row.version,
    key_row.created_at
  from public.encryption_key_records key_row
  where key_row.workspace_id = p_workspace_id
    and public.can_admin_workspace(p_workspace_id)
    and (
      p_project_id is null
      or key_row.scope = 'global'::public.resource_scope
      or key_row.project_id = p_project_id
    )
  order by key_row.created_at;
$$;

revoke execute on function public.list_encryption_key_metadata(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_encryption_key_metadata(uuid, uuid) to authenticated, service_role;
