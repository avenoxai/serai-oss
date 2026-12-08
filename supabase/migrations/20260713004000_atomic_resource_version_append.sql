-- Allocate and append one resource-version row under a lineage-scoped transaction lock.
--
-- Application stores hydrate a projection and can therefore propose the same next version from
-- different processes. The natural UNIQUE key rejects the loser only after earlier queued writes
-- may have committed. Keep the WORM trigger authoritative, but allocate the predecessor and
-- sequence inside the database so concurrent writers receive distinct consecutive versions.

-- Keep this migration as one top-level statement. The linked project's current migration
-- transport rejects a multi-command prepared statement, so the DO block executes each DDL
-- command separately while preserving one transaction and no PUBLIC-execute gap.
do $migration$
begin
  execute $definition$
create or replace function public.append_resource_version_atomic(
  p_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_owner_id uuid,
  p_scope public.resource_scope,
  p_resource_kind public.resource_version_kind,
  p_resource_id uuid,
  p_resource_name text,
  p_operation public.resource_version_operation,
  p_status public.resource_version_status,
  p_actor_id uuid,
  p_source_receipt_ids uuid[],
  p_content_hash text,
  p_snapshot jsonb,
  p_change_summary text,
  p_created_at timestamptz
)
returns public.resource_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing public.resource_versions%rowtype;
  predecessor public.resource_versions%rowtype;
begin
  -- Serialize the idempotency key before its first lookup. A same-id caller may
  -- present a different lineage, so the lineage lock below cannot protect this
  -- replay check by itself.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('resource-version-id:' || p_id::text, 0)
  );

  select *
    into existing
  from public.resource_versions
  where id = p_id;

  if found then
    if existing.workspace_id is distinct from p_workspace_id
       or existing.project_id is distinct from p_project_id
       or existing.owner_id is distinct from p_owner_id
       or existing.scope is distinct from p_scope
       or existing.resource_kind is distinct from p_resource_kind
       or existing.resource_id is distinct from p_resource_id
       or existing.resource_name is distinct from p_resource_name
       or existing.operation is distinct from p_operation
       or existing.status is distinct from p_status
       or existing.actor_id is distinct from p_actor_id
       or existing.source_receipt_ids is distinct from coalesce(p_source_receipt_ids, '{}'::uuid[])
       or existing.content_hash is distinct from p_content_hash
       or existing.snapshot is distinct from p_snapshot
       or existing.change_summary is distinct from p_change_summary
       or existing.created_at is distinct from p_created_at
    then
      raise exception 'resource version id % was replayed with different immutable content', p_id
        using errcode = '23514';
    end if;
    return existing;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      p_workspace_id::text || ':' || p_resource_kind::text || ':' || p_resource_id::text,
      0
    )
  );

  select *
    into predecessor
  from public.resource_versions
  where workspace_id = p_workspace_id
    and resource_kind = p_resource_kind
    and resource_id = p_resource_id
  order by version desc
  limit 1;

  insert into public.resource_versions (
    id,
    workspace_id,
    project_id,
    owner_id,
    scope,
    resource_kind,
    resource_id,
    resource_name,
    version,
    operation,
    status,
    actor_id,
    parent_version_id,
    source_receipt_ids,
    content_hash,
    previous_content_hash,
    snapshot,
    change_summary,
    created_at
  ) values (
    p_id,
    p_workspace_id,
    p_project_id,
    p_owner_id,
    p_scope,
    p_resource_kind,
    p_resource_id,
    p_resource_name,
    coalesce(predecessor.version, 0) + 1,
    p_operation,
    p_status,
    p_actor_id,
    predecessor.id,
    coalesce(p_source_receipt_ids, '{}'::uuid[]),
    p_content_hash,
    predecessor.content_hash,
    p_snapshot,
    p_change_summary,
    p_created_at
  )
  returning * into existing;

  return existing;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz
) from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz
) to service_role;
$grant$;

  execute $comment$
comment on function public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz
) is
  'Service-role append for the resource-version WORM ledger. Serializes one lineage and allocates the immediate predecessor/version atomically.';
$comment$;
end;
$migration$;
