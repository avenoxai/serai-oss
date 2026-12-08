-- Live invites ignored the chosen position (seatTemplateKey): the demo path resolved
-- and clamped it, but the invite RPC had no way to receive it, so the durable
-- workspace_members.seat_template_key / seat_template_id columns (20260529000500)
-- stayed null for every live invite. Accept the position on the RPC, clamp the
-- starting role to a workspace-authored position's base role (a position is a
-- ceiling: an explicit role may sit below the base role but never escalate above
-- it — mirrors core onboardSeatFromTemplateOnStore), and record key + resolved row
-- id on the seat.
--
-- Built-in system positions are computed in the application layer and have no
-- seat_templates row; the members route clamps those before calling, and the key is
-- still recorded here for audit. The old 5-parameter signature is dropped so
-- PostgREST resolves a single function.

drop function if exists public.invite_workspace_member_with_receipt(uuid, uuid, uuid, text, seat_role);

create or replace function public.invite_workspace_member_with_receipt(
  target_workspace_id uuid,
  target_project_id uuid default null,
  target_user_id uuid default null,
  target_invite_email text default null,
  target_role seat_role default 'viewer',
  target_seat_template_key text default null
)
returns table(member jsonb, receipt jsonb)
language plpgsql
security invoker
set search_path = public, extensions
as $$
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
  if not can_admin_workspace(target_workspace_id) then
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
end $$;
