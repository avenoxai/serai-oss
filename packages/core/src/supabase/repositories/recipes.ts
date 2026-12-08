import type { SupabaseStoreContext } from "../context.js";
import {
  assertRowScopeUnchanged,
  deterministicUuid,
  getRowNumber,
  getRowObject,
  getRowString,
  hydratePrincipalRef,
  isUuid,
  rowScope,
  rowScopeBindingRefusal,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import { enqueueOptimisticWrite, trackOptimisticRecord } from "./workspace.js";
import type {
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  RecipeRunPlan,
  UUID
} from "../../types.js";

export function appendRecipe(ctx: SupabaseStoreContext, recipe: CapabilityRecipe): CapabilityRecipe {
  const index = ctx.dataset.recipes.findIndex((item) => item.id === recipe.id);
  const previous = index >= 0 ? ctx.dataset.recipes[index] : undefined;
  if (index >= 0) {
    ctx.dataset.recipes[index] = recipe;
  } else {
    ctx.dataset.recipes.push(recipe);
  }
  // B9: while importRecipe is capturing, defer the durable persist so it can be re-ordered
  // FK-safely (recipe-null-pointer first, version, then real pointer). In-memory stays full.
  if (ctx.recipeImportCapture) {
    ctx.recipeImportCapture.recipe = recipe;
    return recipe;
  }
  trackOptimisticRecord(recipe, previous);
  enqueueOptimisticWrite(ctx, ctx.dataset.recipes, recipe, () => persistRecipe(ctx, recipe));
  return recipe;
}

export function appendRecipeVersion(ctx: SupabaseStoreContext, version: CapabilityRecipeVersion): CapabilityRecipeVersion {
  const index = ctx.dataset.recipeVersions.findIndex((item) => item.id === version.id);
  if (index >= 0) {
    ctx.dataset.recipeVersions[index] = version;
  } else {
    ctx.dataset.recipeVersions.push(version);
  }
  // B9: while importRecipe is capturing, defer the durable persist so it lands AFTER the recipe
  // row exists (recipe_id FK target), not before it.
  if (ctx.recipeImportCapture) {
    ctx.recipeImportCapture.version = version;
    return version;
  }
  ctx.enqueue(() => persistRecipeVersion(ctx, version));
  return version;
}

export function appendRecipeRunPlan(ctx: SupabaseStoreContext, plan: RecipeRunPlan): RecipeRunPlan {
  const index = ctx.dataset.recipeRunPlans.findIndex((item) => item.id === plan.id);
  if (index >= 0) {
    ctx.dataset.recipeRunPlans[index] = plan;
  } else {
    ctx.dataset.recipeRunPlans.push(plan);
  }
  ctx.enqueue(() => persistRecipeRunPlan(ctx, plan));
  return plan;
}

export function appendAgentTemplate(ctx: SupabaseStoreContext, template: AgentTemplate): AgentTemplate {
  const index = ctx.dataset.agentTemplates.findIndex((item) => item.id === template.id);
  const previous = index >= 0 ? ctx.dataset.agentTemplates[index] : undefined;
  if (index >= 0) {
    ctx.dataset.agentTemplates[index] = template;
  } else {
    ctx.dataset.agentTemplates.push(template);
  }
  // B12: while importAgentTemplate is capturing, defer the durable persist so it can be re-ordered
  // FK-safely (template-null-pointer first, version, then real pointer). In-memory stays full.
  if (ctx.agentTemplateImportCapture) {
    ctx.agentTemplateImportCapture.template = template;
    return template;
  }
  trackOptimisticRecord(template, previous);
  enqueueOptimisticWrite(ctx, ctx.dataset.agentTemplates, template, () => persistAgentTemplate(ctx, template));
  return template;
}

export function appendAgentTemplateVersion(ctx: SupabaseStoreContext, version: AgentTemplateVersion): AgentTemplateVersion {
  const index = ctx.dataset.agentTemplateVersions.findIndex((item) => item.id === version.id);
  if (index >= 0) {
    ctx.dataset.agentTemplateVersions[index] = version;
  } else {
    ctx.dataset.agentTemplateVersions.push(version);
  }
  // B12: while importAgentTemplate is capturing, defer the durable persist so it lands AFTER the
  // template row exists (template_id FK target), not before it.
  if (ctx.agentTemplateImportCapture) {
    ctx.agentTemplateImportCapture.version = version;
    return version;
  }
  ctx.enqueue(() => persistAgentTemplateVersion(ctx, version));
  return version;
}

export function appendAgentTemplateInstall(ctx: SupabaseStoreContext, install: AgentTemplateInstall): AgentTemplateInstall {
  const index = ctx.dataset.agentTemplateInstalls.findIndex((item) => item.id === install.id);
  if (index >= 0) {
    ctx.dataset.agentTemplateInstalls[index] = install;
  } else {
    ctx.dataset.agentTemplateInstalls.push(install);
  }
  ctx.enqueue(() => persistAgentTemplateInstall(ctx, install));
  return install;
}

export async function persistRecipe(
  ctx: SupabaseStoreContext,
  recipe: CapabilityRecipe,
  options: { currentVersionId?: UUID | null } = {}
) {
  const scope = await ctx.resolveScope(recipe.workspaceId, recipe.projectId);
  // B9 — the live recipe/version FK pair is circular and non-deferrable:
  //   capability_recipes.current_version_id   -> capability_recipe_versions(id)  [nullable]
  //   capability_recipe_versions.recipe_id    -> capability_recipes(id)          [NOT NULL]
  // importRecipe threads it by first upserting the recipe with a NULL pointer
  // (options.currentVersionId === null), then the version, then re-upserting the recipe with the
  // real pointer. When options.currentVersionId is omitted we fall back to the recipe's own
  // currentVersionId (the legacy full-pointer write, still used for re-imports/updates).
  const currentVersionId =
    options.currentVersionId === null
      ? null
      : (() => {
          const target = options.currentVersionId ?? recipe.currentVersionId;
          return target && isUuid(ctx.resolveAlias(target)) ? ctx.resolveAlias(target) : null;
        })();
  // Import accepts a caller-chosen id and the dataset it is checked against holds only the
  // caller's workspace, so another workspace's row is invisible there. The upsert conflicts on
  // `id` and would move that row here; a project/global change inside one workspace stays allowed.
  const rowId = isUuid(recipe.id) ? recipe.id : deterministicUuid(`recipe:${recipe.id}`);
  await assertRowScopeUnchanged(ctx, {
    table: "capability_recipes",
    id: rowId,
    bound: { workspace_id: scope.workspaceId },
    refusal: () => rowScopeBindingRefusal("Recipe", recipe.id, "workspace")
  });
  await ctx.upsert("capability_recipes", {
    id: rowId,
    ...scopedRow(scope, recipe),
    owner_id: scope.ownerId,
    slug: recipe.slug,
    title: recipe.title,
    description: recipe.description,
    purpose: recipe.purpose,
    status: recipe.status,
    current_version_id: currentVersionId,
    manifest: recipe.manifest,
    created_by: recipe.createdBy && isUuid(ctx.resolveAlias(recipe.createdBy)) ? ctx.resolveAlias(recipe.createdBy) : null,
    receipt_id: recipe.receiptId && isUuid(ctx.resolveAlias(recipe.receiptId)) ? ctx.resolveAlias(recipe.receiptId) : null,
    metadata: recipe.metadata ?? {},
    created_at: recipe.createdAt,
    updated_at: recipe.updatedAt,
    published_at: recipe.publishedAt ?? null,
    archived_at: recipe.archivedAt ?? null
  });
}

export async function persistRecipeVersion(ctx: SupabaseStoreContext, version: CapabilityRecipeVersion) {
  const scope = await ctx.resolveScope(version.workspaceId, version.projectId);
  await ctx.upsert("capability_recipe_versions", {
    id: isUuid(version.id) ? version.id : deterministicUuid(`recipe-version:${version.id}`),
    ...scopedRow(scope, version),
    owner_id: scope.ownerId,
    recipe_id: isUuid(ctx.resolveAlias(version.recipeId)) ? ctx.resolveAlias(version.recipeId) : deterministicUuid(`recipe:${version.recipeId}`),
    version_number: version.versionNumber,
    status: version.status,
    manifest_hash: version.manifestHash,
    manifest: version.manifest,
    source_format: version.sourceFormat,
    source_receipt_id: version.sourceReceiptId && isUuid(ctx.resolveAlias(version.sourceReceiptId)) ? ctx.resolveAlias(version.sourceReceiptId) : null,
    created_by: version.createdBy && isUuid(ctx.resolveAlias(version.createdBy)) ? ctx.resolveAlias(version.createdBy) : null,
    created_at: version.createdAt,
    published_at: version.publishedAt ?? null
  });
}

export async function persistRecipeRunPlan(ctx: SupabaseStoreContext, plan: RecipeRunPlan) {
  const scope = await ctx.resolveScope(plan.workspaceId, plan.projectId);
  await ctx.upsert("recipe_run_plans", {
    id: isUuid(plan.id) ? plan.id : deterministicUuid(`recipe-run-plan:${plan.id}`),
    ...scopedRow(scope, plan),
    owner_id: scope.ownerId,
    recipe_id: isUuid(ctx.resolveAlias(plan.recipeId)) ? ctx.resolveAlias(plan.recipeId) : deterministicUuid(`recipe:${plan.recipeId}`),
    recipe_version_id: isUuid(ctx.resolveAlias(plan.recipeVersionId)) ? ctx.resolveAlias(plan.recipeVersionId) : deterministicUuid(`recipe-version:${plan.recipeVersionId}`),
    run_id: isUuid(ctx.resolveAlias(plan.runId)) ? ctx.resolveAlias(plan.runId) : null,
    actor_id: plan.actorId && isUuid(ctx.resolveAlias(plan.actorId)) ? ctx.resolveAlias(plan.actorId) : null,
    surface: plan.surface,
    status: plan.status,
    manifest_hash: plan.manifestHash,
    param_values: plan.paramValues,
    readiness: plan.readiness,
    step_plan: plan.stepPlan,
    approval_id: plan.approvalId && isUuid(ctx.resolveAlias(plan.approvalId)) ? ctx.resolveAlias(plan.approvalId) : null,
    receipt_id: plan.receiptId && isUuid(ctx.resolveAlias(plan.receiptId)) ? ctx.resolveAlias(plan.receiptId) : null,
    metadata: plan.metadata ?? {},
    created_at: plan.createdAt
  });
}

export async function persistAgentTemplate(
  ctx: SupabaseStoreContext,
  template: AgentTemplate,
  options: { currentVersionId?: UUID | null } = {}
) {
  const scope = await ctx.resolveScope(template.workspaceId, template.projectId);
  // B12 — the live agent_template/version FK pair is circular and non-deferrable:
  //   agent_templates.current_version_id    -> agent_template_versions(id)  [nullable]
  //   agent_template_versions.template_id   -> agent_templates(id)          [NOT NULL]
  // importAgentTemplate threads it by first upserting the template with a NULL pointer
  // (options.currentVersionId === null), then the version, then re-upserting the template with the
  // real pointer. When options.currentVersionId is omitted we fall back to the template's own
  // currentVersionId (the legacy full-pointer write, still used for re-imports/updates).
  const currentVersionId =
    options.currentVersionId === null
      ? null
      : (() => {
          const target = options.currentVersionId ?? template.currentVersionId;
          return target && isUuid(ctx.resolveAlias(target)) ? ctx.resolveAlias(target) : null;
        })();
  // Import accepts a caller-chosen id and the dataset it is checked against holds only the
  // caller's workspace, so another workspace's row is invisible there. The upsert conflicts on
  // `id` and would move that row here; a project/global change inside one workspace stays allowed.
  const rowId = isUuid(template.id) ? template.id : deterministicUuid(`agent-template:${template.id}`);
  await assertRowScopeUnchanged(ctx, {
    table: "agent_templates",
    id: rowId,
    bound: { workspace_id: scope.workspaceId },
    refusal: () => rowScopeBindingRefusal("Agent template", template.id, "workspace")
  });
  await ctx.upsert("agent_templates", {
    id: rowId,
    ...scopedRow(scope, template),
    owner_id: scope.ownerId,
    slug: template.slug,
    display_name: template.displayName,
    description: template.description,
    status: template.status,
    current_version_id: currentVersionId,
    manifest: template.manifest,
    created_by: template.createdBy && isUuid(ctx.resolveAlias(template.createdBy)) ? ctx.resolveAlias(template.createdBy) : null,
    receipt_id: template.receiptId && isUuid(ctx.resolveAlias(template.receiptId)) ? ctx.resolveAlias(template.receiptId) : null,
    metadata: template.metadata ?? {},
    created_at: template.createdAt,
    updated_at: template.updatedAt,
    published_at: template.publishedAt ?? null,
    archived_at: template.archivedAt ?? null
  });
}

export async function persistAgentTemplateVersion(ctx: SupabaseStoreContext, version: AgentTemplateVersion) {
  const scope = await ctx.resolveScope(version.workspaceId, version.projectId);
  await ctx.upsert("agent_template_versions", {
    id: isUuid(version.id) ? version.id : deterministicUuid(`agent-template-version:${version.id}`),
    ...scopedRow(scope, version),
    owner_id: scope.ownerId,
    template_id: isUuid(ctx.resolveAlias(version.templateId)) ? ctx.resolveAlias(version.templateId) : deterministicUuid(`agent-template:${version.templateId}`),
    version_number: version.versionNumber,
    status: version.status,
    manifest_hash: version.manifestHash,
    manifest: version.manifest,
    source_format: version.sourceFormat,
    source_receipt_id: version.sourceReceiptId && isUuid(ctx.resolveAlias(version.sourceReceiptId)) ? ctx.resolveAlias(version.sourceReceiptId) : null,
    created_by: version.createdBy && isUuid(ctx.resolveAlias(version.createdBy)) ? ctx.resolveAlias(version.createdBy) : null,
    created_at: version.createdAt,
    published_at: version.publishedAt ?? null
  });
}

export async function persistAgentTemplateInstall(ctx: SupabaseStoreContext, install: AgentTemplateInstall) {
  const scope = await ctx.resolveScope(install.workspaceId, install.projectId);
  await ctx.upsert("agent_template_installs", {
    id: isUuid(install.id) ? install.id : deterministicUuid(`agent-template-install:${install.id}`),
    ...scopedRow(scope, install),
    owner_id: scope.ownerId,
    template_id: isUuid(ctx.resolveAlias(install.templateId)) ? ctx.resolveAlias(install.templateId) : deterministicUuid(`agent-template:${install.templateId}`),
    template_version_id: isUuid(ctx.resolveAlias(install.templateVersionId)) ? ctx.resolveAlias(install.templateVersionId) : deterministicUuid(`agent-template-version:${install.templateVersionId}`),
    actor_id: install.actorId && isUuid(ctx.resolveAlias(install.actorId)) ? ctx.resolveAlias(install.actorId) : null,
    surface: install.surface,
    status: install.status,
    resolved_resources: install.resolvedResources ?? {},
    pending_credentials: install.pendingCredentials ?? [],
    receipt_id: install.receiptId && isUuid(ctx.resolveAlias(install.receiptId)) ? ctx.resolveAlias(install.receiptId) : null,
    metadata: install.metadata ?? {},
    installed_at: install.installedAt ?? null,
    created_at: install.createdAt,
    updated_at: install.updatedAt
  });
}

export const mapRecipeRow = (row: DbRecord): CapabilityRecipe => ({
  ...rowScope(row),
  id: String(row.id),
  slug: String(row.slug),
  title: String(row.title),
  description: String(row.description),
  purpose: String(row.purpose),
  status: String(row.status) as CapabilityRecipe["status"],
  currentVersionId: getRowString(row, "current_version_id"),
  manifest: getRowObject(row, "manifest") as unknown as CapabilityRecipe["manifest"],
  createdBy: getRowString(row, "created_by") ?? "",
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
  publishedAt: getRowString(row, "published_at"),
  archivedAt: getRowString(row, "archived_at"),
  receiptId: getRowString(row, "receipt_id"),
  metadata: getRowObject(row, "metadata")
});

export const mapRecipeVersionRow = (row: DbRecord): CapabilityRecipeVersion => ({
  ...rowScope(row),
  id: String(row.id),
  recipeId: String(row.recipe_id),
  versionNumber: getRowNumber(row, "version_number", 1),
  status: String(row.status) as CapabilityRecipeVersion["status"],
  manifestHash: String(row.manifest_hash),
  manifest: getRowObject(row, "manifest") as unknown as CapabilityRecipeVersion["manifest"],
  sourceFormat: String(row.source_format ?? "object") as CapabilityRecipeVersion["sourceFormat"],
  sourceReceiptId: getRowString(row, "source_receipt_id"),
  createdBy: getRowString(row, "created_by") ?? "",
  createdAt: String(row.created_at),
  publishedAt: getRowString(row, "published_at")
});

export const mapRecipeRunPlanRow = (row: DbRecord): RecipeRunPlan => ({
  ...rowScope(row),
  id: String(row.id),
  recipeId: String(row.recipe_id),
  recipeVersionId: String(row.recipe_version_id),
  runId: String(row.run_id),
  actorId: String(row.actor_id),
  surface: String(row.surface) as RecipeRunPlan["surface"],
  status: String(row.status) as RecipeRunPlan["status"],
  manifestHash: String(row.manifest_hash),
  paramValues: getRowObject(row, "param_values"),
  readiness: getRowObject(row, "readiness") as unknown as RecipeRunPlan["readiness"],
  stepPlan: Array.isArray(row.step_plan) ? row.step_plan as RecipeRunPlan["stepPlan"] : [],
  approvalId: getRowString(row, "approval_id"),
  receiptId: getRowString(row, "receipt_id"),
  createdAt: String(row.created_at),
  metadata: getRowObject(row, "metadata")
});

export const mapAgentTemplateRow = (row: DbRecord): AgentTemplate => ({
  ...rowScope(row),
  id: String(row.id),
  slug: String(row.slug),
  displayName: String(row.display_name),
  description: String(row.description),
  status: String(row.status) as AgentTemplate["status"],
  currentVersionId: getRowString(row, "current_version_id"),
  manifest: getRowObject(row, "manifest") as unknown as AgentTemplate["manifest"],
  createdBy: hydratePrincipalRef(getRowString(row, "created_by")),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
  publishedAt: getRowString(row, "published_at"),
  archivedAt: getRowString(row, "archived_at"),
  receiptId: getRowString(row, "receipt_id"),
  metadata: getRowObject(row, "metadata")
});

export const mapAgentTemplateVersionRow = (row: DbRecord): AgentTemplateVersion => ({
  ...rowScope(row),
  id: String(row.id),
  templateId: String(row.template_id),
  versionNumber: getRowNumber(row, "version_number", 1),
  status: String(row.status) as AgentTemplateVersion["status"],
  manifestHash: String(row.manifest_hash),
  manifest: getRowObject(row, "manifest") as unknown as AgentTemplateVersion["manifest"],
  sourceFormat: String(row.source_format ?? "object") as AgentTemplateVersion["sourceFormat"],
  sourceReceiptId: getRowString(row, "source_receipt_id"),
  createdBy: hydratePrincipalRef(getRowString(row, "created_by")),
  createdAt: String(row.created_at),
  publishedAt: getRowString(row, "published_at")
});

export const mapAgentTemplateInstallRow = (row: DbRecord): AgentTemplateInstall => ({
  ...rowScope(row),
  id: String(row.id),
  templateId: String(row.template_id),
  templateVersionId: String(row.template_version_id),
  actorId: hydratePrincipalRef(getRowString(row, "actor_id")),
  surface: String(row.surface) as AgentTemplateInstall["surface"],
  status: String(row.status) as AgentTemplateInstall["status"],
  resolvedResources: getRowObject(row, "resolved_resources") as unknown as AgentTemplateInstall["resolvedResources"],
  pendingCredentials: Array.isArray(row.pending_credentials)
    ? row.pending_credentials as AgentTemplateInstall["pendingCredentials"]
    : [],
  installedAt: getRowString(row, "installed_at"),
  receiptId: getRowString(row, "receipt_id"),
  metadata: getRowObject(row, "metadata"),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at)
});
