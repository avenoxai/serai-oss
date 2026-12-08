-- The TS sharing layer (shareableResourceKinds) treats 'document' as a first-class
-- shareable kind and the hub store auto-marks every new document with a seat audience,
-- but the four sharing tables' resource_kind CHECKs were never widened past the
-- original Batch-3 list. On the live Supabase store every document binding upsert has
-- been failing the CHECK (persistResourceMarking throws), so document markings were
-- silently lost and dual-read fell back to the legacy scope — documents intended
-- seat-private read as project-/workspace-shared. Promotions, share grants, and
-- contributor records for documents failed the same way.
--
-- Widen the CHECKs to the full TS kind list, then make existing documents' legacy
-- scope explicit, mirroring the 20260521 backfill that covered the other kinds.

alter table resource_scope_bindings drop constraint if exists resource_scope_bindings_resource_kind_check;
alter table resource_scope_bindings
  add constraint resource_scope_bindings_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_share_grants drop constraint if exists resource_share_grants_resource_kind_check;
alter table resource_share_grants
  add constraint resource_share_grants_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_promotions drop constraint if exists resource_promotions_resource_kind_check;
alter table resource_promotions
  add constraint resource_promotions_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

alter table resource_contributors drop constraint if exists resource_contributors_resource_kind_check;
alter table resource_contributors
  add constraint resource_contributors_resource_kind_check check (
    resource_kind in ('memory', 'skill', 'receipt', 'tool', 'context-source', 'document', 'fact', 'integration', 'mcp-connection')
  );

-- Backfill: explicit legacy-scope audience for documents that predate this fix. These
-- rows keep the visibility users already observed (their binding inserts were failing,
-- so they have been reading as shared); only documents created after this migration
-- get the seat default (seat-private unless the seat's position says otherwise).
-- documents_scope_check guarantees scope='project' rows carry a project_id, so the
-- audience-target CHECK is satisfied.
insert into resource_scope_bindings (workspace_id, resource_kind, resource_id, audience, project_id, created_at, updated_at)
select workspace_id, 'document', id::text,
  case when scope = 'project' then 'project-shared' else 'workspace-shared' end,
  project_id, now(), now()
from documents
on conflict (workspace_id, resource_kind, resource_id) do nothing;
