-- Auth-backed member lifecycle and user referential integrity.
-- Pending and disabled invite rows can exist before a Supabase user id is known;
-- active members remain tied to auth.users so RLS auth.uid() has a real parent row.

alter table workspace_members alter column user_id drop not null;
alter table workspace_members add column if not exists invite_email text;
alter table workspace_members add column if not exists disabled_at timestamptz;

create unique index if not exists workspace_members_pending_invite_email_idx
  on workspace_members(workspace_id, lower(invite_email))
  where invite_email is not null and status = 'invited';

alter table workspace_members
  add constraint workspace_members_identity_check
  check (
    (status = 'invited' and (user_id is not null or invite_email is not null))
    or (status = 'disabled' and (user_id is not null or invite_email is not null))
    or (status = 'active' and user_id is not null)
  ) not valid;

do $$
declare
  owner_table regclass;
  owner_constraint text;
begin
  for owner_table in
    select format('public.%I', table_name)::regclass
    from information_schema.columns
    where table_schema = 'public'
      and column_name = 'owner_id'
  loop
    owner_constraint := replace(owner_table::text, '.', '_') || '_owner_id_auth_users_fk';
    if not exists (
      select 1
      from pg_constraint
      where conname = owner_constraint
    ) then
      execute format(
        'alter table %s add constraint %I foreign key (owner_id) references auth.users(id) on delete cascade not valid',
        owner_table,
        owner_constraint
      );
    end if;
  end loop;
end $$;

alter table workspace_members
  add constraint workspace_members_user_id_auth_users_fk
  foreign key (user_id) references auth.users(id) on delete cascade not valid;

alter table workspace_members
  add constraint workspace_members_invited_by_auth_users_fk
  foreign key (invited_by) references auth.users(id) on delete set null not valid;

alter table resource_permissions
  add constraint resource_permissions_user_id_auth_users_fk
  foreign key (user_id) references auth.users(id) on delete cascade not valid;

alter table resource_permissions
  add constraint resource_permissions_granted_by_auth_users_fk
  foreign key (granted_by) references auth.users(id) on delete cascade not valid;

alter table agent_registrations
  add constraint agent_registrations_bound_by_auth_users_fk
  foreign key (bound_by) references auth.users(id) on delete cascade not valid;

alter table agent_registrations
  add constraint agent_registrations_revoked_by_auth_users_fk
  foreign key (revoked_by) references auth.users(id) on delete set null not valid;

create or replace function hash_member_lifecycle_payload(payload jsonb)
returns text
language sql
immutable
set search_path = public, extensions
as $$
  select encode(digest(payload::text, 'sha256'), 'hex')
$$;

create or replace function ensure_web_receipt_actor(
  target_workspace_id uuid,
  target_project_id uuid,
  requesting_user uuid
)
returns uuid
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  actor_id uuid;
begin
  select id into actor_id
  from agent_identities
  where workspace_id = target_workspace_id
    and owner_id = requesting_user
    and surface = 'web'
    and label = 'Web Control Plane'
  order by created_at asc
  limit 1;

  if actor_id is not null then
    return actor_id;
  end if;

  insert into agent_identities (
    workspace_id,
    project_id,
    owner_id,
    scope,
    surface,
    label,
    runtime_family,
    connection_mode,
    capabilities,
    display_name,
    external_subject,
    metadata
  )
  values (
    target_workspace_id,
    target_project_id,
    requesting_user,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    'web',
    'Web Control Plane',
    'generic-agent',
    'webhook',
    array['receipt-write', 'member-lifecycle'],
    'Web Control Plane',
    'web:' || requesting_user::text,
    jsonb_build_object('managedBy', 'serai', 'purpose', 'web-member-lifecycle-receipts')
  )
  returning id into actor_id;

  return actor_id;
end $$;

create or replace function insert_member_lifecycle_receipt(
  target_workspace_id uuid,
  target_project_id uuid,
  target_actor_id uuid,
  target_owner_id uuid,
  target_tool_name text,
  target_input jsonb,
  target_output jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  receipt_row tool_call_receipts%rowtype;
  input_hash text := hash_member_lifecycle_payload(target_input);
  output_hash text := hash_member_lifecycle_payload(target_output);
begin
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
    receipt_hash,
    metadata,
    completed_at
  )
  values (
    target_workspace_id,
    target_project_id,
    target_owner_id,
    case when target_project_id is null then 'global'::resource_scope else 'project'::resource_scope end,
    target_actor_id,
    target_tool_name,
    'write',
    input_hash,
    output_hash,
    'executed',
    hash_member_lifecycle_payload(jsonb_build_object(
      'workspaceId', target_workspace_id,
      'projectId', target_project_id,
      'actorId', target_actor_id,
      'toolName', target_tool_name,
      'risk', 'write',
      'inputHash', input_hash,
      'outputHash', output_hash,
      'status', 'executed'
    )),
    jsonb_build_object('source', 'web-members-api'),
    now()
  )
  returning * into receipt_row;

  return to_jsonb(receipt_row);
end $$;

create or replace function invite_workspace_member_with_receipt(
  target_workspace_id uuid,
  target_project_id uuid default null,
  target_user_id uuid default null,
  target_invite_email text default null,
  target_role seat_role default 'viewer'
)
returns table(member jsonb, receipt jsonb)
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  requesting_user uuid := auth.uid();
  normalized_email text := nullif(lower(btrim(target_invite_email)), '');
  receipt_actor_id uuid;
  member_row workspace_members%rowtype;
  input_payload jsonb;
begin
  if requesting_user is null then
    raise exception 'Authentication is required.';
  end if;
  if not can_admin_workspace(target_workspace_id) then
    raise exception 'Inviting workspace members requires admin access.';
  end if;
  if target_role = 'owner' then
    raise exception 'Workspace ownership is controlled by workspaces.owner_id.';
  end if;
  if target_user_id is null and normalized_email is null then
    raise exception 'userId or inviteEmail is required.';
  end if;

  receipt_actor_id := ensure_web_receipt_actor(target_workspace_id, target_project_id, requesting_user);

  insert into workspace_members (workspace_id, user_id, invite_email, role, status, invited_by)
  values (target_workspace_id, target_user_id, normalized_email, target_role, 'invited', requesting_user)
  returning * into member_row;

  input_payload := jsonb_build_object(
    'workspaceId', target_workspace_id,
    'projectId', target_project_id,
    'userId', target_user_id,
    'inviteEmail', normalized_email,
    'role', target_role,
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
end $$;

create or replace function change_workspace_member_role_with_receipt(
  target_workspace_id uuid,
  target_project_id uuid default null,
  target_member_id uuid default null,
  target_role seat_role default 'viewer'
)
returns table(member jsonb, receipt jsonb)
language plpgsql
security invoker
set search_path = public, extensions
as $$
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
  if not can_admin_workspace(target_workspace_id) then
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
end $$;

create or replace function disable_workspace_member_with_receipt(
  target_workspace_id uuid,
  target_project_id uuid default null,
  target_member_id uuid default null,
  target_reason text default null
)
returns table(member jsonb, receipt jsonb)
language plpgsql
security invoker
set search_path = public, extensions
as $$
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
  if not can_admin_workspace(target_workspace_id) then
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
end $$;
