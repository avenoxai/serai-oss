-- Add workspace-leading indexes for the SupabaseHubStore refresh hot path.
-- The refresh queries always filter by workspace_id and then by project_id/null
-- for project-scoped resources, so keep workspace_id first.

create index if not exists agent_identities_workspace_project_idx
  on public.agent_identities(workspace_id, project_id);

create index if not exists sessions_workspace_project_idx
  on public.sessions(workspace_id, project_id);

create index if not exists resource_permissions_workspace_project_idx
  on public.resource_permissions(workspace_id, project_id);

create index if not exists document_revisions_workspace_project_idx
  on public.document_revisions(workspace_id, project_id);

create index if not exists document_index_jobs_workspace_project_idx
  on public.document_index_jobs(workspace_id, project_id);

create index if not exists capability_recipe_versions_workspace_project_idx
  on public.capability_recipe_versions(workspace_id, project_id);

create index if not exists recipe_run_plans_workspace_project_idx
  on public.recipe_run_plans(workspace_id, project_id);

create index if not exists goal_resource_links_workspace_project_idx
  on public.goal_resource_links(workspace_id, project_id);

create index if not exists resource_share_grants_workspace_idx
  on public.resource_share_grants(workspace_id);
