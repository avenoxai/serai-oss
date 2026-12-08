-- Production data lifecycle M3: creation-time expiry for bounded encrypted payloads.
-- Credential source truth is intentionally retained until explicit rotation/deletion.

alter table public.encrypted_payloads
  add column if not exists expires_at timestamptz;

update public.encrypted_payloads
set expires_at = case
  when resource_type = 'workspace-secret' then null
  when sensitivity in ('secret', 'sensitive') then created_at + interval '7 days'
  else created_at + interval '30 days'
end
where expires_at is null
  and resource_type <> 'workspace-secret';

alter table public.encrypted_payloads
  drop constraint if exists encrypted_payloads_expiry_after_creation_check;

alter table public.encrypted_payloads
  add constraint encrypted_payloads_expiry_after_creation_check
  check (expires_at is null or expires_at > created_at);

create index if not exists encrypted_payloads_workspace_expiry_idx
  on public.encrypted_payloads(workspace_id, expires_at)
  where expires_at is not null;

comment on column public.encrypted_payloads.expires_at is
  'Creation-time encrypted payload lifecycle boundary. Null is reserved for explicitly retained source truth such as workspace credentials.';
