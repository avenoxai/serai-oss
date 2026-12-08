-- First-run starter-content provisioning (PRD operator-activation-loop E1).
--
-- A freshly provisioned workspace booted with an EMPTY catalog: seed.sql + the
-- create_workspace_with_default_project RPC inserted only workspace/project/owner
-- rows, so /app/tools, the install flow, and any first-run wizard had nothing to act
-- on. The starter defaults already existed in @serai/core (createDefaultExtensionCatalog
-- / createDefaultPolicyBundle / the Governed Release Review recipe) but were consumed
-- only by the demo dataset.
--
-- This migration is the production mirror of packages/core/src/starter-content.ts
-- (createStarterCatalog): it provisions the boot-non-empty minimum — >=1 extension
-- catalog entry, >=1 native tool, exactly one ACTIVE policy bundle + rules, >=1 trust
-- preset, and one PUBLISHED recipe + version — for every newly created workspace, at
-- workspace ('global') scope. The TS builder stays the single source of truth for the
-- demo/in-memory path and the canonical shape; this keeps the live hub in step.
--
-- All receipt/version FKs on these tables are nullable, and created_by references
-- agent_identities (none exist at creation), so provisioning needs no receipt-minting
-- and leaves created_by NULL. Idempotent: a no-op if the workspace already has a catalog.

create or replace function public.provision_workspace_starter_content(
  p_workspace_id uuid,
  p_owner_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_bundle_id uuid;
  v_recipe_id uuid;
  v_version_id uuid;
  v_manifest jsonb := $json$
    {
      "version": "serai.recipe.v1",
      "title": "Governed Release Review",
      "description": "Load scoped context, inspect readiness, and ask the connected agent to review a release candidate.",
      "purpose": "Produce a receipt-backed release review plan without letting the hub execute the review itself.",
      "params": [
        {"name": "branch", "type": "string", "required": true, "description": "Branch or SHA to review."},
        {"name": "reportPath", "type": "file", "required": false, "description": "Optional report path supplied by the connected agent."}
      ],
      "requiredContextSources": ["repo"],
      "requiredSkills": ["serai-agent-bootstrap"],
      "requiredTools": [
        {"name": "hub.get_context", "required": true},
        {"name": "github.push_branch", "required": true, "riskLevel": "write"}
      ],
      "requiredConnectors": [{"provider": "composio", "appSlug": "github", "required": true}],
      "approvalPolicy": {"mode": "inherit", "reason": "Release recipes may cross write-risk tool gates."},
      "receiptPolicy": {"mode": "standard", "required": true},
      "outputContract": {"summary": "string", "findings": "array", "receiptIds": "string[]"},
      "retryPolicy": {"maxAttempts": 1},
      "targetSurfaces": ["codex", "cli", "mcp"],
      "steps": [
        {"id": "load-context", "title": "Load scoped context", "type": "context"},
        {"id": "review", "title": "Connected agent reviews release", "type": "manual", "dependsOn": ["load-context"]},
        {"id": "approval-check", "title": "Surface write-risk approval gates", "type": "approval", "dependsOn": ["review"]}
      ]
    }
  $json$::jsonb;
begin
  -- Idempotency: never double-provision a workspace.
  if exists (select 1 from extension_catalog_entries where workspace_id = p_workspace_id) then
    return;
  end if;

  -- 1. Native extension catalog entry (mirrors createDefaultExtensionCatalog's native).
  insert into extension_catalog_entries (
    workspace_id, owner_id, scope, source_type, provider, slug, display_name, description,
    tools, credential_requirements, default_allowlist, descriptor, metadata
  ) values (
    p_workspace_id, p_owner_id, 'global', 'native', 'native', 'hub-native', 'Serai Native Tools',
    'Built-in hub tools exposed through the governed router.',
    $json$[{"slug": "diagnostics", "name": "hub.diagnostics", "namespace": "hub", "description": "Generate a support-safe diagnostics bundle.", "riskLevel": "read", "requiresApproval": false, "inputSchema": {}, "executorBackend": "direct"}]$json$::jsonb,
    '[]'::jsonb, array['diagnostics']::text[], '{}'::jsonb, '{"starter": true}'::jsonb
  );

  -- 2. Native diagnostics tool so the operator has something callable immediately.
  insert into tool_catalog_entries (
    workspace_id, owner_id, scope, provider, provider_tool_slug, namespace, name, description, risk, requires_approval, input_schema
  ) values (
    p_workspace_id, p_owner_id, 'global', 'native', 'diagnostics', 'hub', 'hub.diagnostics',
    'Generate a support-safe diagnostics bundle.', 'read', false, '{}'::jsonb
  );

  -- 3. Exactly one ACTIVE default policy bundle + its rules (mirrors createDefaultPolicyBundle).
  insert into policy_bundles (
    workspace_id, scope, bundle_key, name, version, namespace, description, status
  ) values (
    p_workspace_id, 'global', 'bundle_default_cedar_v1', 'Default Serai policy bundle', '2026-05-20', 'Vegrun',
    'Default Serai policy bundle mirroring legacy requiresApproval behavior.', 'active'
  ) returning id into v_bundle_id;

  insert into policy_rules (workspace_id, scope, bundle_id, rule_key, effect, resource_kind, action_family, cedar_policy) values
    (
      p_workspace_id, 'global', v_bundle_id, 'default.tool.execute.known', 'permit', 'Tool', 'execute',
      'permit(principal, action == Vegrun::Action::"execute", resource)
when { context.knownTool == true && context.role != "none" };'
    ),
    (
      p_workspace_id, 'global', v_bundle_id, 'default.resource.read.viewer_plus', 'permit', '*', 'read',
      'permit(principal, action == Vegrun::Action::"read", resource)
when { context.resourceKind != "Tool" && (context.role == "viewer" || context.role == "operator" || context.role == "editor" || context.role == "admin" || context.role == "owner") };'
    );

  -- 4. Starter trust preset: ask-before on a write-risk connector tool (receipt-less; the
  --    receipt/version FKs are nullable — the app/CLI path mints them on later edits).
  insert into tool_trust_presets (
    workspace_id, owner_id, scope, trust_scope, tool_pattern, risk, decision, reason,
    cedar_policy_id, policy_bundle_key, policy_bundle_version
  ) values (
    p_workspace_id, p_owner_id, 'global', 'workspace', 'github.create_issue', 'write', 'ask_before',
    'Starter rail: route write-risk connector tools through the approval gate.',
    'trust.starter_github_create_issue', 'bundle_trust_starter', '2026-06-16'
  );

  -- 5. One published starter recipe + version (Governed Release Review).
  insert into capability_recipes (
    workspace_id, owner_id, scope, slug, title, description, purpose, status, manifest, published_at, metadata
  ) values (
    p_workspace_id, p_owner_id, 'global', 'governed-release-review', 'Governed Release Review',
    'Load scoped context, inspect readiness, and ask the connected agent to review a release candidate.',
    'Produce a receipt-backed release review plan without letting the hub execute the review itself.',
    'published', v_manifest, now(), '{"starter": true}'::jsonb
  ) returning id into v_recipe_id;

  insert into capability_recipe_versions (
    workspace_id, owner_id, scope, recipe_id, version_number, status, manifest_hash, manifest, source_format, published_at
  ) values (
    p_workspace_id, p_owner_id, 'global', v_recipe_id, 1, 'published', 'starter-governed-release-review-v1', v_manifest, 'object', now()
  ) returning id into v_version_id;

  update capability_recipes set current_version_id = v_version_id where id = v_recipe_id;
end;
$func$;

-- Wire provisioning into the single workspace-creation path. Re-declares the RPC with the
-- same body plus a provisioning call before the return (the live hub creates workspaces
-- only through this function, so this is where first-run provisioning fires).
create or replace function public.create_workspace_with_default_project(
  p_name text,
  p_slug text default null
)
returns table (
  workspace_id uuid,
  workspace_slug text,
  workspace_name text,
  owner_id uuid,
  workspace_created_at timestamptz,
  project_id uuid,
  project_slug text,
  project_name text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid := auth.uid();
  v_name text := nullif(btrim(p_name), '');
  v_seed text;
  v_base_slug text;
  v_slug text;
  v_workspace workspaces%rowtype;
  v_project projects%rowtype;
begin
  if v_owner is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;
  if v_name is null then
    raise exception 'workspace name is required' using errcode = '22023';
  end if;

  v_seed := coalesce(nullif(btrim(p_slug), ''), v_name);
  v_base_slug := lower(v_seed);
  v_base_slug := regexp_replace(v_base_slug, '[^a-z0-9]+', '-', 'g');
  v_base_slug := regexp_replace(v_base_slug, '(^-+)|(-+$)', '', 'g');
  v_base_slug := left(v_base_slug, 48);
  if v_base_slug = '' then
    v_base_slug := 'workspace';
  end if;

  for i in 0..4 loop
    v_slug := case when i = 0 then v_base_slug else left(v_base_slug, 45) || '-' || (i + 1)::text end;
    begin
      insert into workspaces (owner_id, slug, name)
      values (v_owner, v_slug, v_name)
      returning * into v_workspace;
      exit;
    exception
      when unique_violation then
        if i = 4 then
          raise exception 'could not pick a unique slug' using errcode = '23505';
        end if;
    end;
  end loop;

  insert into workspace_members (workspace_id, user_id, role, status, invited_by)
  values (v_workspace.id, v_owner, 'owner', 'active', v_owner);

  insert into projects (workspace_id, owner_id, slug, name)
  values (v_workspace.id, v_owner, 'default', 'Default Project')
  returning * into v_project;

  -- First-run provisioning: boot the workspace non-empty (PRD E1).
  perform public.provision_workspace_starter_content(v_workspace.id, v_owner);

  return query select
    v_workspace.id,
    v_workspace.slug,
    v_workspace.name,
    v_workspace.owner_id,
    v_workspace.created_at,
    v_project.id,
    v_project.slug,
    v_project.name;
end;
$$;

grant execute on function public.create_workspace_with_default_project(text, text) to authenticated, service_role;
