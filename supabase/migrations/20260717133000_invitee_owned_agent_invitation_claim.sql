-- Forward-only hybrid join model: email-bound invitations claim an enrolled
-- agent under the verified invitee's owner scope. The existing claim_agent RPC
-- remains unchanged (including its owner/admin target-workspace gate), and the
-- existing claim_agent_with_invitation RPC remains the inviter-owned bearer
-- path.

create or replace function public.claim_agent_with_invitation_as_invitee(
  p_agent_claim_code_hash text,
  p_invitation_code_hash text,
  p_claimant_user_id uuid,
  p_claimant_email text,
  p_now timestamptz default null
)
returns table(
  outcome text,
  invitation jsonb,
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
  v_verified_email text;
  v_target_project uuid;
  v_provisional_workspace uuid;
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_changed integer;
  v_has_owner boolean;
  v_has_project boolean;
  v_has_grantee_workspace boolean;
  v_set text;
  v_tables text[] := public.agent_enrollment_rehome_tables();
  v_consume record;
begin
  -- The invitation is the authorization grant. Lock it before inspecting any
  -- mutable lifecycle or scope field, and keep that lock through claim+consume.
  select * into v_invitation
  from public.join_invitations
  where code_hash = p_invitation_code_hash
  for update;

  if v_invitation.id is null then
    return query select 'not_found', null::jsonb, null::uuid, null::uuid,
      null::uuid, null::uuid, null::public.seat_role, null::uuid, null::text,
      '{}'::jsonb;
    return;
  end if;
  if v_invitation.status = 'pending' and v_invitation.expires_at <= v_now then
    update public.join_invitations
    set status = 'expired'
    where id = v_invitation.id
    returning * into v_invitation;
    return query select 'expired', to_jsonb(v_invitation), v_invitation.id,
      null::uuid, v_invitation.workspace_id, v_invitation.project_id,
      v_invitation.seat_role, v_invitation.position_id, v_invitation.surface,
      '{}'::jsonb;
    return;
  end if;
  if v_invitation.status <> 'pending' then
    return query select
      case when v_invitation.status = 'claimed' then 'already_claimed' else v_invitation.status::text end,
      to_jsonb(v_invitation), v_invitation.id, v_invitation.claimed_by_actor_id,
      v_invitation.workspace_id, v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  -- This RPC is intentionally email-bound only. The exact predicate mirrors
  -- consume_join_invitation: a confirmed auth.users row must match both the
  -- stored invitation email and the browser-supplied verified-session email.
  if v_invitation.invite_email is null or p_claimant_user_id is null then
    return query select 'email_mismatch', to_jsonb(v_invitation), v_invitation.id,
      null::uuid, v_invitation.workspace_id, v_invitation.project_id,
      v_invitation.seat_role, v_invitation.position_id, v_invitation.surface,
      '{}'::jsonb;
    return;
  end if;
  select lower(email) into v_verified_email
  from auth.users
  where id = p_claimant_user_id and email_confirmed_at is not null;
  if v_verified_email is null
     or v_verified_email <> lower(v_invitation.invite_email)
     or v_verified_email <> lower(nullif(btrim(p_claimant_email), '')) then
    return query select 'email_mismatch', to_jsonb(v_invitation), v_invitation.id,
      null::uuid, v_invitation.workspace_id, v_invitation.project_id,
      v_invitation.seat_role, v_invitation.position_id, v_invitation.surface,
      '{}'::jsonb;
    return;
  end if;

  select * into v_enrollment
  from public.agent_enrollments
  where claim_code_hash = p_agent_claim_code_hash and status = 'pending'
  for update;
  if v_enrollment.id is null then
    return query select 'invalid_agent_claim_code', to_jsonb(v_invitation),
      v_invitation.id, null::uuid, v_invitation.workspace_id,
      v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;
  if v_enrollment.claim_expires_at <= v_now then
    update public.agent_enrollments
    set status = 'expired'
    where id = v_enrollment.id;
    return query select 'agent_claim_expired', to_jsonb(v_invitation),
      v_invitation.id, v_enrollment.agent_id, v_invitation.workspace_id,
      v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  if v_invitation.project_id is not null then
    select id into v_target_project
    from public.projects
    where id = v_invitation.project_id
      and workspace_id = v_invitation.workspace_id;
    if v_target_project is null then
      return query select 'invalid_scope', to_jsonb(v_invitation),
        v_invitation.id, v_enrollment.agent_id, v_invitation.workspace_id,
        v_invitation.project_id, v_invitation.seat_role,
        v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
      return;
    end if;
  else
    select id into v_target_project
    from public.projects
    where workspace_id = v_invitation.workspace_id
    order by (slug = 'default') desc, created_at asc
    limit 1;
  end if;
  if v_target_project is null then
    return query select 'invalid_scope', to_jsonb(v_invitation),
      v_invitation.id, v_enrollment.agent_id, v_invitation.workspace_id,
      v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  v_provisional_workspace := v_enrollment.provisional_workspace_id;

  -- Invitation-granted authorization replaces only claim_agent's owner/admin
  -- membership check. The owner is not caller-selectable: it is exactly the
  -- verified claimant user resolved above.
  update public.agent_identities
  set workspace_id = v_invitation.workspace_id,
      owner_id = p_claimant_user_id,
      project_id = case when project_id is not null then v_target_project else null end,
      metadata = (coalesce(metadata, '{}'::jsonb) - 'provisional') || jsonb_build_object(
        'joinInvitationId', v_invitation.id,
        'invitedSeatRole', v_invitation.seat_role,
        'invitedPositionId', v_invitation.position_id,
        'invitedSurface', v_invitation.surface
      )
  where id = v_enrollment.agent_id;

  if not found then
    return query select 'invalid_scope', to_jsonb(v_invitation),
      v_invitation.id, v_enrollment.agent_id, v_invitation.workspace_id,
      v_invitation.project_id, v_invitation.seat_role,
      v_invitation.position_id, v_invitation.surface, '{}'::jsonb;
    return;
  end if;

  if v_provisional_workspace is not null then
    perform set_config('serai.allow_version_ledger_rehome', 'on', true);

    foreach v_table in array v_tables loop
      if not exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'workspace_id'
      ) then
        continue;
      end if;

      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'owner_id'
      ) into v_has_owner;
      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'project_id'
      ) into v_has_project;
      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = v_table and column_name = 'grantee_workspace_id'
      ) into v_has_grantee_workspace;

      v_set := format('workspace_id = %L::uuid', v_invitation.workspace_id);
      if v_has_owner then
        v_set := v_set || format(', owner_id = %L::uuid', p_claimant_user_id);
      end if;
      if v_has_project then
        v_set := v_set || format(
          ', project_id = case when project_id is not null then %L::uuid else null end',
          v_target_project
        );
      end if;
      if v_has_grantee_workspace then
        v_set := v_set || format(
          ', grantee_workspace_id = case when grantee_workspace_id = %L::uuid then %L::uuid else grantee_workspace_id end',
          v_provisional_workspace,
          v_invitation.workspace_id
        );
      end if;

      execute format(
        'update public.%I set %s where workspace_id = %L::uuid',
        v_table,
        v_set,
        v_provisional_workspace
      );
      get diagnostics v_changed = row_count;
      if v_changed > 0 then
        v_counts := v_counts || jsonb_build_object(v_table, v_changed);
      end if;
    end loop;

    perform set_config('serai.allow_version_ledger_rehome', 'off', true);
    delete from public.workspaces where id = v_provisional_workspace;
  end if;

  update public.agent_enrollments
  set status = 'claimed',
      claimed_by = p_claimant_user_id,
      claimed_workspace_id = v_invitation.workspace_id,
      claimed_at = v_now,
      claim_code_hash = null,
      provisional_workspace_id = null
  where id = v_enrollment.id;

  -- Keep the hardened consume function authoritative for seat activation. Its
  -- 20260716150000 workspace co-tenancy predicates remain intact and execute in
  -- this same transaction; any failure rolls the rehome back.
  select * into v_consume
  from public.consume_join_invitation(
    p_invitation_code_hash,
    v_enrollment.agent_id,
    p_claimant_user_id,
    p_claimant_email,
    v_now
  );
  if v_consume.outcome <> 'claimed' then
    raise exception 'join invitation consume lost its row lock (%)', v_consume.outcome;
  end if;

  return query select 'claimed', v_consume.invitation, v_invitation.id,
    v_enrollment.agent_id, v_invitation.workspace_id, v_target_project,
    v_invitation.seat_role, v_invitation.position_id, v_invitation.surface,
    v_counts;
end;
$$;

revoke execute on function public.claim_agent_with_invitation_as_invitee(text, text, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_agent_with_invitation_as_invitee(text, text, uuid, text, timestamptz)
  to service_role;
