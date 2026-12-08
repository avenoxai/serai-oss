-- Atomic workflow claim reservations.
-- The lease columns added in 20260616000300/20260616000400 are only safe across
-- processes when the first claim is a database compare-and-set, not a local
-- snapshot read followed by a blind upsert.

create or replace function public.claim_workflow_task_once(
  p_task_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_actor_id uuid,
  p_claim_token text,
  p_lease_expires_at timestamptz,
  p_now timestamptz,
  p_expected_version integer
)
returns public.workflow_tasks
language plpgsql
security definer
set search_path = public
as $$
declare
  updated public.workflow_tasks%rowtype;
begin
  update public.workflow_tasks
  set status = 'running'::public.workflow_task_status,
      started_at = coalesce(started_at, p_now),
      updated_at = p_now,
      version = version + 1,
      claimed_by_actor_id = p_actor_id,
      claim_token = p_claim_token,
      claim_lease_expires_at = p_lease_expires_at
  where id = p_task_id
    and workspace_id = p_workspace_id
    and (
      project_id = p_project_id
      or (project_id is null and p_project_id is null)
    )
    and coalesce(assigned_actor_id, actor_id) = p_actor_id
    and status in ('waiting_agent'::public.workflow_task_status, 'running'::public.workflow_task_status)
    and version = p_expected_version
    and (
      claim_token is null
      or claim_lease_expires_at is null
      or claim_lease_expires_at <= p_now
    )
  returning * into updated;

  return updated;
end;
$$;

create or replace function public.claim_workflow_schedule_once(
  p_schedule_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_actor_id uuid,
  p_claim_token text,
  p_claim_due_at timestamptz,
  p_lease_expires_at timestamptz,
  p_now timestamptz,
  p_expected_version integer,
  p_claim_key text
)
returns public.workflow_schedules
language plpgsql
security definer
set search_path = public
as $$
declare
  updated public.workflow_schedules%rowtype;
begin
  update public.workflow_schedules
  set updated_at = p_now,
      version = version + 1,
      claimed_by_actor_id = p_actor_id,
      claim_token = p_claim_token,
      claim_lease_expires_at = p_lease_expires_at,
      claim_due_at = p_claim_due_at,
      metadata = (coalesce(metadata, '{}'::jsonb) - 'activeRunClaim') || jsonb_build_object(
        'activeRunClaim',
        jsonb_build_object(
          'key', p_claim_key,
          'dueAt', p_claim_due_at,
          'claimedAt', p_now,
          'claimLeaseExpiresAt', p_lease_expires_at
        )
      )
  where id = p_schedule_id
    and workspace_id = p_workspace_id
    and (
      project_id = p_project_id
      or (project_id is null and p_project_id is null)
    )
    and status = 'active'::public.workflow_schedule_status
    and version = p_expected_version
    and (
      claim_token is null
      or claim_lease_expires_at is null
      or claim_lease_expires_at <= p_now
    )
  returning * into updated;

  return updated;
end;
$$;

revoke execute on function public.claim_workflow_task_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.claim_workflow_task_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, integer) to service_role;

revoke execute on function public.claim_workflow_schedule_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, integer, text) from public, anon, authenticated;
grant execute on function public.claim_workflow_schedule_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, integer, text) to service_role;
