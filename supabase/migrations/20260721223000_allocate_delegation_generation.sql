-- Allocate one actor-scoped delegation generation before the TypeScript store
-- persists receipts, runs, or events. The transaction advisory lock makes the
-- current family head authoritative; deterministic generation lineage lets
-- concurrent callers converge on the same artifacts after this preflight.

create or replace function public.allocate_delegation_generation(
  p_workspace_id uuid,
  p_project_id uuid,
  p_actor_id uuid,
  p_base_idempotency_key text,
  p_family_keys text[],
  p_family_generations smallint[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task public.workflow_tasks%rowtype;
  v_generation smallint;
  -- PL/pgSQL forbids a row variable inside a multiple-item INTO list, so the
  -- head row and its generation land in one record and are unpacked after.
  v_found record;
  v_family_size integer := coalesce(cardinality(p_family_keys), 0);
begin
  if nullif(btrim(p_base_idempotency_key), '') is null then
    raise exception 'allocate_delegation_generation requires a base idempotency key';
  end if;
  if v_family_size < 1
     or v_family_size > 201
     or v_family_size <> coalesce(cardinality(p_family_generations), 0) then
    raise exception 'allocate_delegation_generation requires a bounded parallel key/generation map';
  end if;
  if exists (
    select 1
    from unnest(p_family_keys, p_family_generations) family(key, generation)
    where nullif(family.key, '') is null
       or family.generation < 1
       or family.generation > 100
  ) then
    raise exception 'allocate_delegation_generation received an invalid family member';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    p_workspace_id::text || ':' ||
    coalesce(p_project_id::text, 'global') || ':' ||
    p_actor_id::text || ':' ||
    p_base_idempotency_key,
    0
  ));

  select task as task_row, family.generation as generation
  into v_found
  from public.workflow_tasks task
  join unnest(p_family_keys, p_family_generations) family(key, generation)
    on family.key = task.idempotency_key
  where task.workspace_id = p_workspace_id
    and task.project_id is not distinct from p_project_id
    and task.actor_id = p_actor_id
    and (
      family.generation = 1
      or p_base_idempotency_key ~ '^delegate:[a-f0-9]{64}$'
      or (
        jsonb_typeof(task.metadata->'delegationIdempotency') = 'object'
        and task.metadata->'delegationIdempotency'->>'version' = '1'
        and task.metadata->'delegationIdempotency'->>'baseKey' = p_base_idempotency_key
        and task.metadata->'delegationIdempotency'->>'generation' ~ '^[0-9]+$'
        and (task.metadata->'delegationIdempotency'->>'generation')::integer = family.generation
      )
    )
  order by family.generation desc, task.created_at desc, task.id desc
  limit 1
  for update of task;

  if not found then
    return jsonb_build_object(
      'baseKey', p_base_idempotency_key,
      'generation', 1,
      'existingTask', null
    );
  end if;

  v_task := v_found.task_row;
  v_generation := v_found.generation;

  if v_task.status not in ('succeeded', 'failed', 'cancelled', 'blocked') then
    return jsonb_build_object(
      'baseKey', p_base_idempotency_key,
      'generation', v_generation,
      'existingTask', to_jsonb(v_task)
    );
  end if;

  if v_generation >= 100 then
    raise exception 'delegation idempotency generation cap #g100 reached for base key "%"',
      p_base_idempotency_key;
  end if;

  return jsonb_build_object(
    'baseKey', p_base_idempotency_key,
    'generation', v_generation + 1,
    'existingTask', null
  );
end;
$$;

revoke execute on function public.allocate_delegation_generation(uuid, uuid, uuid, text, text[], smallint[])
  from public, anon, authenticated;
grant execute on function public.allocate_delegation_generation(uuid, uuid, uuid, text, text[], smallint[])
  to service_role;
