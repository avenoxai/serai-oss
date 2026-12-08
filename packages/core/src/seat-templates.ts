import { randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess } from "./access.js";
import { hasSeatPermission, permissionsForSeatRole, riskRank, seatRoleRank } from "./policy.js";
import { createReceipt, sha256 } from "./receipt.js";
import { inviteWorkspaceMember } from "./members.js";
import { modeToAudience, normalizeSharingMode } from "./sharing/modes.js";
import type { ToolTrustPresetInput, ToolTrustPresetPlan } from "./trust-presets.js";
import type {
  EffectiveSeatPolicy,
  HubDataset,
  PermissionLevel,
  ResourceAudience,
  ResourceScope,
  RiskLevel,
  SeatRole,
  SeatTemplate,
  SeatTemplateCapabilities,
  SeatTemplateSource,
  SeatTemplateStatus,
  SeatTemplateToolDefault,
  ToolCallReceipt,
  UUID,
  WorkspaceMember
} from "./types.js";

// Owner is never assignable through a template; workspace ownership is controlled by
// workspaces.ownerId, mirroring members.assertAssignableRole.
export const assignableSeatRoles: SeatRole[] = ["admin", "editor", "operator", "viewer"];

function clampRisk(target: RiskLevel, ceiling: RiskLevel): RiskLevel {
  return riskRank(target) <= riskRank(ceiling) ? target : ceiling;
}

// --- Role-derived defaults -------------------------------------------------------
// A template's defaults start from what the base role already implies. Capabilities
// only ever AND down to the role floor (a position can tighten, never escalate).

export function roleCapabilityDefaults(role: SeatRole): SeatTemplateCapabilities {
  return {
    canRegisterMcp: hasSeatPermission(role, "admin"),
    canEnableConnectors: hasSeatPermission(role, "admin"),
    canAddSkills: hasSeatPermission(role, "write"),
    canApproveRequests: hasGovernancePrivilege(role),
    canManageMembers: hasSeatPermission(role, "admin"),
    canShareWorkspaceWide: hasGovernancePrivilege(role)
  };
}

export function riskCeilingForRole(role: SeatRole): RiskLevel {
  switch (role) {
    case "owner":
    case "admin":
      return "destructive";
    case "editor":
      return "external";
    case "operator":
      return "write";
    case "viewer":
    default:
      return "read";
  }
}

export function defaultAudienceForRole(role: SeatRole): ResourceAudience {
  return hasSeatPermission(role, "write") ? "project-shared" : "seat-private";
}

// Capabilities the template may grant, clamped so they never exceed the base role.
function clampCapabilities(role: SeatRole, requested?: Partial<SeatTemplateCapabilities>): SeatTemplateCapabilities {
  const ceiling = roleCapabilityDefaults(role);
  const desired = { ...ceiling, ...(requested ?? {}) };
  return {
    canRegisterMcp: desired.canRegisterMcp && ceiling.canRegisterMcp,
    canEnableConnectors: desired.canEnableConnectors && ceiling.canEnableConnectors,
    canAddSkills: desired.canAddSkills && ceiling.canAddSkills,
    canApproveRequests: desired.canApproveRequests && ceiling.canApproveRequests,
    canManageMembers: desired.canManageMembers && ceiling.canManageMembers,
    canShareWorkspaceWide: desired.canShareWorkspaceWide && ceiling.canShareWorkspaceWide
  };
}

// Default audience is clamped to what the role may grant without an approval step:
// workspace-shared (which markResourceAudienceOnStore would apply directly, bypassing
// the promotion gate) is only allowed when the position can share workspace-wide.
function clampAudience(audience: ResourceAudience, capabilities: SeatTemplateCapabilities): ResourceAudience {
  if (audience === "workspace-shared" && !capabilities.canShareWorkspaceWide) return "project-shared";
  return audience;
}

function workspaceDefaultAudience(
  dataset: Pick<HubDataset, "workspaces">,
  workspaceId: UUID,
  role: SeatRole,
  options?: { projectId?: UUID }
): ResourceAudience {
  const mode = normalizeSharingMode(dataset.workspaces.find((workspace) => workspace.id === workspaceId)?.defaultSharingMode);
  const audience = clampAudience(modeToAudience(mode), roleCapabilityDefaults(role));
  if (audience === "seat-crew") return "seat-private";
  if (audience === "project-shared") {
    if (!options?.projectId) return "seat-private";
    if (!hasSeatPermission(role, "write")) return "seat-private";
  }
  return audience;
}

// Generates sensible tool allow/ask/deny defaults from a risk ceiling: any risk band
// above the ceiling is hard-denied (`never_allow`), external/destructive at-or-below
// the ceiling are gated behind approval (`ask_before`). read/write stay ungated.
export function defaultToolDefaultsForCeiling(riskCeiling: RiskLevel): SeatTemplateToolDefault[] {
  const ceilingRank = riskRank(riskCeiling);
  const defaults: SeatTemplateToolDefault[] = [];
  // write/external/destructive above the ceiling are hard-denied; external/destructive
  // at-or-below the ceiling are approval-gated; write at-or-below and read stay ungated.
  for (const risk of ["write", "external", "destructive"] as RiskLevel[]) {
    if (riskRank(risk) > ceilingRank) {
      defaults.push({
        toolPattern: "*",
        riskLevel: risk,
        decision: "never_allow",
        reason: `${risk} tools exceed this position's ${riskCeiling} risk ceiling.`
      });
    } else if (risk === "external" || risk === "destructive") {
      defaults.push({
        toolPattern: "*",
        riskLevel: risk,
        decision: "ask_before",
        reason: `${risk} tools require an approval gate for this position.`
      });
    }
  }
  return defaults;
}

// The stored form of a seat template key: what createSeatTemplate writes and what lookups compare against.
export function seatTemplateKeySlug(value: string): string {
  return slugify(value);
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

// --- System (built-in) templates -------------------------------------------------
// Available in every workspace with zero setup. A workspace template sharing a key
// shadows the system one (see listSeatTemplates), which is how an owner customises a
// built-in position.
const SYSTEM_TEMPLATE_SEEDS: Array<{
  key: string;
  label: string;
  description: string;
  baseRole: SeatRole;
  isDefault?: boolean;
}> = [
  {
    key: "administrator",
    label: "Administrator",
    description: "Full workspace authority. Destructive tools stay behind an approval gate.",
    baseRole: "admin"
  },
  {
    key: "contributor",
    label: "Contributor",
    description: "Builds and ships. Writes shared resources; external/destructive tools are gated.",
    baseRole: "editor"
  },
  {
    key: "operator",
    label: "Operator",
    description: "Runs day-to-day work. Cannot run destructive tools; keeps its own data private.",
    baseRole: "operator",
    isDefault: true
  },
  {
    key: "observer",
    label: "Observer",
    description: "Read-only visibility. No write, external, or destructive tool access.",
    baseRole: "viewer"
  }
];

export function systemSeatTemplates(workspaceId: UUID, now: string): SeatTemplate[] {
  return SYSTEM_TEMPLATE_SEEDS.map((seed) => {
    const riskCeiling = riskCeilingForRole(seed.baseRole);
    return {
      id: `tpl_system_${seed.key}`,
      workspaceId,
      scope: "global" as ResourceScope,
      key: seed.key,
      label: seed.label,
      description: seed.description,
      source: "system" as SeatTemplateSource,
      status: "active" as SeatTemplateStatus,
      baseRole: seed.baseRole,
      riskCeiling,
      defaultAudience: defaultAudienceForRole(seed.baseRole),
      capabilities: roleCapabilityDefaults(seed.baseRole),
      toolDefaults: defaultToolDefaultsForCeiling(riskCeiling),
      isDefault: seed.isDefault ?? false,
      createdAt: now,
      updatedAt: now,
      metadata: { builtin: true }
    } satisfies SeatTemplate;
  });
}

// --- Reads -----------------------------------------------------------------------

export interface ListSeatTemplatesOptions {
  includeArchived?: boolean;
  // Scope lens: a project-scoped position is only visible from its own project, while a
  // global position is visible from every project (and when no project is supplied).
  // Omitting projectId therefore lists only global positions — never another project's.
  projectId?: UUID;
  now?: string;
}

export function listSeatTemplates(
  dataset: Pick<HubDataset, "seatTemplates">,
  workspaceId: UUID,
  options?: ListSeatTemplatesOptions
): SeatTemplate[] {
  const now = options?.now ?? new Date().toISOString();
  const workspaceTemplates = (dataset.seatTemplates ?? []).filter(
    (template) =>
      template.workspaceId === workspaceId &&
      (template.scope !== "project" || template.projectId === options?.projectId)
  );
  // Apply the status filter to workspace templates first, then shadow system positions
  // by the *visible* workspace keys. This way an archived override lets the built-in
  // position re-surface in the active view instead of vanishing entirely.
  const visibleWorkspace = options?.includeArchived
    ? workspaceTemplates
    : workspaceTemplates.filter((template) => template.status === "active");
  const shadowedKeys = new Set(visibleWorkspace.map((template) => template.key));
  const system = systemSeatTemplates(workspaceId, now).filter((template) => !shadowedKeys.has(template.key));
  return [...visibleWorkspace, ...system].sort(
    (left, right) => seatRoleRank[right.baseRole] - seatRoleRank[left.baseRole] || left.label.localeCompare(right.label)
  );
}

export function resolveSeatTemplate(
  dataset: Pick<HubDataset, "seatTemplates">,
  workspaceId: UUID,
  keyOrId: string | undefined,
  options?: { projectId?: UUID; now?: string }
): SeatTemplate | undefined {
  if (!keyOrId) return undefined;
  const all = listSeatTemplates(dataset, workspaceId, {
    includeArchived: true,
    projectId: options?.projectId,
    now: options?.now
  });
  // createSeatTemplate slugifies the key it stores, so a key typed the way it was created ("Code Reviewer") must find it.
  const slug = slugify(keyOrId);
  return (
    all.find((template) => template.key === keyOrId) ??
    all.find((template) => template.id === keyOrId) ??
    (slug ? all.find((template) => template.key === slug) : undefined)
  );
}

// The position applied when a seat is onboarded without an explicit choice: the
// flagged default (the LEAST-privileged one if an owner flagged several, so a stray
// extra default can never silently escalate onboarding), else the operator position,
// else the lowest-privilege active one.
export function defaultSeatTemplateForOnboarding(
  dataset: Pick<HubDataset, "seatTemplates">,
  workspaceId: UUID,
  options?: { projectId?: UUID; now?: string }
): SeatTemplate | undefined {
  const active = listSeatTemplates(dataset, workspaceId, { projectId: options?.projectId, now: options?.now });
  const flagged = active
    .filter((template) => template.isDefault)
    .sort((left, right) => seatRoleRank[left.baseRole] - seatRoleRank[right.baseRole]);
  return (
    flagged[0] ??
    active.find((template) => template.key === "operator") ??
    active[active.length - 1]
  );
}

// Resolved "what can this seat do" view for the UI and read tools.
export function effectiveSeatPolicy(
  dataset: Pick<HubDataset, "seatTemplates">,
  workspaceId: UUID,
  member: WorkspaceMember,
  options?: { projectId?: UUID; now?: string }
): EffectiveSeatPolicy {
  const template = member.seatTemplateKey
    ? resolveSeatTemplate(dataset, workspaceId, member.seatTemplateKey, { projectId: options?.projectId, now: options?.now })
    : undefined;
  const activeTemplate = template?.status === "active" ? template : undefined;
  const role = member.role;
  const roleRiskCeiling = riskCeilingForRole(role);
  const capabilities = activeTemplate
    ? clampCapabilities(role, activeTemplate.capabilities)
    : roleCapabilityDefaults(role);
  const riskCeiling = activeTemplate
    ? clampRisk(activeTemplate.riskCeiling, roleRiskCeiling)
    : roleRiskCeiling;
  const templateAudience = activeTemplate
    ? clampAudience(activeTemplate.defaultAudience, capabilities)
    : defaultAudienceForRole(role);
  const defaultAudience = templateAudience === "project-shared" && !hasSeatPermission(role, "write")
    ? "seat-private"
    : templateAudience;
  return {
    workspaceId,
    memberId: member.id,
    seatTemplateKey: activeTemplate?.key,
    seatTemplateLabel: activeTemplate?.label,
    templateSource: activeTemplate?.source,
    role,
    permissions: permissionsForSeatRole(role),
    riskCeiling,
    defaultAudience,
    capabilities,
    toolDefaults: defaultToolDefaultsForCeiling(riskCeiling),
    resolvedFromTemplate: Boolean(activeTemplate)
  };
}

// The data-sharing audience a seat's newly created resources should inherit. Honours
// marking invariants: falls back to seat-private when the broader audience would lack
// its required binding (projectId for project-shared, a crew for seat-crew).
export function resolveSeatDefaultAudience(
  dataset: Pick<HubDataset, "seatTemplates" | "members" | "workspaces">,
  workspaceId: UUID,
  ownerUserId: UUID | undefined,
  options?: { projectId?: UUID; now?: string }
): ResourceAudience {
  if (!ownerUserId) return "seat-private";
  const member = dataset.members.find(
    (item) => item.workspaceId === workspaceId && item.userId === ownerUserId && item.status === "active"
  );
  if (!member) return "seat-private";
  if (!member.seatTemplateKey) return workspaceDefaultAudience(dataset, workspaceId, member.role, options);
  const template = resolveSeatTemplate(dataset, workspaceId, member.seatTemplateKey, { projectId: options?.projectId, now: options?.now });
  // An archived position no longer grants its audience; a position that can't share
  // workspace-wide can't silently broadcast new resources there either.
  if (!template || template.status !== "active") return "seat-private";
  const audience = template.defaultAudience;
  if (audience === "workspace-shared" && !template.capabilities.canShareWorkspaceWide) return "project-shared";
  if (audience === "project-shared" && !options?.projectId) return "seat-private";
  if (audience === "seat-crew") return "seat-private";
  return audience;
}

// --- Writes ----------------------------------------------------------------------

function requireSeatTemplateAdmin(input: { dataset: HubDataset; workspaceId: UUID; actorId: UUID; action: string }): void {
  const access = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error(`${input.action} requires an admin-capable agent identity.`);
  }
}

function assertAssignableTemplateRole(role: SeatRole, action: string): void {
  if (role === "owner") {
    throw new Error(`${action} cannot assign the owner role. Workspace ownership is controlled by workspaces.ownerId.`);
  }
}

function normalizeToolDefaults(toolDefaults: SeatTemplateToolDefault[], riskCeiling: RiskLevel): SeatTemplateToolDefault[] {
  return toolDefaults.map((entry) => {
    const toolPattern = typeof entry.toolPattern === "string" ? entry.toolPattern.trim() : "";
    if (!toolPattern) throw new Error("Seat template tool defaults require a non-empty toolPattern.");
    if (entry.reason != null && typeof entry.reason !== "string") {
      throw new Error("Seat template tool default reason must be a string.");
    }
    if (entry.decision === "ask_before" && !entry.riskLevel) {
      throw new Error('Seat template tool defaults with decision "ask_before" require an explicit riskLevel.');
    }
    if (entry.riskLevel && riskRank(entry.riskLevel) > riskRank(riskCeiling) && entry.decision !== "never_allow") {
      throw new Error(`Seat template tool default for ${entry.riskLevel} exceeds this position's ${riskCeiling} risk ceiling; use "never_allow".`);
    }
    // Reject `always_allow` shapes that the trust-preset engine would refuse at
    // onboarding time, so a template can never be stored that detonates on every
    // onboard (mirrors assertTrustPresetInput's always-allow rails — template presets
    // never carry expiresAt or admin/owner confirmation).
    if (entry.decision === "always_allow") {
      if (!entry.riskLevel) {
        throw new Error('Seat template tool defaults with decision "always_allow" require an explicit riskLevel.');
      }
      if (toolPattern.includes("*")) {
        throw new Error('Seat template tool defaults cannot "always_allow" a wildcard tool pattern; scope it to a specific tool or use "ask_before".');
      }
      if (entry.riskLevel === "external" || entry.riskLevel === "destructive") {
        throw new Error('Seat template tool defaults cannot "always_allow" external or destructive tools; use "ask_before" so onboarding can gate them.');
      }
    }
    return {
      toolPattern,
      riskLevel: entry.riskLevel,
      decision: entry.decision,
      reason: entry.reason?.trim() || undefined
    };
  });
}

export interface CreateSeatTemplateInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  key?: string;
  label: string;
  description?: string;
  baseRole: SeatRole;
  riskCeiling?: RiskLevel;
  defaultAudience?: ResourceAudience;
  capabilities?: Partial<SeatTemplateCapabilities>;
  toolDefaults?: SeatTemplateToolDefault[];
  isDefault?: boolean;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function createSeatTemplate(input: CreateSeatTemplateInput): { template: SeatTemplate; receipt: ToolCallReceipt } {
  requireSeatTemplateAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Creating seat templates"
  });
  if (!input.label.trim()) throw new Error("Seat template label is required.");
  assertAssignableTemplateRole(input.baseRole, "Creating seat templates");

  const key = (input.key ? slugify(input.key) : slugify(input.label)) || `position-${randomUUID().slice(0, 8)}`;
  const existing = (input.dataset.seatTemplates ?? []).find(
    (template) => template.workspaceId === input.workspaceId && template.key === key
  );
  if (existing) {
    const hint =
      existing.status === "archived"
        ? ` It is archived — reactivate it with hub_update_seat_template (status: "active") instead of recreating it.`
        : "";
    throw new Error(`A seat template with key "${key}" already exists in this workspace.${hint}`);
  }

  const riskCeiling = clampRisk(input.riskCeiling ?? riskCeilingForRole(input.baseRole), riskCeilingForRole(input.baseRole));
  const capabilities = clampCapabilities(input.baseRole, input.capabilities);
  const now = input.now ?? new Date().toISOString();
  const template: SeatTemplate = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...(input.projectId ? { scope: "project" as ResourceScope, projectId: input.projectId } : { scope: "global" as ResourceScope }),
    key,
    label: input.label.trim(),
    description: input.description?.trim() || undefined,
    source: "workspace",
    status: "active",
    baseRole: input.baseRole,
    riskCeiling,
    defaultAudience: clampAudience(input.defaultAudience ?? defaultAudienceForRole(input.baseRole), capabilities),
    capabilities,
    toolDefaults: normalizeToolDefaults(input.toolDefaults ?? defaultToolDefaultsForCeiling(riskCeiling), riskCeiling),
    isDefault: input.isDefault ?? false,
    createdBy: input.actorId,
    createdAt: now,
    updatedAt: now,
    sourceReceiptIds: [],
    metadata: input.metadata
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_seat_template",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(template),
    input: {
      key: template.key,
      label: template.label,
      baseRole: template.baseRole,
      riskCeiling: template.riskCeiling,
      defaultAudience: template.defaultAudience,
      isDefault: template.isDefault
    }
  });

  template.sourceReceiptIds = [receipt.id];
  return { template, receipt };
}

export interface UpdateSeatTemplateInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  key: string;
  patch: {
    label?: string;
    description?: string;
    baseRole?: SeatRole;
    riskCeiling?: RiskLevel;
    defaultAudience?: ResourceAudience;
    capabilities?: Partial<SeatTemplateCapabilities>;
    toolDefaults?: SeatTemplateToolDefault[];
    isDefault?: boolean;
    status?: SeatTemplateStatus;
  };
  now?: string;
}

export function updateSeatTemplate(input: UpdateSeatTemplateInput): { template: SeatTemplate; receipt: ToolCallReceipt } {
  requireSeatTemplateAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Updating seat templates"
  });
  const current = resolveSeatTemplate(input.dataset, input.workspaceId, input.key, { projectId: input.projectId, now: input.now });
  if (!current) throw new Error(`Unknown seat template: ${input.key}`);

  const baseRole = input.patch.baseRole ?? current.baseRole;
  assertAssignableTemplateRole(baseRole, "Updating seat templates");
  const roleChanged = baseRole !== current.baseRole;

  const now = input.now ?? new Date().toISOString();
  const riskCeiling = clampRisk(input.patch.riskCeiling ?? current.riskCeiling, riskCeilingForRole(baseRole));
  const capabilities = clampCapabilities(baseRole, {
    ...(roleChanged ? roleCapabilityDefaults(baseRole) : current.capabilities),
    ...(input.patch.capabilities ?? {})
  });
  const toolDefaults =
    input.patch.toolDefaults ??
    (roleChanged || input.patch.riskCeiling ? defaultToolDefaultsForCeiling(riskCeiling) : current.toolDefaults);
  // Editing a built-in `system` template materialises a `workspace` override that
  // shadows it by key; editing a workspace template updates it in place.
  const existingWorkspaceTemplate = (input.dataset.seatTemplates ?? []).find(
    (template) => template.workspaceId === input.workspaceId && template.id === current.id && template.source === "workspace"
  );
  const template: SeatTemplate = {
    ...current,
    id: existingWorkspaceTemplate ? current.id : randomUUID(),
    source: "workspace",
    label: input.patch.label?.trim() || current.label,
    description: input.patch.description !== undefined ? input.patch.description.trim() || undefined : current.description,
    baseRole,
    riskCeiling,
    defaultAudience: clampAudience(input.patch.defaultAudience ?? current.defaultAudience, capabilities),
    capabilities,
    toolDefaults: normalizeToolDefaults(toolDefaults, riskCeiling),
    isDefault: input.patch.isDefault ?? current.isDefault,
    status: input.patch.status ?? current.status,
    createdBy: existingWorkspaceTemplate ? current.createdBy : input.actorId,
    createdAt: existingWorkspaceTemplate ? current.createdAt : now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_update_seat_template",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(template),
    input: {
      key: template.key,
      patched: Object.keys(input.patch),
      baseRole: template.baseRole,
      status: template.status,
      shadowsSystem: !existingWorkspaceTemplate && current.source === "system"
    }
  });

  template.sourceReceiptIds = [...(template.sourceReceiptIds ?? []), receipt.id];
  return { template, receipt };
}

// --- Onboarding ------------------------------------------------------------------
// Minimal store surface the onboarding helper needs, so both InMemoryHubStore and
// SupabaseHubStore can share one implementation (mirrors sharing.autoMarkSeatPrivateOnStore).
export interface SeatTemplateOnboardStore {
  snapshot(): HubDataset;
  appendWorkspaceMember(member: WorkspaceMember): WorkspaceMember;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan;
}

export interface OnboardSeatFromTemplateInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  templateKey: string;
  invitedBy: UUID;
  role?: SeatRole;
  userId?: UUID;
  inviteEmail?: string;
  now?: string;
}

export interface OnboardSeatFromTemplateResult {
  member: WorkspaceMember;
  template: SeatTemplate;
  appliedRole: SeatRole;
  receipt: ToolCallReceipt;
  toolPresets: ToolTrustPresetPlan[];
}

// Build the role-scoped trust-preset inputs that enforce a template's tool defaults.
export function seatTemplateToolPresetInputs(
  template: SeatTemplate,
  options: { actorId: UUID }
): Array<Omit<ToolTrustPresetInput, "dataset">> {
  // A stored template is re-checked with the rules create and update apply: a row that reached
  // the store another way must not turn into a trust preset those rules refuse.
  const toolDefaults = normalizeToolDefaults(template.toolDefaults, template.riskCeiling);
  return toolDefaults.map((entry) => ({
    workspaceId: template.workspaceId,
    actorId: options.actorId,
    scope: "workspace",
    roleScope: template.baseRole,
    toolPattern: entry.toolPattern,
    riskLevel: entry.riskLevel,
    decision: entry.decision,
    reason: entry.reason ?? `Seat template "${template.key}" tool default.`,
    metadata: { seatTemplateKey: template.key, seatTemplateId: template.id }
  }));
}

function hasEquivalentTemplatePreset(
  dataset: Pick<HubDataset, "toolTrustPresets">,
  template: SeatTemplate,
  preset: Omit<ToolTrustPresetInput, "dataset">
): boolean {
  return (dataset.toolTrustPresets ?? []).some(
    (existing) =>
      existing.workspaceId === template.workspaceId &&
      existing.scope === "workspace" &&
      existing.roleScope === template.baseRole &&
      existing.toolPattern === preset.toolPattern &&
      (existing.riskLevel ?? undefined) === (preset.riskLevel ?? undefined) &&
      existing.decision === preset.decision &&
      String((existing.metadata as { seatTemplateKey?: string } | undefined)?.seatTemplateKey ?? "") === template.key
  );
}

export function onboardSeatFromTemplateOnStore(
  store: SeatTemplateOnboardStore,
  input: OnboardSeatFromTemplateInput
): OnboardSeatFromTemplateResult {
  const dataset = store.snapshot();
  // Gate on admin first — before any template probe — so a non-admin actor cannot use
  // onboarding error messages to enumerate which positions exist or are archived.
  requireSeatTemplateAdmin({ dataset, workspaceId: input.workspaceId, actorId: input.actorId, action: "Onboarding seats from a template" });
  const template = resolveSeatTemplate(dataset, input.workspaceId, input.templateKey, { projectId: input.projectId, now: input.now });
  if (!template) throw new Error(`Unknown seat template: ${input.templateKey}`);
  if (template.status !== "active") throw new Error(`Seat template "${template.key}" is archived and cannot onboard seats.`);

  const appliedRole = input.role ?? template.baseRole;
  assertAssignableTemplateRole(appliedRole, "Onboarding seats from a template");
  if (seatRoleRank[appliedRole] > seatRoleRank[template.baseRole]) {
    throw new Error(`Onboarding seats from template "${template.key}" cannot assign role ${appliedRole} above the template base role ${template.baseRole}.`);
  }

  // Before the first write: a template whose stored tool defaults no longer pass the write-path
  // rules refuses onboarding with nothing written, instead of leaving a seat without its presets.
  const presetInputs = seatTemplateToolPresetInputs(template, { actorId: input.actorId });

  const { member, receipt } = inviteWorkspaceMember({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    role: appliedRole,
    invitedBy: input.invitedBy,
    userId: input.userId,
    inviteEmail: input.inviteEmail,
    seatTemplateKey: template.key,
    seatTemplateId: template.id
  });
  store.appendWorkspaceMember(member);
  const persistedReceipt = store.appendReceipt(receipt);

  const toolPresets: ToolTrustPresetPlan[] = [];
  for (const presetInput of presetInputs) {
    if (hasEquivalentTemplatePreset(store.snapshot(), template, presetInput)) continue;
    toolPresets.push(store.upsertToolTrustPreset({ ...presetInput, dataset: store.snapshot() }));
  }

  return { member, template, appliedRole, receipt: persistedReceipt, toolPresets };
}
