-- C3 (issue-23 wave C): stop exposing the RLS authorization helpers as public RPCs.
--
-- PostgREST serves every function in its configured exposed schemas. This project exposes
-- `public,graphql_public` (Management API GET /v1/projects/<ref>/postgrest, verified
-- 2026-08-25), and `alter default privileges in schema public ... grant execute on functions
-- to anon, authenticated, service_role` is live for both postgres and supabase_admin — so every
-- helper created in public is auto-granted to authenticated and becomes a callable
-- POST /rest/v1/rpc/<name>. Eight SECURITY DEFINER RLS helpers were reachable that way, letting
-- any logged-in user probe workspace membership for arbitrary UUIDs.
--
-- The fix is exposure control, NOT permission removal. These helpers are evaluated inside RLS
-- policy predicates as the querying role, and three SECURITY INVOKER RPCs
-- (`*_with_receipt`) call can_admin_workspace directly from their own bodies, where EXECUTE is
-- checked at parse time. Revoking EXECUTE from `authenticated` would break workspace member
-- management outright. Instead the helpers move to a schema PostgREST does not expose, keeping
-- SECURITY DEFINER, the pinned search_path, and every existing EXECUTE grant intact.
--
-- RLS policies reference functions by OID (pg_depend: 213/102/44/15/13/6/1 policy dependencies
-- across the helpers), so `alter function ... set schema` re-points all 158 policy references
-- atomically without touching a single policy. Function BODIES, by contrast, resolve names at
-- execution time through each function's own pinned search_path, so every body that names a
-- moved sibling is re-created with an authz-qualified reference below.

create schema if not exists authz;
comment on schema authz is 'Non-PostgREST-exposed home for SECURITY DEFINER RLS authorization helpers. Never add this schema to the PostgREST db_schema list.';
revoke all on schema authz from public;
grant usage on schema authz to anon, authenticated, service_role;

-- 1. Move the helpers out of the exposed schema. Every policy reference travels by OID,
--    so none of the 158 policy predicates is rewritten or momentarily dropped.
alter function public.has_workspace_role(uuid, public.seat_role) set schema authz;
alter function public.can_admin_workspace(uuid) set schema authz;
alter function public.can_read_workspace(uuid) set schema authz;
alter function public.can_write_workspace(uuid) set schema authz;
alter function public.can_read_resource(uuid, text, text, uuid, text) set schema authz;
alter function public.can_mutate_resource(uuid, text, text, uuid) set schema authz;
alter function public.can_read_resource_version(uuid, text, uuid, uuid) set schema authz;
alter function public.can_read_skill_resource(uuid, text, uuid) set schema authz;

-- 2. Re-point every body reference at authz. Bodies resolve names at execution time through
--    the function's own pinned search_path, so an unqualified or public-qualified sibling call
--    would raise "function does not exist" the first time a session evaluated it.
do $migration$
begin
  execute $definition$
create or replace function authz.can_admin_workspace(target_workspace_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select authz.has_workspace_role(target_workspace_id, 'admin')
$function$

$definition$;

  execute $definition$
create or replace function authz.can_read_workspace(target_workspace_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select authz.has_workspace_role(target_workspace_id, 'viewer')
$function$

$definition$;

  execute $definition$
create or replace function authz.can_write_workspace(target_workspace_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select authz.has_workspace_role(target_workspace_id, 'editor')
$function$

$definition$;

  execute $definition$
create or replace function authz.can_read_resource(target_workspace_id uuid, target_resource_kind text, target_resource_id text, target_project_id uuid default null::uuid, required_permission text default 'read'::text)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  with marking as (
    select
      binding.workspace_id,
      binding.resource_kind,
      binding.resource_id,
      binding.audience,
      binding.max_audience,
      binding.seat_owner_id,
      binding.crew_id,
      binding.project_id
    from public.resource_scope_bindings binding
    where binding.workspace_id = target_workspace_id
      and binding.resource_kind = target_resource_kind
      and binding.resource_id = target_resource_id
    union all
    select
      target_workspace_id,
      target_resource_kind,
      target_resource_id,
      case when target_project_id is null then 'workspace-shared' else 'project-shared' end,
      null::text,
      null::uuid,
      null::uuid,
      target_project_id
    where not exists (
      select 1
      from public.resource_scope_bindings existing
      where existing.workspace_id = target_workspace_id
        and existing.resource_kind = target_resource_kind
        and existing.resource_id = target_resource_id
    )
    limit 1
  )
  select exists (
      select 1
      from public.workspaces workspace_row
      where workspace_row.id = target_workspace_id
        and workspace_row.owner_id = auth.uid()
        and required_permission <> 'raw-io'
    )
    or exists (
      select 1
      from marking
      where (marking.max_audience is null or marking.max_audience = 'workspace-shared')
        and authz.can_admin_workspace(target_workspace_id)
    )
    or exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.workspace_id = target_workspace_id
        and grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
        and not exists (
          select 1
          from marking
          where marking.max_audience is not null
        )
        and authz.can_read_workspace(grant_row.grantee_workspace_id)
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
        and public.share_permission_covers(grant_row.permission, required_permission)
    )
    or exists (
      select 1
      from marking
      where marking.workspace_id = target_workspace_id
        and (
          (
            marking.seat_owner_id is not null
            and marking.seat_owner_id = auth.uid()
            and authz.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'workspace-shared'
            and (marking.max_audience is null or marking.max_audience = 'workspace-shared')
            and authz.can_read_workspace(target_workspace_id)
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'project-shared'
            and marking.project_id is not null
            and authz.can_read_workspace(target_workspace_id)
            and current_setting('serai.viewer_project_id', true) = marking.project_id::text
          )
          or (
            required_permission <> 'raw-io'
            and marking.audience = 'seat-crew'
            and exists (
              select 1
              from public.resource_crew_members member
              where member.workspace_id = target_workspace_id
                and member.crew_id = marking.crew_id
                and member.owner_id = auth.uid()
            )
          )
        )
    )
$function$

$definition$;

  execute $definition$
create or replace function authz.can_mutate_resource(target_workspace_id uuid, target_resource_kind text, target_resource_id text, target_project_id uuid default null::uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select exists (
      select 1
      from public.workspaces workspace_row
      where workspace_row.id = target_workspace_id
        and workspace_row.owner_id = auth.uid()
    )
    or (
      authz.can_admin_workspace(target_workspace_id)
      and not exists (
        select 1
        from public.resource_scope_bindings binding
        where binding.workspace_id = target_workspace_id
          and binding.resource_kind = target_resource_kind
          and binding.resource_id = target_resource_id
          and binding.max_audience is not null
          and binding.max_audience <> 'workspace-shared'
      )
    )
    or exists (
      select 1
      from public.resource_scope_bindings binding
      where binding.workspace_id = target_workspace_id
        and binding.resource_kind = target_resource_kind
        and binding.resource_id = target_resource_id
        and binding.seat_owner_id = auth.uid()
        and authz.can_read_workspace(target_workspace_id)
    )
    or exists (
      select 1
      from public.resource_share_grants grant_row
      where grant_row.workspace_id = target_workspace_id
        and grant_row.resource_kind = target_resource_kind
        and grant_row.resource_id = target_resource_id
        and grant_row.status = 'active'
        and grant_row.revoked_at is null
        and grant_row.expires_at > now()
        and not exists (
          select 1
          from public.resource_scope_bindings binding
          where binding.workspace_id = target_workspace_id
            and binding.resource_kind = target_resource_kind
            and binding.resource_id = target_resource_id
            and binding.max_audience is not null
        )
        and authz.can_read_workspace(grant_row.grantee_workspace_id)
        and (grant_row.grantee_owner_id is null or grant_row.grantee_owner_id = auth.uid())
        and public.share_permission_covers(grant_row.permission, 'write')
    )
$function$

$definition$;

  execute $definition$
create or replace function authz.can_read_resource_version(target_workspace_id uuid, target_resource_kind text, target_resource_id uuid, target_project_id uuid default null::uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select case
    when target_resource_kind in (
      'memory',
      'fact',
      'skill',
      'context-source',
      'mcp-connection',
      'integration',
      'tool',
      'document'
    )
      then authz.can_read_resource(
        target_workspace_id,
        target_resource_kind,
        target_resource_id::text,
        target_project_id,
        'read'
      )
    else authz.can_admin_workspace(target_workspace_id)
  end
$function$

$definition$;

  execute $definition$
create or replace function authz.can_read_skill_resource(target_workspace_id uuid, target_skill_id text, target_project_id uuid default null::uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select authz.can_read_resource(
    target_workspace_id,
    'skill',
    target_skill_id,
    target_project_id,
    'read'
  )
$function$

$definition$;

  execute $definition$
create or replace function public.change_workspace_member_role_with_receipt(target_workspace_id uuid, target_project_id uuid default null::uuid, target_member_id uuid default null::uuid, target_role seat_role default 'viewer'::seat_role)
 returns table(member jsonb, receipt jsonb)
 language plpgsql
 set search_path to 'public', 'extensions'
as $function$
declare
  requesting_user uuid := auth.uid();
  receipt_actor_id uuid;
  member_row workspace_members%rowtype;
begin
  if requesting_user is null then
    raise exception 'Authentication is required.';
  end if;
  if target_member_id is null then
    raise exception 'memberId is required.';
  end if;
  if not authz.can_admin_workspace(target_workspace_id) then
    raise exception 'Changing workspace member roles requires admin access.';
  end if;
  if target_role = 'owner' then
    raise exception 'Workspace ownership is controlled by workspaces.owner_id.';
  end if;
  if exists (
    select 1
    from workspace_members wm
    join workspaces w on w.id = wm.workspace_id
    where wm.id = target_member_id
      and wm.workspace_id = target_workspace_id
      and wm.user_id = w.owner_id
  ) then
    raise exception 'Changing workspace member roles cannot alter the workspace owner seat.';
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, requesting_user);

  update workspace_members
  set role = target_role,
      updated_at = now()
  where id = target_member_id
    and workspace_id = target_workspace_id
  returning * into member_row;

  if member_row.id is null then
    raise exception 'Workspace member not found.';
  end if;

  member := to_jsonb(member_row);
  receipt := insert_member_lifecycle_receipt(
    target_workspace_id,
    target_project_id,
    receipt_actor_id,
    requesting_user,
    'hub_change_member_role',
    jsonb_build_object('workspaceId', target_workspace_id, 'projectId', target_project_id, 'memberId', target_member_id, 'role', target_role),
    member
  );
  return next;
end $function$

$definition$;

  execute $definition$
create or replace function public.disable_workspace_member_with_receipt(target_workspace_id uuid, target_project_id uuid default null::uuid, target_member_id uuid default null::uuid, target_reason text default null::text)
 returns table(member jsonb, receipt jsonb)
 language plpgsql
 set search_path to 'public', 'extensions'
as $function$
declare
  requesting_user uuid := auth.uid();
  receipt_actor_id uuid;
  member_row workspace_members%rowtype;
begin
  if requesting_user is null then
    raise exception 'Authentication is required.';
  end if;
  if target_member_id is null then
    raise exception 'memberId is required.';
  end if;
  if not authz.can_admin_workspace(target_workspace_id) then
    raise exception 'Disabling workspace members requires admin access.';
  end if;
  if exists (
    select 1
    from workspace_members wm
    join workspaces w on w.id = wm.workspace_id
    where wm.id = target_member_id
      and wm.workspace_id = target_workspace_id
      and wm.user_id = w.owner_id
  ) then
    raise exception 'Disabling workspace members cannot disable the workspace owner seat.';
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, requesting_user);

  update workspace_members
  set status = 'disabled',
      disabled_at = now(),
      updated_at = now()
  where id = target_member_id
    and workspace_id = target_workspace_id
  returning * into member_row;

  if member_row.id is null then
    raise exception 'Workspace member not found.';
  end if;

  member := to_jsonb(member_row);
  receipt := insert_member_lifecycle_receipt(
    target_workspace_id,
    target_project_id,
    receipt_actor_id,
    requesting_user,
    'hub_disable_member',
    jsonb_build_object('workspaceId', target_workspace_id, 'projectId', target_project_id, 'memberId', target_member_id, 'reason', target_reason),
    member
  );
  return next;
end $function$

$definition$;

  execute $definition$
create or replace function public.invite_workspace_member_with_receipt(target_workspace_id uuid, target_project_id uuid default null::uuid, target_user_id uuid default null::uuid, target_invite_email text default null::text, target_role seat_role default 'viewer'::seat_role, target_seat_template_key text default null::text)
 returns table(member jsonb, receipt jsonb)
 language plpgsql
 set search_path to 'public', 'extensions'
as $function$
declare
  requesting_user uuid := auth.uid();
  normalized_email text := nullif(lower(btrim(target_invite_email)), '');
  normalized_template_key text := nullif(btrim(target_seat_template_key), '');
  template_row seat_templates%rowtype;
  effective_role seat_role := target_role;
  receipt_actor_id uuid;
  member_row workspace_members%rowtype;
  input_payload jsonb;
begin
  if requesting_user is null then
    raise exception 'Authentication is required.';
  end if;
  if not authz.can_admin_workspace(target_workspace_id) then
    raise exception 'Inviting workspace members requires admin access.';
  end if;
  if target_role = 'owner' then
    raise exception 'Workspace ownership is controlled by workspaces.owner_id.';
  end if;
  if target_user_id is null and normalized_email is null then
    raise exception 'userId or inviteEmail is required.';
  end if;

  if normalized_template_key is not null then
    select * into template_row
    from seat_templates
    where workspace_id = target_workspace_id
      and key = normalized_template_key
      and status = 'active'
    limit 1;
    if template_row.id is not null
       and seat_role_rank(effective_role) > seat_role_rank(template_row.base_role) then
      effective_role := template_row.base_role;
    end if;
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, requesting_user);

  insert into workspace_members (
    workspace_id, user_id, invite_email, role, status, invited_by,
    seat_template_key, seat_template_id
  )
  values (
    target_workspace_id, target_user_id, normalized_email, effective_role, 'invited', requesting_user,
    normalized_template_key, template_row.id
  )
  returning * into member_row;

  input_payload := jsonb_build_object(
    'workspaceId', target_workspace_id,
    'projectId', target_project_id,
    'userId', target_user_id,
    'inviteEmail', normalized_email,
    'role', effective_role,
    'seatTemplateKey', normalized_template_key,
    'seatTemplateId', template_row.id,
    'invitedBy', requesting_user
  );

  member := to_jsonb(member_row);
  receipt := insert_member_lifecycle_receipt(
    target_workspace_id,
    target_project_id,
    receipt_actor_id,
    requesting_user,
    'hub_invite_member',
    input_payload,
    member
  );
  return next;
end $function$

$definition$;

  execute $definition$
create or replace function public.insert_owner_api_key_receipt(target_workspace_id uuid, target_project_id uuid, target_owner_id uuid, target_key_id uuid, target_tool_name text, target_input jsonb, target_output jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  receipt_actor_id uuid;
  receipt_row tool_call_receipts%rowtype;
  input_hash text := hash_member_lifecycle_payload(coalesce(target_input, '{}'::jsonb));
  output_hash text := hash_member_lifecycle_payload(coalesce(target_output, '{}'::jsonb));
  previous_hash text;
  previous_sequence integer;
  next_sequence integer;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  if auth.uid() <> target_owner_id then
    raise exception 'owner scope mismatch' using errcode = '42501';
  end if;

  if not authz.can_write_workspace(target_workspace_id) then
    raise exception 'write authority required for target workspace' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.owner_api_keys owner_key
    where owner_key.id = target_key_id
      and owner_key.owner_id = target_owner_id
      and owner_key.revoked_at is null
      and (owner_key.expires_at is null or owner_key.expires_at > now())
  ) then
    raise exception 'owner API key is not active for target owner' using errcode = '42501';
  end if;

  if target_tool_name = any (array[
    'owner_api_create_project',
    'owner_api_rename_project',
    'owner_api_install_agent_template'
  ]::text[]) and target_project_id is null then
    raise exception 'project scope required for target tool' using errcode = '42501';
  end if;

  if target_project_id is not null and not exists (
    select 1
    from public.projects project_row
    where project_row.id = target_project_id
      and project_row.workspace_id = target_workspace_id
  ) then
    raise exception 'project does not belong to workspace' using errcode = '42501';
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, target_owner_id);

  perform pg_advisory_xact_lock(
    hashtext(target_workspace_id::text || ':' || coalesce(target_project_id::text, 'global')),
    hashtext(receipt_actor_id::text || ':sessionless')
  );

  select prior.receipt_hash, prior.sequence
    into previous_hash, previous_sequence
  from tool_call_receipts prior
  where prior.workspace_id = target_workspace_id
    and coalesce(prior.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = coalesce(target_project_id, '00000000-0000-0000-0000-000000000000'::uuid)
    and prior.actor_id = receipt_actor_id
    and prior.session_id is null
    and prior.sequence is not null
  order by prior.sequence desc
  limit 1
  for update;

  next_sequence := coalesce(previous_sequence, 0) + 1;

  insert into tool_call_receipts (
    workspace_id,
    project_id,
    owner_id,
    scope,
    actor_id,
    tool_name,
    risk,
    input_hash,
    output_hash,
    status,
    previous_receipt_hash,
    receipt_hash,
    sequence,
    metadata,
    completed_at
  )
  values (
    target_workspace_id,
    target_project_id,
    target_owner_id,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    receipt_actor_id,
    target_tool_name,
    'write',
    input_hash,
    output_hash,
    'executed',
    previous_hash,
    hash_member_lifecycle_payload(jsonb_build_object(
      'workspaceId', target_workspace_id,
      'projectId', target_project_id,
      'actorId', receipt_actor_id,
      'toolName', target_tool_name,
      'risk', 'write',
      'inputHash', input_hash,
      'outputHash', output_hash,
      'status', 'executed',
      'previousReceiptHash', previous_hash,
      'sequence', next_sequence,
      'ownerApiKeyId', target_key_id
    )),
    next_sequence,
    jsonb_build_object(
      'source', 'owner-api-key',
      'ownerApiKeyId', target_key_id,
      'ownerId', target_owner_id
    ),
    now()
  )
  returning * into receipt_row;

  return to_jsonb(receipt_row);
end $function$

$definition$;

  execute $definition$
create or replace function public.list_encryption_key_metadata(p_workspace_id uuid, p_project_id uuid default null::uuid)
 returns table(id uuid, scope resource_scope, project_id uuid, key_scope encryption_key_scope, provider encryption_provider, status encryption_status, version integer, created_at timestamp with time zone)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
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
    and authz.can_admin_workspace(p_workspace_id)
    and (
      p_project_id is null
      or key_row.scope = 'global'::public.resource_scope
      or key_row.project_id = p_project_id
    )
  order by key_row.created_at;
$function$

$definition$;

end;
$migration$;

-- 3. Pin the ACL. `set schema` carries proacl, but state it so a future default-privilege
--    change or manual grant cannot silently widen these. authenticated KEEPS execute: the
--    policy predicates and the SECURITY INVOKER *_with_receipt RPCs both need it.
revoke execute on function authz.has_workspace_role(uuid, public.seat_role) from public, anon;
grant execute on function authz.has_workspace_role(uuid, public.seat_role) to authenticated, service_role;
revoke execute on function authz.can_admin_workspace(uuid) from public, anon;
grant execute on function authz.can_admin_workspace(uuid) to authenticated, service_role;
revoke execute on function authz.can_read_workspace(uuid) from public, anon;
grant execute on function authz.can_read_workspace(uuid) to authenticated, service_role;
revoke execute on function authz.can_write_workspace(uuid) from public, anon;
grant execute on function authz.can_write_workspace(uuid) to authenticated, service_role;
revoke execute on function authz.can_read_resource(uuid, text, text, uuid, text) from public, anon;
grant execute on function authz.can_read_resource(uuid, text, text, uuid, text) to authenticated, service_role;
revoke execute on function authz.can_mutate_resource(uuid, text, text, uuid) from public, anon;
grant execute on function authz.can_mutate_resource(uuid, text, text, uuid) to authenticated, service_role;
revoke execute on function authz.can_read_resource_version(uuid, text, uuid, uuid) from public, anon;
grant execute on function authz.can_read_resource_version(uuid, text, uuid, uuid) to authenticated, service_role;
revoke execute on function authz.can_read_skill_resource(uuid, text, uuid) from public, anon;
grant execute on function authz.can_read_skill_resource(uuid, text, uuid) to authenticated, service_role;

-- 3b. The two SECURITY DEFINER public RPCs re-created above keep the ACL they already had
--     (create or replace preserves proacl); restate it so the definer-execute lock still
--     trails their latest definition.
revoke execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb) from public, anon;
grant execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb) to authenticated, service_role;
revoke execute on function public.list_encryption_key_metadata(uuid, uuid) from public, anon;
grant execute on function public.list_encryption_key_metadata(uuid, uuid) to authenticated, service_role;

-- 4. Fail closed. If any helper is still reachable from an exposed schema, or lost the
--    execute grant the policy predicates depend on, abort the migration rather than ship a
--    database whose RLS silently stops constraining reads.
do $migration$
declare
  v_exposed text;
  v_ungranted text;
  v_missing text;
begin
  select pg_catalog.string_agg(n.nspname || '.' || p.proname, ', ')
    into v_exposed
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'graphql_public')
     and p.proname in ('has_workspace_role', 'can_admin_workspace', 'can_read_workspace', 'can_write_workspace', 'can_read_resource', 'can_mutate_resource', 'can_read_resource_version', 'can_read_skill_resource');
  if v_exposed is not null then
    raise exception 'authz helper is still reachable through a PostgREST-exposed schema: %', v_exposed
      using errcode = '42501';
  end if;

  select pg_catalog.string_agg(p.proname, ', ')
    into v_ungranted
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'authz'
     and not (
       pg_catalog.has_function_privilege('authenticated', p.oid, 'execute')
       and pg_catalog.has_function_privilege('service_role', p.oid, 'execute')
       and p.prosecdef
       and p.proconfig is not null
     );
  if v_ungranted is not null then
    raise exception 'authz helper lost definer/search_path/execute guarantees: %', v_ungranted
      using errcode = '42501';
  end if;

  select pg_catalog.string_agg(expected.name, ', ')
    into v_missing
    from (values ('has_workspace_role'), ('can_admin_workspace'), ('can_read_workspace'), ('can_write_workspace'), ('can_read_resource'), ('can_mutate_resource'), ('can_read_resource_version'), ('can_read_skill_resource')) as expected(name)
   where not exists (
       select 1
         from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'authz' and p.proname = expected.name
     );
  if v_missing is not null then
    raise exception 'authz helper did not land in authz: %', v_missing using errcode = '42501';
  end if;
end;
$migration$;
