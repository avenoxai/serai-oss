-- autoskill-0912 W1 (DESIGN §3.2 / §11 S3 / §12 N1). Optional compare-and-set on the
-- resource-version lineage head.
--
-- `append_resource_version_atomic` (20260713004000) already serializes one lineage and allocates
-- `coalesce(predecessor.version, 0) + 1` inside the database, so two writers never collide on the
-- unique key. What it cannot do is refuse a write whose author reasoned about an OLDER head: a
-- reconciler that read revision 4, merged against it, and appends while another process has already
-- landed revision 5 gets revision 6 and a silently lost three-way base.
--
-- `p_expected_parent_version` closes that. When supplied it is compared to the immediate
-- predecessor's version INSIDE the lineage advisory lock and BEFORE any allocation, so the check and
-- the insert cannot be interleaved. Mismatch raises SQLSTATE **P0007** — a dedicated code, not one of
-- the transient classes (`packages/core/src/store/transient-retry.ts` treats 40001/23505/55P03 as
-- retryable; a CAS loss is a caller decision, never a retry).
--
-- Unchanged: the id-replay guard (23514) and its advisory lock, the lineage advisory lock, the
-- predecessor select, `security definer`, `set search_path = ''`, and the service-role-only ACL. The
-- replay branch deliberately returns BEFORE the CAS check: re-presenting an already-stored id with
-- identical immutable content stays idempotent whatever head the caller expected.
--
-- Why the old signature is DROPPED rather than kept alongside the new one: a defaulted parameter
-- creates an OVERLOAD, it does not replace. With both `append_resource_version_atomic/16` and
-- `/17` present, every existing 16-argument PostgREST call matches both candidates exactly and
-- Postgres fails it with "function ... is not unique" (42725). Dropping the 16-argument signature in
-- the same transaction that creates the 17-argument one keeps exactly one callable signature, and
-- every existing caller keeps working because the new parameter defaults to NULL (= today's
-- behaviour: the server picks `predecessor.version + 1` with no expectation to satisfy).
--
-- Keep this migration as one top-level statement. The linked project's current migration transport
-- rejects a multi-command prepared statement, so the DO block executes each DDL command separately
-- while preserving one transaction and no PUBLIC-execute gap.
do $migration$
begin
  execute $drop$
drop function if exists public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz
);
$drop$;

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
  p_created_at timestamptz,
  p_expected_parent_version integer default null
)
returns public.resource_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing public.resource_versions%rowtype;
  predecessor public.resource_versions%rowtype;
  head_version integer;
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

  head_version := coalesce(predecessor.version, 0);

  -- Compare-and-set, inside the lineage lock and before any allocation. Only a caller that named an
  -- expected parent is checked; NULL keeps the historical append-to-head behaviour exactly.
  if p_expected_parent_version is not null
     and p_expected_parent_version is distinct from head_version
  then
    raise exception
      'resource version lineage %/% expected parent version %, but the ledger head is %',
      p_resource_kind, p_resource_id, p_expected_parent_version, head_version
      using errcode = 'P0007';
  end if;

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
    head_version + 1,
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
  text, timestamptz, integer
) from public, anon, authenticated;
$revoke$;

  execute $grant$
grant execute on function public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz, integer
) to service_role;
$grant$;

  execute $comment$
comment on function public.append_resource_version_atomic(
  uuid, uuid, uuid, uuid, public.resource_scope, public.resource_version_kind, uuid, text,
  public.resource_version_operation, public.resource_version_status, uuid, uuid[], text, jsonb,
  text, timestamptz, integer
) is
  'Service-role append for the resource-version WORM ledger. Serializes one lineage, allocates the immediate predecessor/version atomically, and refuses a stale-base append with SQLSTATE P0007 when p_expected_parent_version is supplied.';
$comment$;
end;
$migration$;
