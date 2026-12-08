-- Open self-serve provisioning.
--
-- Product decision: anyone who authenticates (Google, GitHub, or email magic link) gets their
-- own workspace and an owner seat automatically — no manual invite step. The web auth wall
-- (authorizeWebViewer) and RLS both resolve a user's role from workspaces.owner_id /
-- workspace_members, so without this a brand-new signup would authenticate but immediately hit
-- "no access to this workspace". This trigger closes that gap at the database layer, atomically
-- with the auth.users insert, so it cannot be bypassed by any client.
--
-- Runs as SECURITY DEFINER (bypasses RLS) and is fail-open: a provisioning hiccup logs a warning
-- but never blocks the signup itself. Idempotent — re-running, or an auth user who already owns a
-- workspace, is a no-op.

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

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
