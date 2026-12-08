-- resource_share_grants is a polymorphic edge, so plain FK constraints cannot
-- express its target. Enforce the supported shareable target set in a trigger so
-- workspace writers cannot mint grants for nonexistent or foreign-workspace rows.

create or replace function public.assert_resource_share_grant_target()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_resource_uuid uuid;
  v_found boolean := false;
begin
  begin
    v_resource_uuid := new.resource_id::uuid;
  exception
    when invalid_text_representation then
      raise exception 'resource_share_grants target %.% must use a UUID resource_id', new.resource_kind, new.resource_id
        using errcode = '23503';
  end;

  case new.resource_kind
    when 'memory' then
      select exists (
        select 1 from public.memories target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'skill' then
      select exists (
        select 1 from public.skill_candidates target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) or exists (
        select 1 from public.skill_packages target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'receipt' then
      select exists (
        select 1 from public.tool_call_receipts target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'tool' then
      select exists (
        select 1 from public.tool_catalog_entries target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'context-source' then
      select exists (
        select 1 from public.context_sources target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'document' then
      select exists (
        select 1 from public.documents target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'fact' then
      select exists (
        select 1 from public.facts target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'integration' then
      select exists (
        select 1 from public.integration_connections target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    when 'mcp-connection' then
      select exists (
        select 1 from public.mcp_connections target
        where target.id = v_resource_uuid and target.workspace_id = new.workspace_id
      ) into v_found;
    else
      raise exception 'unsupported resource_share_grants target kind: %', new.resource_kind
        using errcode = '23503';
  end case;

  if not v_found then
    raise exception 'resource_share_grants target %.% does not exist in workspace %',
      new.resource_kind, new.resource_id, new.workspace_id
      using errcode = '23503';
  end if;

  return new;
end
$$;

drop trigger if exists resource_share_grants_target_validation on public.resource_share_grants;
create trigger resource_share_grants_target_validation
before insert or update of workspace_id, resource_kind, resource_id
on public.resource_share_grants
for each row
execute function public.assert_resource_share_grant_target();

revoke execute on function public.assert_resource_share_grant_target() from public, anon, authenticated;
