-- Email-invited members never landed in the inviting workspace. The invite RPC
-- (20260520000100) creates a pending row (user_id null, invite_email set), but neither
-- signup (handle_new_user) nor login ever reconciled that row to the authenticated
-- user: an invitee who signed up fresh got their own personal workspace and the invite
-- stayed pending forever — the only bind was a manual hub_activate_member with a
-- hand-discovered userId. This adds the missing wire:
--
--   * claim_pending_workspace_invites(user, email): flips pending email invites into
--     active seats bound to that user, writing a lifecycle receipt per claimed seat.
--     Service-role / definer-internal only — the email argument is trusted, so no
--     authenticated caller may pass an arbitrary address.
--   * handle_new_user calls it for confirmed-email signups (OAuth providers confirm
--     the address at insert; magic-link users are created before confirmation and are
--     covered at login instead).
--   * reconcile_my_pending_invites(): the login-path wrapper. Derives the address from
--     auth.users for auth.uid() and only when email_confirmed_at is set, so an
--     authenticated session can only ever claim invites addressed to its own verified
--     email. The web auth callback invokes it after every successful sign-in.
--
-- Seats claimed this way win default-workspace resolution on first login when the
-- invite predates signup: selectFirstWorkspaceForUser orders active memberships by
-- created_at, and the invite row is older than the personal owner seat the signup
-- trigger creates.

create or replace function public.claim_pending_workspace_invites(
  target_user_id uuid,
  target_email text
)
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  normalized_email text := nullif(lower(btrim(target_email)), '');
  claimed_count integer := 0;
  claimed_row workspace_members%rowtype;
  receipt_actor_id uuid;
begin
  if target_user_id is null or normalized_email is null then
    return 0;
  end if;

  for claimed_row in
    update workspace_members
    set user_id = target_user_id,
        status = 'active',
        updated_at = now()
    where status = 'invited'
      and user_id is null
      and lower(invite_email) = normalized_email
      -- a user holds at most one seat per workspace (workspace_members unique)
      and not exists (
        select 1
        from workspace_members existing
        where existing.workspace_id = workspace_members.workspace_id
          and existing.user_id = target_user_id
      )
    returning *
  loop
    claimed_count := claimed_count + 1;
    begin
      receipt_actor_id := ensure_web_receipt_actor(claimed_row.workspace_id, null, target_user_id);
      perform insert_member_lifecycle_receipt(
        claimed_row.workspace_id,
        null,
        receipt_actor_id,
        target_user_id,
        'hub_activate_member',
        jsonb_build_object(
          'workspaceId', claimed_row.workspace_id,
          'memberId', claimed_row.id,
          'userId', target_user_id,
          'inviteEmail', normalized_email,
          'source', 'invite-email-reconciliation'
        ),
        to_jsonb(claimed_row)
      );
    exception
      when others then
        -- The seat activation is the contract; a receipt hiccup must not undo it.
        raise warning 'claim_pending_workspace_invites: receipt failed for member % in workspace %: %',
          claimed_row.id, claimed_row.workspace_id, sqlerrm;
    end;
  end loop;

  return claimed_count;
end $$;

create or replace function public.reconcile_my_pending_invites()
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  requesting_user uuid := auth.uid();
  verified_email text;
begin
  if requesting_user is null then
    return 0;
  end if;

  select lower(email) into verified_email
  from auth.users
  where id = requesting_user
    and email_confirmed_at is not null;

  if verified_email is null then
    return 0;
  end if;

  return public.claim_pending_workspace_invites(requesting_user, verified_email);
end $$;

-- handle_new_user: unchanged provisioning, plus the invite claim. The claim runs in
-- its own nested block so a reconciliation failure can never roll back the personal
-- workspace provisioning (and the outer fail-open handler still protects signup).
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_display text;
  v_workspace_id uuid;
begin
  -- Email invites addressed to this provider-confirmed address become active seats
  -- atomically with signup. Magic-link users are created before their email is
  -- confirmed; reconcile_my_pending_invites covers them at login.
  if new.email_confirmed_at is not null then
    begin
      perform public.claim_pending_workspace_invites(new.id, new.email);
    exception
      when others then
        raise warning 'handle_new_user: invite reconciliation failed for auth user % (%): %', new.id, new.email, sqlerrm;
    end;
  end if;

  -- Already provisioned (re-fire, restore, or a seeded owner)? Leave it alone.
  if exists (select 1 from public.workspaces where owner_id = new.id) then
    return new;
  end if;

  v_display := coalesce(
    nullif(btrim(new.raw_user_meta_data->>'name'), ''),
    nullif(btrim(new.raw_user_meta_data->>'full_name'), ''),
    nullif(btrim(new.raw_user_meta_data->>'user_name'), ''),
    nullif(btrim(split_part(coalesce(new.email, ''), '@', 1)), ''),
    'My'
  );

  insert into public.workspaces (owner_id, slug, name)
  values (new.id, 'workspace', v_display || '''s Workspace')
  returning id into v_workspace_id;

  -- Owner seat. status='active' + user_id set satisfies workspace_members_identity_check.
  insert into public.workspace_members (workspace_id, user_id, role, status, invited_by)
  values (v_workspace_id, new.id, 'owner', 'active', new.id);

  -- A starter project so project-scoped surfaces have somewhere to land.
  insert into public.projects (workspace_id, owner_id, slug, name)
  values (v_workspace_id, new.id, 'default', 'Default Project');

  return new;
exception
  when others then
    -- Never block authentication on a provisioning failure; surface it for ops instead.
    raise warning 'handle_new_user: provisioning failed for auth user % (%): %', new.id, new.email, sqlerrm;
    return new;
end;
$$;

-- Execute lockdown (20260609000300 pattern): the parameterized claim is service-role
-- only (its email argument is trusted); the self-service wrapper derives identity from
-- auth.uid() and is safe for any authenticated session.
revoke execute on function public.claim_pending_workspace_invites(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_pending_workspace_invites(uuid, text) to service_role;

revoke execute on function public.reconcile_my_pending_invites() from public, anon;
grant execute on function public.reconcile_my_pending_invites() to authenticated, service_role;

-- Re-issue the handle_new_user lockdown: this migration re-creates the function, so the
-- latest definition must carry its own revoke (schema-contract: SECURITY DEFINER grants).
revoke execute on function public.handle_new_user() from public, anon, authenticated;
