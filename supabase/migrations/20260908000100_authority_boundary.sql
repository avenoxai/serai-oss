-- EXEC-C / L13-F3,F4 + L01-F2. Forward-only; apply before the RPC repository code.
-- All definitions and ACLs share one DO statement for the linked migration transport.
-- service_role remains the trusted enrollment/transport writer; authenticated clients
-- can only edit their display fields, create pending requests, and make checked decisions.
do $migration$
declare target_table text; column_list text;
begin
  execute 'revoke insert, update, delete, truncate, references, trigger on public.agent_identities from public, anon, authenticated';
  execute 'revoke insert, update, delete, truncate, references, trigger on public.approval_requests from public, anon, authenticated';
  -- Table REVOKE does not remove column grants; close every column, including
  -- status/receipt/reservation columns and future authority additions already present.
  foreach target_table in array array['agent_identities', 'approval_requests'] loop
    select string_agg(quote_ident(attname), ', ' order by attnum) into column_list
      from pg_catalog.pg_attribute
      where attrelid = format('public.%I', target_table)::regclass and attnum > 0 and not attisdropped;
    execute format('revoke insert (%s), update (%s), references (%s) on public.%I from public, anon, authenticated',
      column_list, column_list, column_list, target_table);
  end loop;
  execute 'drop policy if exists "write agents" on public.agent_identities';
  execute 'drop policy if exists "write approvals" on public.approval_requests';

  execute $definition$
create or replace function public.agent_identity_self_edit(p_actor_id uuid, p_label text, p_display_name text)
returns public.agent_identities
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare updated public.agent_identities%rowtype;
begin
  if p_label is null or p_display_name is null then
    raise exception 'identity display fields are required' using errcode = '22023';
  end if;
  update public.agent_identities a set label = p_label, display_name = p_display_name
  where a.id = p_actor_id
    and (auth.role() = 'service_role' or (a.owner_id = auth.uid() and authz.can_read_workspace(a.workspace_id)))
  returning a.* into updated;
  if updated.id is null then raise exception 'identity self-edit is not authorized' using errcode = '42501'; end if;
  return updated;
end;
$function$;
$definition$;
  execute 'revoke all on function public.agent_identity_self_edit(uuid, text, text) from public, anon, authenticated';
  execute 'grant execute on function public.agent_identity_self_edit(uuid, text, text) to authenticated, service_role';

  -- Connect authenticates token possession; generic identity edits cannot widen scope.
  -- Service-only like the existing enrollment RPCs; no authenticated allowlist entry.
  execute $definition$
create or replace function public.agent_enrollment_promote_scope(p_token_hash text, p_workspace_id uuid, p_actor_id uuid)
returns public.agent_identities
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare enrollment public.agent_enrollments%rowtype; saved public.agent_identities%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'enrollment scope transition is not authorized' using errcode = '42501';
  end if;
  -- Lock enrollment first, as revoke/claim do, so a concurrent revocation cannot
  -- pass validation and then lose to a stale scope promotion.
  select * into enrollment from public.agent_enrollments where token_hash = p_token_hash for update;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' or enrollment.id is null
    or enrollment.status = 'revoked' or enrollment.revoked_at is not null or enrollment.agent_id is distinct from p_actor_id then
    raise exception 'enrollment scope transition is not authorized' using errcode = '42501';
  end if;
  update public.agent_identities set project_id = null, scope = 'global'
    where id = p_actor_id and workspace_id = p_workspace_id returning * into saved;
  if saved.id is null then raise exception 'enrollment scope transition is not authorized' using errcode = '42501'; end if;
  return saved;
end;
$function$;
$definition$;
  execute 'revoke all on function public.agent_enrollment_promote_scope(text, uuid, uuid) from public, anon, authenticated';
  execute 'grant execute on function public.agent_enrollment_promote_scope(text, uuid, uuid) to service_role';

  -- New identity provisioning is service-role-only, insert-only, and never an authority upsert.
  execute $definition$
create or replace function public.agent_identity_register(p_identity jsonb)
returns public.agent_identities
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare proposed public.agent_identities%rowtype; saved public.agent_identities%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'identity registration requires service role' using errcode = '42501'; end if;
  proposed := jsonb_populate_record(null::public.agent_identities, p_identity);
  if not exists (select 1 from public.workspaces w where w.id = proposed.workspace_id)
    or (proposed.project_id is not null and not exists (select 1 from public.projects p where p.id = proposed.project_id and p.workspace_id = proposed.workspace_id)) then
    raise exception 'identity scope is invalid' using errcode = '22023';
  end if;
  insert into public.agent_identities(id, workspace_id, project_id, owner_id, scope, surface, label,
    runtime_family, connection_mode, capabilities, display_name, external_subject, metadata)
  values (proposed.id, proposed.workspace_id, proposed.project_id, proposed.owner_id, proposed.scope,
    proposed.surface, proposed.label, proposed.runtime_family, proposed.connection_mode,
    proposed.capabilities, proposed.display_name, proposed.external_subject, coalesce(proposed.metadata, '{}'::jsonb))
  on conflict (id) do nothing returning * into saved;
  if saved.id is null then
    select * into saved from public.agent_identities where id = proposed.id;
    if (saved.workspace_id, saved.project_id, saved.owner_id, saved.scope, saved.capabilities)
      is distinct from (proposed.workspace_id, proposed.project_id, proposed.owner_id, proposed.scope, proposed.capabilities) then
      raise exception 'identity authority cannot be overwritten' using errcode = '42501';
    end if;
  end if;
  return saved;
end;
$function$;
$definition$;
  execute 'revoke all on function public.agent_identity_register(jsonb) from public, anon, authenticated';
  execute 'grant execute on function public.agent_identity_register(jsonb) to service_role';

  execute $definition$
create or replace function public.approval_request_create(p_request jsonb)
returns public.approval_requests
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare proposed public.approval_requests%rowtype; saved public.approval_requests%rowtype;
  requester public.agent_identities%rowtype; trusted boolean := coalesce(auth.role() = 'service_role', false);
begin
  if jsonb_typeof(p_request) is distinct from 'object' then raise exception 'approval request must be an object' using errcode = '22023'; end if;
  if p_request ?| array['decided_by','decided_at','decision_reason','decision_receipt_id','consumed_at','consumed_receipt_id','consumption_reservation_id'] then
    raise exception 'request creation cannot write decision or consumption state' using errcode = '42501';
  end if;
  proposed := jsonb_populate_record(null::public.approval_requests, p_request);
  select * into requester from public.agent_identities where id = proposed.actor_id and workspace_id = proposed.workspace_id;
  if requester.id is null or (not trusted and (requester.owner_id is distinct from auth.uid() or not authz.can_read_workspace(proposed.workspace_id))) then
    raise exception 'approval requester is not authorized' using errcode = '42501';
  end if;
  if (requester.project_id is not null and requester.project_id is distinct from proposed.project_id)
    or (proposed.project_id is not null and not exists (select 1 from public.projects where id = proposed.project_id and workspace_id = proposed.workspace_id)) then
    raise exception 'approval project binding is invalid' using errcode = '22023';
  end if;
  if proposed.session_id is not null and not exists (select 1 from public.sessions s where s.id = proposed.session_id
    and s.workspace_id = proposed.workspace_id and s.project_id is not distinct from proposed.project_id and s.agent_id = proposed.actor_id) then
    raise exception 'approval session binding is invalid' using errcode = '22023';
  end if;
  -- Ordinary requests ALWAYS begin pending. Pre-approved transport tickets are an internal
  -- service-role-only exception; their object marker excludes them from human decisions.
  proposed.status := coalesce(proposed.status, 'pending');
  if proposed.status <> 'pending' and not (trusted and proposed.status = 'approved'
    and coalesce(jsonb_typeof(proposed.metadata -> 'hostExecutionTicket') = 'object', false)) then
    raise exception 'approval requests must start pending' using errcode = '42501';
  end if;
  if not trusted and proposed.metadata ? 'hostExecutionTicket' then
    raise exception 'host transport state requires service role' using errcode = '42501';
  end if;
  if proposed.request_receipt_id is not null and not exists (select 1 from public.tool_call_receipts r
    where r.id = proposed.request_receipt_id and r.approval_id = proposed.id and r.workspace_id = proposed.workspace_id
      and r.project_id is not distinct from proposed.project_id and r.actor_id = proposed.actor_id) then
    raise exception 'approval request receipt binding is invalid' using errcode = '22023';
  end if;
  insert into public.approval_requests(id, workspace_id, project_id, owner_id, scope, actor_id, session_id,
    tool_name, reason, decision_note, risk, status, surface, run_id, policy_decision_event_id,
    request_receipt_id, request_hash, input_hash, reusable, requested_at, expires_at, metadata)
  values (proposed.id, proposed.workspace_id, proposed.project_id, requester.owner_id,
    case when proposed.project_id is null then 'global'::public.resource_scope else 'project'::public.resource_scope end,
    proposed.actor_id, proposed.session_id, proposed.tool_name, proposed.reason, proposed.decision_note,
    proposed.risk, proposed.status, proposed.surface, proposed.run_id, proposed.policy_decision_event_id,
    proposed.request_receipt_id, proposed.request_hash, proposed.input_hash, coalesce(proposed.reusable, false),
    coalesce(proposed.requested_at, now()), proposed.expires_at, coalesce(proposed.metadata, '{}'::jsonb))
  on conflict (id) do nothing returning * into saved;
  if saved.id is null then
    select * into saved from public.approval_requests where id = proposed.id for update;
    if (saved.workspace_id, saved.project_id, saved.actor_id, saved.session_id, saved.tool_name, saved.risk,
        saved.surface, saved.run_id, saved.request_hash, saved.input_hash, saved.reusable, saved.expires_at)
      is distinct from (proposed.workspace_id, proposed.project_id, proposed.actor_id, proposed.session_id,
        proposed.tool_name, proposed.risk, proposed.surface, proposed.run_id, proposed.request_hash,
        proposed.input_hash, coalesce(proposed.reusable, false), proposed.expires_at) then
      raise exception 'approval request binding is immutable' using errcode = '42501';
    end if;
    if saved.request_receipt_id is not null and proposed.request_receipt_id is not null
      and saved.request_receipt_id <> proposed.request_receipt_id then
      raise exception 'approval request receipt is immutable' using errcode = '42501';
    end if;
    update public.approval_requests set request_receipt_id = coalesce(request_receipt_id, proposed.request_receipt_id)
      where id = saved.id returning * into saved;
  end if;
  return saved;
end;
$function$;
$definition$;
  execute 'revoke all on function public.approval_request_create(jsonb) from public, anon, authenticated';
  execute 'grant execute on function public.approval_request_create(jsonb) to authenticated, service_role';

  execute $definition$
create or replace function public.approval_decide(p_approval_id uuid, p_workspace_id uuid, p_project_id uuid,
  p_actor_id uuid, p_decision text, p_receipt_id uuid, p_reason text, p_owner_override boolean default false)
returns public.approval_requests
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare target public.approval_requests%rowtype; decider public.agent_identities%rowtype;
  requester_owner uuid; trusted boolean := coalesce(auth.role() = 'service_role', false);
begin
  if p_decision is null or p_decision not in ('approved', 'rejected', 'expired') then
    raise exception 'invalid approval decision' using errcode = '22023';
  end if;
  select * into decider from public.agent_identities where id = p_actor_id and workspace_id = p_workspace_id;
  if decider.id is null or (not trusted and decider.owner_id is distinct from auth.uid()) then
    raise exception 'approval decider is not authorized' using errcode = '42501';
  end if;
  if p_decision = 'expired' then
    if not trusted then raise exception 'expiry requires service role' using errcode = '42501'; end if;
  elsif not (exists (select 1 from public.workspaces w where w.id = p_workspace_id and w.owner_id = decider.owner_id)
    or exists (select 1 from public.workspace_members m where m.workspace_id = p_workspace_id and m.user_id = decider.owner_id
      and m.status = 'active' and m.role in ('owner', 'admin'))) then
    raise exception 'approval decisions require an owner or admin' using errcode = '42501';
  end if;
  select * into target from public.approval_requests where id = p_approval_id and workspace_id = p_workspace_id
    and (project_id is null or project_id = p_project_id) for update;
  if target.id is null then raise exception 'approval not found in scope' using errcode = '42501'; end if;
  if target.status <> 'pending' then raise exception 'approval is already decided' using errcode = '40001'; end if;
  if jsonb_typeof(target.metadata -> 'hostExecutionTicket') = 'object' then
    raise exception 'host transport state cannot receive human decisions' using errcode = '42501';
  end if;
  select owner_id into requester_owner from public.agent_identities where id = target.actor_id and workspace_id = target.workspace_id;
  if p_decision <> 'expired' and (requester_owner is null or requester_owner = decider.owner_id) and not coalesce(p_owner_override, false) then
    raise exception 'approval separation of duties requires explicit owner override' using errcode = '42501';
  end if;
  if p_decision = 'expired' and (target.expires_at is null or target.expires_at > now()) then
    raise exception 'approval has not expired' using errcode = '22023';
  end if;
  if p_receipt_id is null or not exists (select 1 from public.tool_call_receipts r where r.id = p_receipt_id
    and r.workspace_id = p_workspace_id and r.project_id is not distinct from p_project_id
    and r.actor_id = p_actor_id and r.approval_id = p_approval_id and r.status = 'executed'
    and r.tool_name = case when p_decision = 'expired' then 'hub_expire_approval' else 'hub_decide_approval' end) then
    raise exception 'approval decision receipt binding is invalid' using errcode = '22023';
  end if;
  update public.approval_requests set status = p_decision::public.approval_status,
    decided_by = case when p_decision = 'expired' then null else decider.owner_id end,
    decided_at = now(), decision_reason = p_reason, decision_receipt_id = p_receipt_id
    where id = p_approval_id and status = 'pending' returning * into target;
  if target.id is null then raise exception 'approval is already decided' using errcode = '40001'; end if;
  return target;
end;
$function$;
$definition$;
  execute 'revoke all on function public.approval_decide(uuid, uuid, uuid, uuid, text, uuid, text, boolean) from public, anon, authenticated';
  execute 'grant execute on function public.approval_decide(uuid, uuid, uuid, uuid, text, uuid, text, boolean) to authenticated, service_role';

  execute $definition$
create or replace function public.approval_reserve(p_approval_id uuid, p_reservation_id uuid, p_binding jsonb)
returns public.approval_requests
language plpgsql security definer set search_path = public, pg_temp
as $function$
declare updated public.approval_requests%rowtype;
begin
  if p_reservation_id is null or jsonb_typeof(p_binding) is distinct from 'object'
    or not (p_binding ?& array['workspace_id','project_id','actor_id','session_id','surface','run_id','tool_name','risk','input_hash','request_hash']) then
    raise exception 'exact approval reservation binding is required' using errcode = '22023';
  end if;
  update public.approval_requests a set consumed_at = coalesce(a.consumed_at, now()),
    consumption_reservation_id = coalesce(a.consumption_reservation_id, p_reservation_id)
  where a.id = p_approval_id and a.status = 'approved' and (a.expires_at is null or a.expires_at > now())
    and a.workspace_id = (p_binding ->> 'workspace_id')::uuid
    and a.project_id is not distinct from (p_binding ->> 'project_id')::uuid
    and a.actor_id = (p_binding ->> 'actor_id')::uuid
    and a.session_id is not distinct from (p_binding ->> 'session_id')::uuid
    and a.surface::text is not distinct from (p_binding ->> 'surface')
    and a.run_id is not distinct from (p_binding ->> 'run_id')::uuid
    and a.tool_name = p_binding ->> 'tool_name' and a.risk::text = p_binding ->> 'risk'
    and a.input_hash is not distinct from (p_binding ->> 'input_hash')
    and a.request_hash is not distinct from (p_binding ->> 'request_hash')
    and (a.consumed_at is null or a.consumption_reservation_id = p_reservation_id or a.consumed_receipt_id = p_reservation_id)
    and (auth.role() = 'service_role' or exists (select 1 from public.agent_identities actor
      where actor.id = a.actor_id and actor.workspace_id = a.workspace_id and actor.owner_id = auth.uid()
        and authz.can_read_workspace(a.workspace_id)))
  returning a.* into updated;
  return updated;
end;
$function$;
$definition$;
  execute 'revoke all on function public.approval_reserve(uuid, uuid, jsonb) from public, anon, authenticated';
  execute 'grant execute on function public.approval_reserve(uuid, uuid, jsonb) to authenticated, service_role';
end;
$migration$;
