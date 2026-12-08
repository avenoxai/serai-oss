alter table tool_catalog_entries
  add column if not exists status text not null default 'active'
    check (status in ('active', 'disabled', 'needs_credentials', 'degraded'));

alter table tool_catalog_entries
  add column if not exists allowed_surfaces text[];

create index if not exists tool_catalog_entries_scope_status_idx
  on tool_catalog_entries(workspace_id, project_id, status);
