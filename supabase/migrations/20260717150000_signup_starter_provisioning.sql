-- Fresh-signup starter-content provisioning.
--
-- Re-declare handle_new_user from 20260611000800_invite_email_reconciliation.sql
-- with one addition: after the workspace, owner seat, and default project exist,
-- provision the same starter content as the secondary-workspace RPC.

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

  begin
    perform public.provision_workspace_starter_content(v_workspace_id, new.id);
  exception
    when others then
      -- Signup must never fail because starter content failed.
      null;
  end;

  return new;
exception
  when others then
    -- Never block authentication on a provisioning failure; surface it for ops instead.
    raise warning 'handle_new_user: provisioning failed for auth user % (%): %', new.id, new.email, sqlerrm;
    return new;
end;
$$;

-- Re-issue the handle_new_user lockdown: this migration re-creates the function, so the
-- latest definition must carry its own revoke (schema-contract: SECURITY DEFINER grants).
revoke execute on function public.handle_new_user() from public, anon, authenticated;
