-- Forward-only security hardening (2026-07-16): close a cross-workspace privilege
-- escalation in the join-my-hub invitation object shipped earlier today.
--
-- Root cause: the authenticated role held direct INSERT/UPDATE/DELETE on
-- public.join_invitations (Supabase default DML grant on public tables), gated
-- only by RLS that authorizes the whole row from its own workspace_id. A
-- workspace-A admin could directly write an arbitrary member UUID into
-- join_invitations.pending_member_id (the FK only requires the member to exist
-- in ANY workspace) and set seat_role='owner', then consume the invitation:
-- consume_join_invitation updated workspace_members by bare primary key with no
-- workspace co-tenancy check, rewriting a workspace-B membership row to owner.
-- Every legitimate mint/consume/list/revoke path runs through the SECURITY
-- DEFINER RPCs or the service-role client, so no application flow needs direct
-- authenticated DML on these governed tables.
--
-- Fix (authoritative): revoke direct write DML on the governed invitation and
-- context-exposure tables from public/anon/authenticated so all writes must pass
-- the guarded RPCs (which enforce every invariant). SELECT stays under RLS.
-- Defense-in-depth: add the missing workspace co-tenancy filter to both
-- pending-member dereferences in consume_join_invitation, matching the in-memory
-- backend contract, so a future re-grant cannot reintroduce the deref.

revoke insert, update, delete on public.join_invitations from public, anon, authenticated;
revoke insert, update, delete on public.context_exposures from public, anon, authenticated;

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
      where id = v_row.pending_member_id and workspace_id = v_row.workspace_id;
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
      where id = v_row.pending_member_id and status = 'invited' and workspace_id = v_row.workspace_id;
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
