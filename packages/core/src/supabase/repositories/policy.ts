import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowArray,
  getRowNumber,
  getRowObject,
  getRowString,
  isUuid,
  projectScopedRows,
  rowScope,
  scopedRow,
  type DbRecord,
  type SupabaseResult
} from "../row-mappers.js";
import type { PolicyDecisionEvent } from "../../types.js";
import {
  authoredPolicyDecisionCache,
  type PolicyBundleRecord,
  type PolicyRuleRecord,
  type SetPolicyBundleStatusInput
} from "../../policy-authoring.js";

import type { ToolTrustPreset } from "../../types.js";

export function readPolicyBundleRows(ctx: SupabaseStoreContext, workspaceId: string, projectId?: string) {
  return ctx.selectWindowedRows("policy_bundles", "*", (query) =>
    projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
  );
}

export function readPolicyRuleRows(ctx: SupabaseStoreContext, workspaceId: string, projectId?: string) {
  return ctx.selectWindowedRows("policy_rules", "*", (query) =>
    projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
  );
}

export function appendPolicyBundle(ctx: SupabaseStoreContext, bundle: PolicyBundleRecord): PolicyBundleRecord {
  const index = ctx.dataset.policyBundles.findIndex((item) =>
    item.id === bundle.id || (
      item.workspaceId === bundle.workspaceId &&
      item.projectId === bundle.projectId &&
      item.bundleKey === bundle.bundleKey &&
      item.version === bundle.version
    )
  );
  const previous = index >= 0 ? ctx.dataset.policyBundles[index] : undefined;
  if (index >= 0) ctx.dataset.policyBundles[index] = bundle;
  else ctx.dataset.policyBundles.push(bundle);
  if (previous) authoredPolicyDecisionCache.invalidateBundle(previous.bundleKey, previous.version);
  authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
  ctx.enqueue(() => persistPolicyBundle(ctx, bundle));
  return bundle;
}

export async function persistPolicyBundle(ctx: SupabaseStoreContext, bundle: PolicyBundleRecord): Promise<void> {
  const scope = await ctx.resolveScope(bundle.workspaceId, bundle.projectId);
  await ctx.upsert("policy_bundles", {
    id: isUuid(bundle.id) ? bundle.id : deterministicUuid(`policy-bundle:${bundle.id}`),
    ...scopedRow(scope, bundle),
    bundle_key: bundle.bundleKey,
    name: bundle.name,
    version: bundle.version,
    namespace: bundle.namespace,
    status: bundle.status,
    cedar_schema: bundle.cedarSchema ?? {},
    source_receipt_id: bundle.sourceReceiptId && isUuid(ctx.resolveAlias(bundle.sourceReceiptId))
      ? ctx.resolveAlias(bundle.sourceReceiptId)
      : null,
    created_by: bundle.createdBy && isUuid(ctx.resolveAlias(bundle.createdBy))
      ? ctx.resolveAlias(bundle.createdBy)
      : null,
    created_at: bundle.createdAt,
    updated_at: bundle.updatedAt
  }, "id");
}

export function upsertPolicyRule(ctx: SupabaseStoreContext, rule: PolicyRuleRecord): PolicyRuleRecord {
  const index = ctx.dataset.policyRules.findIndex((item) =>
    item.id === rule.id || (item.bundleId === rule.bundleId && item.ruleKey === rule.ruleKey)
  );
  if (index >= 0) ctx.dataset.policyRules[index] = rule;
  else ctx.dataset.policyRules.push(rule);
  const bundle = ctx.dataset.policyBundles.find((item) => item.id === rule.bundleId);
  if (bundle) authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
  else authoredPolicyDecisionCache.invalidateAll();
  ctx.enqueue(() => persistPolicyRule(ctx, rule));
  return rule;
}

export async function persistPolicyRule(ctx: SupabaseStoreContext, rule: PolicyRuleRecord): Promise<void> {
  const scope = await ctx.resolveScope(rule.workspaceId, rule.projectId);
  await ctx.upsert("policy_rules", {
    id: isUuid(rule.id) ? rule.id : deterministicUuid(`policy-rule:${rule.id}`),
    ...scopedRow(scope, rule),
    bundle_id: ctx.resolveAlias(rule.bundleId),
    rule_key: rule.ruleKey,
    effect: rule.effect,
    resource_kind: rule.resourceKind,
    action_family: rule.actionFamily,
    cedar_policy: rule.cedarPolicy,
    metadata: rule.metadata ?? {},
    created_at: rule.createdAt
  }, "bundle_id,rule_key");
}

export function setPolicyBundleStatus(
  ctx: SupabaseStoreContext,
  input: SetPolicyBundleStatusInput
): PolicyBundleRecord {
  const bundle = ctx.dataset.policyBundles.find((item) =>
    item.id === input.bundleId &&
    item.workspaceId === input.workspaceId &&
    item.projectId === input.projectId
  );
  if (!bundle) throw new Error(`Policy bundle ${input.bundleId} not found in scope.`);
  authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
  bundle.status = input.status;
  bundle.updatedAt = input.updatedAt ?? new Date().toISOString();
  authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
  ctx.enqueue(() => persistPolicyBundle(ctx, bundle));
  return bundle;
}

export function appendPolicyDecisionEvent(ctx: SupabaseStoreContext, event: PolicyDecisionEvent): PolicyDecisionEvent {
  const index = ctx.dataset.policyDecisionEvents.findIndex((item) => item.id === event.id);
  if (index >= 0) {
    ctx.dataset.policyDecisionEvents[index] = event;
  } else {
    ctx.dataset.policyDecisionEvents.push(event);
  }
  ctx.enqueue(() => persistPolicyDecisionEvent(ctx, event));
  return event;
}

export async function persistPolicyDecisionEvent(ctx: SupabaseStoreContext, event: PolicyDecisionEvent) {
  const workspaceId = ctx.resolveAlias(event.workspaceId);
  const projectId = event.projectId ? ctx.resolveAlias(event.projectId) : undefined;
  const scope = event.actorId
    ? await ctx.resolveActorRefs({ workspaceId, projectId, actorId: event.actorId })
    : await ctx.resolveScope(workspaceId, projectId);
  const actorId = "actorId" in scope && typeof (scope as { actorId?: unknown }).actorId === "string"
    ? (scope as { actorId: string }).actorId
    : undefined;
  const sessionId = event.sessionId && actorId ? await ctx.resolveSessionId(scope, actorId, event.sessionId) : undefined;
  // policy_decision_events is a workspace/project/scope-scoped event log; it has no
  // owner_id column (unlike owner-scoped resources), so drop the owner_id that the
  // shared scopedRow() helper injects. Writing it errors with "column does not exist".
  const { owner_id: _ownerId, ...scopedColumns } = scopedRow(scope, event);
  ctx.recordStoreWrite("policy_decision_events", "upsert");
  const { data, error } = await ctx.client
    .from("policy_decision_events")
    .upsert({
      id: isUuid(event.id) ? event.id : deterministicUuid(`policy-decision:${event.id}`),
      ...scopedColumns,
      actor_id: actorId && isUuid(actorId) ? actorId : null,
      session_id: sessionId ?? null,
      bundle_key: event.bundleKey,
      bundle_version: event.bundleVersion,
      decision: event.decision,
      resource_kind: event.resourceKind,
      resource_id: event.resourceId,
      action_family: event.actionFamily,
      risk_level: event.riskLevel ?? null,
      matched_policy_ids: event.matchedPolicyIds,
      sliced_policy_ids: event.slicedPolicyIds,
      evaluation_ms: event.evaluationMs,
      input_hash: event.inputHash ?? null,
      metadata: event.metadata ?? {},
      created_at: event.createdAt,
      expires_at: event.expiresAt
    }, { onConflict: "id" })
    .select("*")
    .single() as SupabaseResult<DbRecord>;
  if (error) throw new Error(`policy_decision_events upsert failed: ${error.message}`);
  if (data) mutatePolicyDecisionEvent(ctx, event, data);
}

function mutatePolicyDecisionEvent(ctx: SupabaseStoreContext, event: PolicyDecisionEvent, row: DbRecord) {
  const previousId = event.id;
  const stored = mapPolicyDecisionEventRow(row);
  Object.assign(event, stored);
  ctx.idAliases.set(previousId, stored.id);
  const index = ctx.dataset.policyDecisionEvents.findIndex((item) => item.id === previousId || item.id === stored.id);
  if (index >= 0) {
    ctx.dataset.policyDecisionEvents[index] = event;
  } else {
    ctx.dataset.policyDecisionEvents.push(event);
  }
}

export function mapPolicyDecisionEventRow(row: DbRecord): PolicyDecisionEvent {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: getRowString(row, "actor_id"),
    sessionId: getRowString(row, "session_id"),
    bundleKey: String(row.bundle_key),
    bundleVersion: String(row.bundle_version),
    decision: String(row.decision) as PolicyDecisionEvent["decision"],
    resourceKind: String(row.resource_kind) as PolicyDecisionEvent["resourceKind"],
    resourceId: String(row.resource_id),
    actionFamily: String(row.action_family),
    riskLevel: getRowString(row, "risk_level") as PolicyDecisionEvent["riskLevel"],
    matchedPolicyIds: getRowArray(row, "matched_policy_ids"),
    slicedPolicyIds: getRowArray(row, "sliced_policy_ids"),
    evaluationMs: getRowNumber(row, "evaluation_ms"),
    inputHash: getRowString(row, "input_hash"),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    metadata: getRowObject(row, "metadata")
  };
}

// --- Tool trust presets (mode/risk gates layered over Cedar), from misc-leaves ---

const TOOL_TRUST_PRESET_CONFLICT_TARGET =
  "workspace_id,project_id,trust_scope,role_scope,actor_id,surface,session_id,tool_pattern,risk";

export function appendToolTrustPreset(ctx: SupabaseStoreContext, preset: ToolTrustPreset): ToolTrustPreset {
  const index = ctx.dataset.toolTrustPresets.findIndex((item) => item.id === preset.id);
  if (index >= 0) {
    ctx.dataset.toolTrustPresets[index] = preset;
  } else {
    ctx.dataset.toolTrustPresets.push(preset);
  }
  ctx.enqueue(() => persistToolTrustPreset(ctx, preset));
  return preset;
}

export async function persistToolTrustPreset(ctx: SupabaseStoreContext, preset: ToolTrustPreset) {
  const scope = await ctx.resolveScope(preset.workspaceId, preset.projectId);
  const resourceScope = { ...preset, scope: preset.projectId ? "project" as const : "global" as const };
  await ctx.upsert("tool_trust_presets", {
    id: isUuid(preset.id) ? preset.id : deterministicUuid(`tool-trust-preset:${preset.id}`),
    ...scopedRow(scope, resourceScope),
    owner_id: scope.ownerId,
    trust_scope: preset.scope,
    role_scope: preset.roleScope ?? null,
    actor_id: preset.actorId && isUuid(ctx.resolveAlias(preset.actorId)) ? ctx.resolveAlias(preset.actorId) : null,
    surface: preset.surface ?? null,
    session_id: preset.sessionId && isUuid(ctx.resolveAlias(preset.sessionId)) ? ctx.resolveAlias(preset.sessionId) : null,
    tool_pattern: preset.toolPattern,
    risk: preset.riskLevel ?? null,
    decision: preset.decision,
    reason: preset.reason,
    expires_at: preset.expiresAt ?? null,
    created_by: preset.createdBy && isUuid(ctx.resolveAlias(preset.createdBy)) ? ctx.resolveAlias(preset.createdBy) : null,
    cedar_policy_id: preset.cedarPolicyId,
    policy_bundle_key: preset.policyBundleKey,
    policy_bundle_version: preset.policyBundleVersion,
    policy_bundle_version_id: preset.policyBundleResourceVersionId && isUuid(ctx.resolveAlias(preset.policyBundleResourceVersionId))
      ? ctx.resolveAlias(preset.policyBundleResourceVersionId)
      : null,
    receipt_id: preset.receiptId && isUuid(ctx.resolveAlias(preset.receiptId)) ? ctx.resolveAlias(preset.receiptId) : null,
    metadata: preset.metadata ?? {},
    created_at: preset.createdAt,
    updated_at: preset.updatedAt
  }, TOOL_TRUST_PRESET_CONFLICT_TARGET);
}
