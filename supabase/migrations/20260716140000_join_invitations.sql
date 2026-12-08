-- P6 join-my-hub: one explicitly-scoped, expiring, single-use invitation artifact.
-- Bearer codes follow the agent claim-code discipline: plaintext is returned once;
-- only a canonical sha256 digest and short preview are durable.

do $$ begin
  create type public.join_invitation_status as enum ('pending', 'claimed', 'expired', 'revoked');
exception when duplicate_object then null;
end $$;

create table if not exists public.join_invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  seat_role public.seat_role not null default 'viewer',
  position_id uuid references public.seat_templates(id) on delete set null,
  surface text,
  code_hash text not null unique check (length(code_hash) = 64),
  code_preview text not null check (char_length(code_preview) between 2 and 16),
  status public.join_invitation_status not null default 'pending',
  expires_at timestamptz not null,
  created_by_actor_id uuid not null references public.agent_identities(id) on delete restrict,
  claimed_by_actor_id uuid references public.agent_identities(id) on delete set null,
  claimed_at timestamptz,
  revoked_at timestamptz,
  invite_email text,
  pending_member_id uuid references public.workspace_members(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint join_invitations_project_scope_check check (project_id is null or workspace_id is not null),
  constraint join_invitations_claim_state_check check (
    (status = 'claimed' and claimed_by_actor_id is not null and claimed_at is not null)
    or (status <> 'claimed' and claimed_by_actor_id is null and claimed_at is null)
  ),
  constraint join_invitations_revoke_state_check check (
    (status = 'revoked' and revoked_at is not null) or (status <> 'revoked' and revoked_at is null)
  )
);

create index if not exists join_invitations_workspace_created_idx
  on public.join_invitations(workspace_id, created_at desc);
create index if not exists join_invitations_workspace_status_expiry_idx
  on public.join_invitations(workspace_id, status, expires_at);
create index if not exists join_invitations_pending_member_idx
  on public.join_invitations(pending_member_id) where pending_member_id is not null;

alter table public.join_invitations enable row level security;

drop policy if exists "join invitations readable by workspace members" on public.join_invitations;
create policy "join invitations readable by workspace members"
  on public.join_invitations for select
  using (public.can_read_workspace(workspace_id));

drop policy if exists "join invitations writable by workspace admins" on public.join_invitations;
create policy "join invitations writable by workspace admins"
  on public.join_invitations for all
  using (public.can_admin_workspace(workspace_id))
  with check (public.can_admin_workspace(workspace_id));

-- Resolve an agent identity to its active workspace role. Service-role RPCs use
-- this instead of trusting a client-supplied role or relying on auth.uid().
create or replace function public.join_invitation_actor_role(
  p_workspace_id uuid,
  p_actor_id uuid
)
returns public.seat_role
language sql
stable
security definer
set search_path = public
as $$
  select case
    when workspace.owner_id = actor.owner_id then 'owner'::public.seat_role
    else member.role
  end
  from public.agent_identities actor
  join public.workspaces workspace on workspace.id = p_workspace_id
  left join public.workspace_members member
    on member.workspace_id = p_workspace_id
   and member.user_id = actor.owner_id
   and member.status = 'active'
  where actor.id = p_actor_id
    and actor.workspace_id = p_workspace_id
  limit 1
$$;

revoke execute on function public.join_invitation_actor_role(uuid, uuid) from public, anon, authenticated;
grant execute on function public.join_invitation_actor_role(uuid, uuid) to service_role;

create or replace function public.mint_join_invitation(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_seat_role public.seat_role default 'viewer',
  p_position_id uuid default null,
  p_surface text default null,
  p_created_by_actor_id uuid default null,
  p_code_hash text default null,
  p_code_preview text default null,
  p_ttl_minutes integer default 10080,
  p_invite_email text default null,
  p_now timestamptz default null
)
returns table(outcome text, invitation jsonb)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_role public.seat_role;
  v_actor_owner uuid;
  v_email text := nullif(lower(btrim(p_invite_email)), '');
  v_pending_member uuid;
  v_position_key text;
  v_row public.join_invitations%rowtype;
begin
  v_role := public.join_invitation_actor_role(p_workspace_id, p_created_by_actor_id);
  if v_role is null or v_role not in ('owner', 'admin') then
    return query select 'forbidden', null::jsonb;
    return;
  end if;
  if p_seat_role = 'owner' and v_role <> 'owner' then
    return query select 'forbidden', null::jsonb;
    return;
  end if;
  if p_workspace_id is null or p_created_by_actor_id is null or p_code_hash is null
     or length(p_code_hash) <> 64 or p_code_preview is null then
    return query select 'invalid_scope', null::jsonb;
    return;
  end if;
  if p_project_id is not null and not exists (
    select 1 from public.projects project
    where project.id = p_project_id and project.workspace_id = p_workspace_id
  ) then
    return query select 'invalid_scope', null::jsonb;
    return;
  end if;
  if p_position_id is not null then
    select key into v_position_key
    from public.seat_templates
    where id = p_position_id and workspace_id = p_workspace_id and status = 'active';
    if v_position_key is null then
      return query select 'invalid_scope', null::jsonb;
      return;
    end if;
  end if;

  select owner_id into v_actor_owner from public.agent_identities where id = p_created_by_actor_id;
  if v_email is not null then
    select id into v_pending_member
    from public.workspace_members
    where workspace_id = p_workspace_id
      and status = 'invited'
      and lower(invite_email) = v_email
    order by created_at asc
    limit 1;
    if v_pending_member is null then
      insert into public.workspace_members (
        workspace_id, invite_email, role, status, invited_by,
        seat_template_key, seat_template_id, created_at, updated_at
      ) values (
        p_workspace_id, v_email, p_seat_role, 'invited', v_actor_owner,
        v_position_key, p_position_id, v_now, v_now
      ) returning id into v_pending_member;
    end if;
  end if;

  insert into public.join_invitations (
    workspace_id, project_id, seat_role, position_id, surface,
    code_hash, code_preview, expires_at, created_by_actor_id,
    invite_email, pending_member_id, created_at
  ) values (
    p_workspace_id, p_project_id, p_seat_role, p_position_id, nullif(btrim(p_surface), ''),
    p_code_hash, p_code_preview, v_now + greatest(coalesce(p_ttl_minutes, 10080), 1) * interval '1 minute',
    p_created_by_actor_id, v_email, v_pending_member, v_now
  ) returning * into v_row;

  return query select 'minted', to_jsonb(v_row);
end;
$$;

revoke execute on function public.mint_join_invitation(uuid, uuid, public.seat_role, uuid, text, uuid, text, text, integer, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.mint_join_invitation(uuid, uuid, public.seat_role, uuid, text, uuid, text, text, integer, text, timestamptz)
  to service_role;

create or replace function public.consume_join_invitation(
  p_code_hash text,
  p_claimed_by_actor_id uuid,
  p_claimant_user_id uuid default null,
  p_claimant_email text default null,
  p_now timestamptz default null
)
returns table(outcome text, invitation jsonb)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_row public.join_invitations%rowtype;
  v_verified_email text;
  v_duplicate_member uuid;
begin
  select * into v_row
  from public.join_invitations
  where code_hash = p_code_hash
  for update;

  if v_row.id is null then
    return query select 'not_found', null::jsonb;
    return;
  end if;
  if v_row.status = 'pending' and v_row.expires_at <= v_now then
    update public.join_invitations set status = 'expired' where id = v_row.id returning * into v_row;
    return query select 'expired', to_jsonb(v_row);
    return;
  end if;
  if v_row.status <> 'pending' then
    return query select case when v_row.status = 'claimed' then 'already_claimed' else v_row.status::text end,
      to_jsonb(v_row);
    return;
  end if;
  if not exists (select 1 from public.agent_identities where id = p_claimed_by_actor_id) then
    return query select 'invalid_scope', to_jsonb(v_row);
    return;
  end if;

  if v_row.invite_email is not null then
    if p_claimant_user_id is null then
      return query select 'email_mismatch', to_jsonb(v_row);
      return;
    end if;
    select lower(email) into v_verified_email
    from auth.users
    where id = p_claimant_user_id and email_confirmed_at is not null;
    if v_verified_email is null
       or v_verified_email <> lower(v_row.invite_email)
       or v_verified_email <> lower(nullif(btrim(p_claimant_email), '')) then
      return query select 'email_mismatch', to_jsonb(v_row);
      return;
    end if;
  end if;

  if p_claimant_user_id is not null then
    select id into v_duplicate_member
    from public.workspace_members
    where workspace_id = v_row.workspace_id
      and user_id = p_claimant_user_id
      and status <> 'disabled'
      and id is distinct from v_row.pending_member_id
    limit 1;

    if v_duplicate_member is null and v_row.pending_member_id is not null then
      update public.workspace_members
      set user_id = p_claimant_user_id,
          status = 'active',
          role = v_row.seat_role,
          seat_template_id = v_row.position_id,
          updated_at = v_now
      where id = v_row.pending_member_id;
    elsif v_duplicate_member is null then
      insert into public.workspace_members (
        workspace_id, user_id, role, status, invited_by,
        seat_template_id, created_at, updated_at
      )
      select v_row.workspace_id, p_claimant_user_id, v_row.seat_role, 'active', actor.owner_id,
             v_row.position_id, v_now, v_now
      from public.agent_identities actor
      where actor.id = v_row.created_by_actor_id
      returning id into v_row.pending_member_id;
    elsif v_row.pending_member_id is not null then
      update public.workspace_members
      set status = 'disabled', disabled_at = v_now, updated_at = v_now
      where id = v_row.pending_member_id and status = 'invited';
    end if;
  end if;

  update public.join_invitations
  set status = 'claimed',
      claimed_by_actor_id = p_claimed_by_actor_id,
      claimed_at = v_now,
      pending_member_id = v_row.pending_member_id
  where id = v_row.id and status = 'pending'
  returning * into v_row;

  if v_row.status <> 'claimed' then
    return query select 'already_claimed', to_jsonb(v_row);
    return;
  end if;
  return query select 'claimed', to_jsonb(v_row);
end;
$$;

revoke execute on function public.consume_join_invitation(text, uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.consume_join_invitation(text, uuid, uuid, text, timestamptz)
  to service_role;

create or replace function public.revoke_join_invitation(
  p_invitation_id uuid,
  p_workspace_id uuid,
  p_actor_id uuid,
  p_now timestamptz default null
)
returns table(outcome text, invitation jsonb)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.join_invitations%rowtype;
  v_role public.seat_role;
  v_now timestamptz := coalesce(p_now, now());
begin
  v_role := public.join_invitation_actor_role(p_workspace_id, p_actor_id);
  if v_role is null or v_role not in ('owner', 'admin') then
    return query select 'forbidden', null::jsonb;
    return;
  end if;
  select * into v_row from public.join_invitations
  where id = p_invitation_id and workspace_id = p_workspace_id
  for update;
  if v_row.id is null then
    return query select 'not_found', null::jsonb;
    return;
  end if;
  if v_row.status = 'pending' and v_row.expires_at <= v_now then
    update public.join_invitations set status = 'expired' where id = v_row.id returning * into v_row;
    return query select 'expired', to_jsonb(v_row);
    return;
  end if;
  if v_row.status = 'claimed' then
    return query select 'claimed', to_jsonb(v_row);
    return;
  end if;
  if v_row.status <> 'revoked' then
    update public.join_invitations
    set status = 'revoked', revoked_at = v_now
    where id = v_row.id returning * into v_row;
  end if;
  return query select 'revoked', to_jsonb(v_row);
end;
$$;

revoke execute on function public.revoke_join_invitation(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.revoke_join_invitation(uuid, uuid, uuid, timestamptz)
  to service_role;

create or replace function public.list_join_invitations(
  p_workspace_id uuid,
  p_project_id uuid default null,
  p_actor_id uuid default null,
  p_status public.join_invitation_status default null,
  p_now timestamptz default null
)
returns table(outcome text, invitation jsonb)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role public.seat_role;
  v_now timestamptz := coalesce(p_now, now());
begin
  v_role := public.join_invitation_actor_role(p_workspace_id, p_actor_id);
  if v_role is null or v_role not in ('owner', 'admin') then
    return query select 'forbidden', null::jsonb;
    return;
  end if;
  return query
    select 'listed',
      to_jsonb(invitation_row) || jsonb_build_object(
        'status', case
          when invitation_row.status = 'pending' and invitation_row.expires_at <= v_now then 'expired'
          else invitation_row.status::text
        end
      )
    from public.join_invitations invitation_row
    where invitation_row.workspace_id = p_workspace_id
      and (p_project_id is null or invitation_row.project_id = p_project_id)
      and (
        p_status is null
        or p_status::text = case
          when invitation_row.status = 'pending' and invitation_row.expires_at <= v_now then 'expired'
          else invitation_row.status::text
        end
      )
    order by invitation_row.created_at desc;
end;
$$;

revoke execute on function public.list_join_invitations(uuid, uuid, uuid, public.join_invitation_status, timestamptz)
  from public, anon, authenticated;
grant execute on function public.list_join_invitations(uuid, uuid, uuid, public.join_invitation_status, timestamptz)
  to service_role;

-- Agent-first + invitation bridge. The invitation row and enrollment row are
-- locked before any transition; claim_agent and consume_join_invitation execute
-- inside this RPC's transaction, so either both durable transitions commit or neither does.
create or replace function public.claim_agent_with_invitation(
  p_agent_claim_code_hash text,
  p_invitation_code_hash text,
  p_claimant_user_id uuid default null,
  p_claimant_email text default null,
  p_now timestamptz default null
)
returns table(
  outcome text,
  invitation_id uuid,
  agent_id uuid,
  target_workspace_id uuid,
  target_project_id uuid,
  seat_role public.seat_role,
  position_id uuid,
  surface text,
  rehomed_counts jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_invitation public.join_invitations%rowtype;
  v_enrollment public.agent_enrollments%rowtype;
  v_creator_owner uuid;
  v_claim record;
  v_consume record;
  v_verified_email text;
begin
  select * into v_invitation
  from public.join_invitations
  where code_hash = p_invitation_code_hash
  for update;
  if v_invitation.id is null then
    return query select 'not_found', null::uuid, null::uuid, null::uuid, null::uuid,
      null::public.seat_role, null::uuid, null::text, '{}'::jsonb;
    return;
  end if;
  if v_invitation.status = 'pending' and v_invitation.expires_at <= v_now then
    update public.join_invitations set status = 'expired' where id = v_invitation.id;
    return query select 'expired', v_invitation.id, null::uuid, v_invitation.workspace_id,
      v_invitation.project_id, v_invitation.seat_role, v_invitation.position_id,
      v_invitation.surface, '{}'::jsonb;
    return;
  end if;
  if v_invitation.status <> 'pending' then
    return query select case when v_invitation.status = 'claimed' then 'already_claimed' else v_invitation.status::text end,
      v_invitation.id, v_invitation.claimed_by_actor_id,
      v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  select * into v_enrollment
  from public.agent_enrollments
  where claim_code_hash = p_agent_claim_code_hash and status = 'pending'
  for update;
  if v_enrollment.id is null then
    return query select 'invalid_agent_claim_code', v_invitation.id, null::uuid,
      v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;
  if v_enrollment.claim_expires_at <= v_now then
    update public.agent_enrollments set status = 'expired' where id = v_enrollment.id;
    return query select 'agent_claim_expired', v_invitation.id, v_enrollment.agent_id,
      v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  if v_invitation.invite_email is not null then
    if p_claimant_user_id is null then
      return query select 'email_mismatch', v_invitation.id, v_enrollment.agent_id,
        v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
        v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
      return;
    end if;
    select lower(email) into v_verified_email
    from auth.users
    where id = p_claimant_user_id and email_confirmed_at is not null;
    if v_verified_email is null
       or v_verified_email <> lower(v_invitation.invite_email)
       or v_verified_email <> lower(nullif(btrim(p_claimant_email), '')) then
      return query select 'email_mismatch', v_invitation.id, v_enrollment.agent_id,
        v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
        v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
      return;
    end if;
  end if;

  select actor.owner_id into v_creator_owner
  from public.agent_identities actor
  where actor.id = v_invitation.created_by_actor_id;
  if v_creator_owner is null then
    return query select 'invalid_scope', v_invitation.id, v_enrollment.agent_id,
      v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  select * into v_claim
  from public.claim_agent(
    p_agent_claim_code_hash,
    v_invitation.workspace_id,
    v_creator_owner,
    v_invitation.project_id
  );

  select * into v_consume
  from public.consume_join_invitation(
    p_invitation_code_hash,
    v_claim.agent_id,
    p_claimant_user_id,
    p_claimant_email,
    v_now
  );
  if v_consume.outcome <> 'claimed' then
    raise exception 'join invitation consume lost its row lock (%).', v_consume.outcome;
  end if;

  update public.agent_identities
  set owner_id = coalesce(p_claimant_user_id, owner_id),
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'joinInvitationId', v_invitation.id,
        'invitedSeatRole', v_invitation.seat_role,
        'invitedPositionId', v_invitation.position_id,
        'invitedSurface', v_invitation.surface
      )
  where id = v_claim.agent_id;

  return query select 'claimed', v_invitation.id, v_claim.agent_id,
    v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
    v_invitation.position_id, v_invitation.surface,
    coalesce(v_claim.rehomed_counts, '{}'::jsonb);
end;
$$;

revoke execute on function public.claim_agent_with_invitation(text, text, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_agent_with_invitation(text, text, uuid, text, timestamptz)
  to service_role;
