-- Read-cost fix for the versionLedger hydration diet: hydration needs the HEAD version of every
-- (workspace, kind, resource) lineage, not the whole WORM ledger. This is a pure projection over
-- resource_versions: no state, backfill, or triggers, and the guarded tables stay untouched.
-- resource_versions_workspace_resource_idx matches the DISTINCT ON ordering exactly.
-- security_invoker keeps base-table RLS authoritative for non-service readers.

create or replace view public.resource_version_heads
with (security_invoker = true) as
select distinct on (workspace_id, resource_kind, resource_id)
  *
from public.resource_versions
order by workspace_id, resource_kind, resource_id, version desc;

comment on view public.resource_version_heads is
  'Head (latest) resource_versions row per (workspace_id, resource_kind, resource_id) lineage. Projection only — the WORM ledger remains the system of record.';

grant select on public.resource_version_heads to authenticated, service_role;
