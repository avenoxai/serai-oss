import { readFileSync, statSync } from "node:fs";
import {
  surfaces,
  risks,
  gatedRisks,
  seatRoleValues,
  integrationProviders,
  hookEvents,
  keyScopes,
  sensitivities,
  mcpTransports,
  presenceStatuses,
  resourceVersionOperations,
  skillSignalKinds,
  skillForgeFeedbackVerdicts,
  triggerKinds,
  triggerManagedByValues,
  triggerStatuses,
  inboundEventStatuses,
  workflowScheduleTargetKinds,
  workflowScheduleStatuses,
  datasetStatusValues,
  operationStatusValues,
  operationDatasetLinkRoles,
  workflowTaskStatuses,
  compactionArtifactKinds,
  retrievalBudgetModes,
  retrievalBudgetTiers,
  contextFrameIncludes
} from "./cli-enums.js";
import {
  hasRequiredFlagValue,
  localCliCommandSpecs,
  unmetRequirementsMessage
} from "./cli-required-flags.js";
import {
  buildAgentFirstContract,
  resolveAgentFirstContract,
  buildEncryptionPosture,
  buildWarRoomSnapshot,
  buildContextFrameFromBundle,
  redactWarRoomSnapshotForViewer,
  resolveResourceViewer,
  computeCanonicalKey,
  createApprovalPlan,
  createReceipt,
  createRuntimeStore,
  contextCollectionNames,
  addAgentSkill,
  buildAgentConnectionContract,
  buildAgentDirectory,
  buildRecipeReadiness,
  buildVersionLedger,
  bootstrapMem0Agent,
  createFeatureCheckpoint,
  createMem0OffloadCandidate,
  demoDataset,
  enableConnector,
  encryptPayload,
  aggregateSkillForgeObservations,
  materializeCrossActorCluster,
  slugifySkillName,
  applySkillForgeFeedback,
  classifyHarnessPreTool,
  quickClassifyHarnessPreTool,
  harnessUnreachableDecision,
  applyEnforcementPosture,
  harnessEnforcementConfig,
  renderPreToolOutput,
  renderCodexPermissionRequest,
  renderHarnessContext,
  renderClaudeCodeStop,
  evaluateHookEvent,
  evaluateSkillForge,
  findHarnessProfile,
  activateWorkspaceMember,
  assertHubTokenBinding,
  changeWorkspaceMemberRole,
  createHubToken,
  countTokens,
  currentRecipeVersion,
  exportRecipeManifestProjection,
  invokeToolThroughHub,
  exportSkill,
  getHubTokenSecret,
  ingestHarnessRunReportOnStore,
  loadAgentHandoff,
  listRecipes,
  listToolsForContext,
  listExtensionReadiness,
  listToolsForScope,
  listWorkspaceMembers,
  openAgentHandoff,
  planToolRoute,
  planCheckpointRollback,
  planSkillCuration,
  parseRecipeManifestProjection,
  parseAgentTemplateManifestProjection,
  recordAgentHeartbeat,
  redactEncryptedPayloadForAgent,
  renderSoulInjection,
  registerMcpConnection,
  persistContextArtifacts,
  runEventKinds,
  runStatuses,
  warRoomEventTypes,
  workflowLiveKinds,
  workflowLiveStatuses,
  toolExecutorBackends,
  resolveRecipe,
  resolveSkillForgeTuning,
  resolveMemoryProviderContext,
  resolveSoulContext,
  resolveActorForSurface,
  UnknownWorkspaceError,
  resolveActorAccess,
  resolveActiveKey,
  sha256,
  isVersionedResourceKind,
  listInboundEvents,
  listSeatProfilesForScope,
  listSeatTemplates,
  effectiveSeatPolicy,
  assignableSeatRoles,
  listAgentRegistrationsForScope,
  listGoalProfilesForScope,
  listReadableGoalResourceLinksForScope,
  listTriggerRegistrations,
  renderSeatProfileInjection,
  resolveSeatProfileContext,
  seatProfileEventTypes,
  seatProfileInjectionModes,
  seatProfileStatuses,
  seatProfileVisibilities,
  disableWorkspaceMember,
  goalStatuses,
  HOOK_EVENT_NAMES,
  hubTokenAuthIsRequired,
  inviteWorkspaceMember,
  soulEventTypes,
  soulInjectionLifecycles,
  soulInjectionModes,
  soulStatuses,
  soulVisibilityValues,
  validateSkillPackage,
  verifyHubToken,
  generateAgentToken,
  generateClaimCode,
  hashSecret,
  hashClaimCode,
  previewToken,
  previewClaimCode,
  parseContextFrameResourceRel,
  parseIsoInstant,
  WORKLOG_SUMMARY_MAX
} from "@serai/core";
import type {
  AgentSurface,
  ContextCollectionLimits,
  ContextCollectionName,
  ContextSource,
  EncryptedPayload,
  IsoInstant,
  EncryptionKeyScope,
  HarnessEnforcementMode,
  HarnessHookOutput,
  HarnessPreToolDecision,
  HookEvaluation,
  HookEventName,
  ToolCallReceipt,
  IntegrationProvider,
  ContextFrameInclude,
  ContextFrameResourceRel,
  DatasetIngestRowInput,
  DatasetStatus,
  GoalStatus,
  McpConnection,
  OperationDatasetLinkRole,
  OperationStatus,
  RetrievalSourceKind,
  RetrievalBudgetInput,
  RetrievalBudgetMode,
  ToolEnrichmentUsedItem,
  ResourceAudience,
  ResourceVersionOperation,
  RiskLevel,
  RunEventKind,
  RunStatus,
  SensitivityLevel,
  SeatRole,
  SeatTemplateCapabilities,
  SeatTemplateToolDefault,
  ShareableResourceKind,
  SharePermission,
  CompactionArtifactKind,
  SeatProfileEventType,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SoulEventType,
  SoulInjectionLifecycle,
  SoulInjectionMode,
  SoulStatus,
  SoulVisibility,
  InboundEventStatus,
  SkillForgeFeedbackVerdict,
  SkillSignalKind,
  ToolExecutorBackend,
  TriggerKind,
  TriggerManagedBy,
  TriggerStatus,
  VersionedResourceKind,
  WarRoomEventType,
  WorkflowScheduleTargetKind,
  WorkflowLiveKind,
  WorkflowLiveStatus,
  WorkflowTaskStatus
} from "@serai/core";
import { isIsoInstant, isoInstantToEpochMs } from "@serai/core";
import { CliInputError, CliProblemError } from "./cli-problem.js";

function invalidCliArgument(message: string): CliProblemError {
  return new CliProblemError({ code: "invalid_arguments", message, retryable: false, transient: false });
}

/** Preserve an omitted list bound; Number(undefined) would silently turn a populated page into []. */
export function parseOptionalListLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  // Preserve the existing null/zero, negative-clamp and fractional-floor conventions.
  if (value === null) return 0;
  if ((typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && !value.trim()) || !Number.isFinite(Number(value))) {
    throw invalidCliArgument("--limit must be a finite number.");
  }
  return Math.max(0, Math.floor(Number(value)));
}

/** The caller clock for a stamped write: the current time, or a strict ISO-8601 instant from `--now`. */
export function resolveNowFlag(value: unknown, command: string): string {
  if (value === undefined) return new Date().toISOString();
  const now = String(value);
  if (!isIsoInstant(now)) throw new Error(`${command} --now must be an ISO-8601 instant with a zone, e.g. 2026-10-10T12:00:00.000Z.`);
  return new Date(isoInstantToEpochMs(now)!).toISOString();
}

function assertOneOf<T extends string>(values: readonly T[], label: string, value: string): T {
  if (values.some((candidate) => candidate === value)) return value as T;
  throw new CliInputError(`Unknown ${label} "${value}". Expected one of: ${values.join(", ")}`);
}

export const sharePermissionValues = ["read", "use", "write", "raw-io"] as const;
export function assertSharePermission(value: string): SharePermission {
  return assertOneOf(sharePermissionValues, "permission", value);
}

export const skillImprovementStatuses = ["open", "in-progress", "resolved", "dismissed"] as const;
export type SkillImprovementStatusFilter = (typeof skillImprovementStatuses)[number];
export function assertSkillImprovementStatus(value: string): SkillImprovementStatusFilter {
  return assertOneOf(skillImprovementStatuses, "skill-improvements status", value);
}

export function assertSurface(value: string): AgentSurface {
  return assertOneOf(surfaces, "surface", value);
}

export function assertRisk(value: string): RiskLevel {
  return assertOneOf(risks, "risk", value);
}

const receiptStatuses = ["planned", "blocked", "executed", "failed"] as const satisfies readonly ToolCallReceipt["status"][];
export function assertReceiptStatus(value: string): ToolCallReceipt["status"] {
  return assertOneOf(receiptStatuses, "receipt status", value);
}

export const audiences = ["seat-private", "seat-crew", "project-shared", "workspace-shared"] as const;
export function assertAudience(value: string): ResourceAudience {
  return assertOneOf(audiences, "audience", value);
}

// Positions can never assign the owner role; reject it at the command boundary with a
// clear message instead of deferring to a cryptic core error.
export function assertAssignableSeatRole(value: string): SeatRole {
  return assertOneOf(assignableSeatRoles, "or unassignable role", value);
}

export function parseJsonFlag<T>(value: unknown, label: string): T | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    throw invalidCliArgument(`--${label} must be valid JSON.`);
  }
}

const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parsedJsonWithShape(value: unknown, shape: "object" | "array" | "any"): boolean {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (shape === "any") return true;
  if (shape === "array") return Array.isArray(parsed);
  return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
}

/**
 * Run only deterministic argument checks. This function must stay pure: no
 * filesystem, store, credential, hydration, or network access.
 */
function argvProvidesFlag(argv: readonly string[] | undefined, name: string): boolean {
  return Boolean(argv?.some((token) => token === `--${name}` || token.startsWith(`--${name}=`)));
}

/** The `memory:record` rules the flat spelling does not share: its handler defaults all three. */
const FLAT_MEMORY_DEFAULTED_FLAGS: ReadonlySet<string> = new Set(["namespace", "subject", "content"]);

/**
 * The local spec that governs `command` before any store is selected.
 *
 * `commandVariantFor` mints `memory:<sub>` only when a subcommand token is present, so the bare
 * spelling `hub memory --subject ...` reaches the same governed write as `hub memory record` under
 * the label `memory`, which has no table entry: its refusals came from the handler, after store
 * selection and hydration. It borrows the `memory:record` rules here instead of gaining a table
 * key, because a key would also feed per-verb help and docs/CLI_REFERENCE.md.
 *
 * The candidate rule is left out on purpose. `hub memory record` requires --namespace, --subject
 * and --content; the flat verb defaults them (handlers/memory.ts), so applying that rule here
 * would refuse a write the handler accepts.
 */
function preflightSpecFor(command: string): (typeof localCliCommandSpecs)[string] | undefined {
  if (command !== "memory") return localCliCommandSpecs[command];
  const record = localCliCommandSpecs["memory:record"];
  if (!record) return undefined;
  return {
    ...record,
    required: (record.required ?? []).filter(
      (rule) => !rule.flags.some(({ name }) => FLAT_MEMORY_DEFAULTED_FLAGS.has(name))
    )
  };
}

export function preflightCliArguments(
  command: string,
  flags: Record<string, unknown>,
  argv?: readonly string[]
): void {
  // Non-finite authored values are invalid, never an omitted optional enum/UUID/JSON flag.
  // Required-value checks also reject them; keep optional validation from skipping them.
  for (const [name, value] of Object.entries(flags)) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw invalidCliArgument(`--${name} must be a finite number.`);
    }
  }
  if ((command === "log" || command === "worklog:append") && flags.idempotencyKey === undefined) {
    // Match the append handler's summary/content alias and trimming rules before
    // scope resolution or store hydration can hide a deterministic usage error.
    const summary = typeof flags.summary === "string" && flags.summary.trim()
      ? flags.summary.trim()
      : typeof flags.content === "string"
        ? flags.content.trim()
        : "";
    if (summary.length > WORKLOG_SUMMARY_MAX) {
      throw new Error(`Worklog summary must be at most ${WORKLOG_SUMMARY_MAX} characters.`);
    }
  }
  const spec = preflightSpecFor(command);
  if (!spec) return;

  // Collect every unmet requirement before refusing: reporting them one at a time costs the
  // caller a round-trip per missing flag.
  const unmet: string[] = [];
  for (const rule of spec.required ?? []) {
    if (rule.when) {
      // Oclif materializes global defaults into `flags` even when the operator did
      // not author the flag. A command-specific default therefore wins unless raw
      // argv proves the flag was explicit (memory record defaults to ADD while the
      // shared --operation flag defaults to "update" for version verbs).
      const useCommandDefault = rule.when.defaultValue !== undefined &&
        argv !== undefined && !argvProvidesFlag(argv, rule.when.name);
      const rawCondition = useCommandDefault
        ? rule.when.defaultValue
        : hasRequiredFlagValue(flags[rule.when.name])
        ? String(flags[rule.when.name])
        : rule.when.defaultValue;
      if (rawCondition === undefined) continue;
      const condition = rule.when.caseInsensitive ? rawCondition.toUpperCase() : rawCondition;
      const values = rule.when.caseInsensitive
        ? rule.when.values.map((value) => value.toUpperCase())
        : rule.when.values;
      if (!values.includes(condition)) continue;
    }
    const present = rule.flags.map(({ name }) => hasRequiredFlagValue(flags[name]));
    const satisfied = rule.mode === "all" ? present.every(Boolean) : present.some(Boolean);
    if (!satisfied) unmet.push(rule.message);
  }
  const unmetMessage = unmetRequirementsMessage(unmet);
  if (unmetMessage) throw new Error(unmetMessage);

  for (const rule of spec.enums ?? []) {
    const raw = flags[rule.name];
    if (!hasRequiredFlagValue(raw)) continue;
    const value = String(raw);
    const compared = rule.caseInsensitive ? value.toUpperCase() : value;
    const values = rule.caseInsensitive
      ? rule.values.map((candidate) => candidate.toUpperCase())
      : rule.values;
    if (!values.includes(compared)) throw new Error(rule.message(value));
  }

  for (const rule of spec.uuids ?? []) {
    const raw = flags[rule.name];
    if (!hasRequiredFlagValue(raw)) continue;
    const value = String(raw);
    if (!UUID_TEXT_RE.test(value)) {
      throw new Error(`--${rule.name} must be a valid UUID (got "${value}").`);
    }
  }

  for (const rule of spec.json ?? []) {
    const raw = flags[rule.name];
    if (!hasRequiredFlagValue(raw)) continue;
    if (!parsedJsonWithShape(raw, rule.shape)) throw new Error(rule.message);
  }
}

export const seatTemplateStatusValues = ["active", "archived"] as const;
export function assertSeatTemplateStatus(value: string): "active" | "archived" {
  return assertOneOf(seatTemplateStatusValues, "seat template status", value);
}

export function assertApprovalDecision(value: string): "approved" | "rejected" {
  if (value === "approve" || value === "approved") return "approved";
  if (value === "deny" || value === "denied" || value === "reject" || value === "rejected") return "rejected";
  throw new Error('Approval decision must be one of: approve, deny, approved, rejected.');
}

export function assertTriggerKind(value: string): TriggerKind {
  return assertOneOf(triggerKinds, "trigger kind", value);
}

export function assertTriggerManagedBy(value: string): TriggerManagedBy {
  return assertOneOf(triggerManagedByValues, "trigger managed-by", value);
}

export function assertTriggerStatus(value: string): TriggerStatus {
  return assertOneOf(triggerStatuses, "trigger status", value);
}

export function assertInboundEventStatus(value: string): InboundEventStatus {
  return assertOneOf(inboundEventStatuses, "inbound event status", value);
}

export function assertWorkflowScheduleTargetKind(value: string): WorkflowScheduleTargetKind {
  // `operation` is a valid WorkflowScheduleTargetKind but the CLI-facing `workflowScheduleTargetKinds`
  // array is not yet wired for it (Wave 2 adds the `hub schedule --target operation` surface); the
  // widened membership check keeps this in step with the array without a false type narrowing.
  if ((workflowScheduleTargetKinds as readonly string[]).includes(value)) return value as WorkflowScheduleTargetKind;
  throw new CliInputError(`Unknown schedule target kind "${value}". Expected one of: ${workflowScheduleTargetKinds.join(", ")}`);
}

export function assertWorkflowScheduleStatus(value: string): "active" | "paused" | "archived" {
  return assertOneOf(workflowScheduleStatuses, "schedule status", value);
}

export function assertCompactionArtifactKind(value: string): CompactionArtifactKind {
  return assertOneOf(compactionArtifactKinds, "compaction artifact kind", value);
}

export function assertSeatRole(value: string): SeatRole {
  return assertOneOf(seatRoleValues, "seat role", value);
}

export function assertGatedRisk(value: string): Exclude<RiskLevel, "read"> {
  if (gatedRisks.includes(value as Exclude<RiskLevel, "read">)) return value as Exclude<RiskLevel, "read">;
  throw new Error(`Approval risk must be one of: ${gatedRisks.join(", ")}`);
}

export function assertIntegrationProvider(value: string): IntegrationProvider {
  return assertOneOf(integrationProviders, "integration provider", value);
}

export function assertMcpTransport(value: string): McpConnection["transport"] {
  return assertOneOf(mcpTransports, "MCP transport", value);
}

export function assertToolExecutorBackend(value: string): ToolExecutorBackend {
  return assertOneOf(toolExecutorBackends, "executor backend", value);
}

export function assertPresenceStatus(value: string): "online" | "idle" | "offline" {
  return assertOneOf(presenceStatuses, "presence status", value);
}

export function assertVersionedResourceKind(value: string): VersionedResourceKind {
  if (isVersionedResourceKind(value)) return value;
  throw new CliInputError(`Unknown versioned resource kind "${value}". Expected a supported kind such as memory, skill, context-source, mcp-connection, integration, tool, or workflow-state.`);
}

export function assertResourceVersionOperation(value: string): ResourceVersionOperation {
  return assertOneOf(resourceVersionOperations, "version operation", value);
}

export function assertSkillSignalKind(value: string): SkillSignalKind {
  return assertOneOf(skillSignalKinds, "Skill Forge signal kind", value);
}

export function assertSkillForgeFeedbackVerdict(value: string): SkillForgeFeedbackVerdict {
  return assertOneOf(skillForgeFeedbackVerdicts, "Skill Forge feedback verdict", value);
}

export function assertSoulInjectionMode(value: string): SoulInjectionMode {
  return assertOneOf(soulInjectionModes, "Soul injection mode", value);
}

export function assertSoulInjectionLifecycle(value: string): SoulInjectionLifecycle {
  return assertOneOf(soulInjectionLifecycles, "Soul lifecycle", value);
}

export function assertSoulStatus(value: string): SoulStatus {
  return assertOneOf(soulStatuses, "Soul status", value);
}

export function assertGoalStatus(value: string): GoalStatus {
  return assertOneOf(goalStatuses, "goal status", value);
}

export function assertSoulVisibility(value: string): SoulVisibility {
  return assertOneOf(soulVisibilityValues, "Soul visibility", value);
}

export function assertSoulEventType(value: string): SoulEventType {
  return assertOneOf(soulEventTypes, "Soul event type", value);
}

export function assertSeatProfileStatus(value: string): SeatProfileStatus {
  return assertOneOf(seatProfileStatuses, "seat profile status", value);
}

export function assertSeatProfileVisibility(value: string): SeatProfileVisibility {
  return assertOneOf(seatProfileVisibilities, "seat profile visibility", value);
}

export function assertSeatProfileInjectionMode(value: string): SeatProfileInjectionMode {
  return assertOneOf(seatProfileInjectionModes, "seat profile injection mode", value);
}

export function assertSeatProfileEventType(value: string): SeatProfileEventType {
  return assertOneOf(seatProfileEventTypes, "seat profile event type", value);
}

export function parseResourceKinds(value: unknown): VersionedResourceKind[] | undefined {
  if (!value) return undefined;
  const kinds = String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => assertVersionedResourceKind(item));
  return kinds.length ? kinds : undefined;
}

/**
 * Accepts both list forms a repeatable oclif flag can produce: a single comma-joined string
 * (`--include a,b`) and an array of occurrences (`--include a --include b`, or an array already
 * split by the flag's delimiter). Each entry is itself comma-split, so the two forms mix freely
 * in one invocation (SP-9).
 */
export function parseCsv(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  const occurrences = Array.isArray(value) ? value : [value];
  const items = occurrences
    .filter((occurrence) => occurrence !== undefined && occurrence !== null)
    .flatMap((occurrence) => String(occurrence).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export function parseNumericMap(value: unknown): Record<string, number> | undefined {
  const items = parseCsv(value);
  if (!items) return undefined;
  const out: Record<string, number> = {};
  for (const item of items) {
    const parts = item.split("=");
    const key = (parts[0] ?? "").trim();
    const rawValue = (parts[1] ?? "").trim();
    const parsed = Number(rawValue);
    if (parts.length !== 2 || !key || !rawValue || !Number.isFinite(parsed)) {
      throw new CliInputError(`Invalid numeric map item "${item}". Use key=value.`, "INVALID_TOOL_INPUT");
    }
    out[key] = parsed;
  }
  return out;
}

export function parseSourceWeightOverrides(value: unknown): Partial<Record<RetrievalSourceKind, number>> | undefined {
  const map = parseNumericMap(value);
  if (!map) return undefined;
  const allowed = new Set(["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"]);
  for (const key of Object.keys(map)) {
    if (!allowed.has(key)) throw new CliInputError(`Unknown retrieval source "${key}". Expected one of: ${Array.from(allowed).join(", ")}`);
  }
  return map as Partial<Record<RetrievalSourceKind, number>>;
}

export function assertHookEvent(value: string): HookEventName {
  return assertOneOf(hookEvents, "hook event", value);
}

export function assertHarnessEnforcementMode(value: string): HarnessEnforcementMode {
  if (value === "advisory" || value === "binding") return value;
  throw new Error('Unknown harness enforcement mode "' + value + '". Expected one of: advisory, binding');
}

export function assertRunEventKind(value: string): RunEventKind {
  return assertOneOf(runEventKinds, "run event", value);
}

export function assertRunStatus(value: string): RunStatus {
  return assertOneOf(runStatuses, "run status", value);
}

export function assertWarRoomEventType(value: string): WarRoomEventType {
  return assertOneOf(warRoomEventTypes, "war room event type", value);
}

export function assertWorkflowLiveKind(value: string): WorkflowLiveKind {
  return assertOneOf(workflowLiveKinds, "live item kind", value);
}

export function assertWorkflowLiveStatus(value: string): WorkflowLiveStatus {
  return assertOneOf(workflowLiveStatuses, "live item status", value);
}

export function assertContextCollectionName(value: string): ContextCollectionName {
  return assertOneOf(contextCollectionNames, "context collection", value);
}

export function assertContextFrameInclude(value: string): ContextFrameInclude {
  return assertOneOf(contextFrameIncludes, "context include", value);
}

export function assertRetrievalBudgetMode(value: string): RetrievalBudgetMode {
  return assertOneOf(retrievalBudgetModes, "retrieval budget mode", value);
}

export function assertRetrievalBudgetTier(value: string): NonNullable<RetrievalBudgetInput["tier"]> {
  return assertOneOf(retrievalBudgetTiers, "retrieval budget tier", value);
}

export function parseContextFrameIncludes(value: unknown): ContextFrameInclude[] | undefined {
  const items = parseCsv(value);
  return items?.map(assertContextFrameInclude);
}

export function parseContextFrameResourceIncludes(value: unknown): ContextFrameResourceRel[] | undefined {
  const items = parseCsv(value);
  return items?.map((item) => parseContextFrameResourceRel(item).rel);
}

// P2.A5: --usedItems takes a JSON array of { sourceKind, sourceId } pairs — the retrieval
// items the agent actually used, copied from the frame's retrieval.items.
const retrievalSourceKinds: RetrievalSourceKind[] = ["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"];

export function parseUsedRetrievalItems(value: string): ToolEnrichmentUsedItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("--usedItems must be a JSON array of { sourceKind, sourceId } objects.");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("--usedItems must be a JSON array of { sourceKind, sourceId } objects.");
  }
  return parsed.map((item, index) => {
    const sourceKind = (item as { sourceKind?: unknown })?.sourceKind;
    const sourceId = (item as { sourceId?: unknown })?.sourceId;
    if (typeof sourceKind !== "string" || !retrievalSourceKinds.includes(sourceKind as RetrievalSourceKind)) {
      throw new Error(`--usedItems[${index}].sourceKind must be one of: ${retrievalSourceKinds.join(", ")}`);
    }
    if (typeof sourceId !== "string" || sourceId.length === 0) {
      throw new Error(`--usedItems[${index}].sourceId must be a non-empty string.`);
    }
    return { sourceKind: sourceKind as RetrievalSourceKind, sourceId };
  });
}

// Sticky-lens flag semantics: an omitted --intent inherits the persisted actor-scope
// intent; an explicit empty --intent "" is the clear signal (null); anything else binds.
export function sessionIntentFromFlag(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  return text.trim() === "" ? null : text;
}

// Goal-lens flag semantics mirror the API's nullable goalId contract: omission lets
// normal inheritance/auto-binding run, while an explicit `null` (or empty value)
// clears the active lens. Keep real goal ids/names verbatim for downstream lookup.
export function goalIdFromFlag(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  const normalized = text.trim();
  return normalized === "" || normalized.toLowerCase() === "null" ? null : text;
}

export function parseRetrievalBudget(flags: Record<string, unknown>): RetrievalBudgetInput | undefined {
  const budgetMode = flags.budgetMode ? assertRetrievalBudgetMode(String(flags.budgetMode)) : undefined;
  const hasCustomBudget = Boolean(flags.budget || flags.maxItems || flags.maxTokens || flags.perSourceSoftCap || (budgetMode && budgetMode !== "wire"));
  if (!hasCustomBudget) return undefined;
  return {
    tier: flags.budget ? assertRetrievalBudgetTier(String(flags.budget)) : flags.maxItems || flags.maxTokens ? "custom" : undefined,
    maxItems: flags.maxItems ? Number(flags.maxItems) : undefined,
    maxTokens: flags.maxTokens ? Number(flags.maxTokens) : undefined,
    perSourceSoftCap: flags.perSourceSoftCap ? Number(flags.perSourceSoftCap) : undefined,
    budgetMode
  };
}

export function parseContextCollectionLimits(value: unknown): ContextCollectionLimits | undefined {
  const items = parseCsv(value);
  if (!items) return undefined;
  const limits: ContextCollectionLimits = {};
  for (const item of items) {
    const [rawName, rawLimit] = item.split("=");
    const name = assertContextCollectionName((rawName ?? "").trim());
    const limit = Number((rawLimit ?? "").trim());
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`Invalid limit for ${name}. Use positive integers, for example receipts=40,facts=4.`);
    }
    limits[name] = limit;
  }
  return limits;
}

export function assertKeyScope(value: string): EncryptionKeyScope {
  return assertOneOf(keyScopes, "key scope", value);
}

export function assertSensitivity(value: string): SensitivityLevel {
  return assertOneOf(sensitivities, "sensitivity", value);
}

export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function parseMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const parsed = parseMaybeJson(String(value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function parseRecordPayload(value: unknown, flagName: string): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const parsed = parseMaybeJson(String(value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${flagName} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

// The CLI's timestamp surface is narrower than the core grammar on purpose: seconds are
// MANDATORY, the date/time separator and UTC designator must be uppercase, and a numeric offset
// must carry its colon. Shape is checked here; whether the instant actually EXISTS on the calendar
// is decided by @serai/core's parseIsoInstant, which is the single shared contract. A regex over
// Date.parse used to pass 2026-02-30 / 2026-13-01 / hour 25 because Date normalizes them into a
// different, real instant — an operator's window bound then silently meant a day they never typed.
const CLI_ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const CLI_ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?[+-]\d{2}:\d{2}$/;

/**
 * Validate an operator-supplied timestamp flag and return the EXACT instant behind it.
 *
 * Callers that order or compare events must use the returned `epochNanos`: `epochMs` (and
 * `Date.parse`) truncate at the millisecond, which makes a `.000500Z` lower bound wrongly admit a
 * `.000400Z` event.
 */
export function parseStrictIsoTimestamp(value: string, flagName: string): IsoInstant {
  const shapeOk = CLI_ISO_UTC.test(value) || CLI_ISO_OFFSET.test(value);
  const instant = shapeOk ? parseIsoInstant(value) : null;
  if (!instant) {
    throw new CliInputError(`${flagName} must be a strict ISO-8601 UTC timestamp (got "${value}").`, "INVALID_TOOL_INPUT");
  }
  return instant;
}

export function assertStrictIsoTimestamp(value: string, flagName: string): string {
  // Accept canonical UTC (…Z) verbatim, and also any RFC3339 numeric offset
  // (…+HH:MM / …-HH:MM, including +00:00) which we normalize to canonical UTC Z.
  // The watch loop's own returned cursor is always Z, but operators paste
  // --sinceTime straight from logs/receipts that carry a +00:00 offset; rejecting
  // those forced a manual rewrite. Normalizing also keeps cursors byte-stable so
  // a relaunched watch compares the same string the previous arm emitted.
  const instant = parseStrictIsoTimestamp(value, flagName);
  // Canonical UTC is already byte-stable (and preserves sub-ms precision); only
  // offset forms need conversion through Date, which lands on millisecond Z.
  return instant.utcDesignator ? value : new Date(instant.epochMs).toISOString();
}

export function assertProjectionFormat(value: string): "json" | "yaml" {
  if (value === "json" || value === "yaml") return value;
  throw new Error("--format must be json or yaml.");
}

export function readRecipeManifestFromFlags(flags: Record<string, unknown>): { manifest: unknown; sourceFormat: "json" | "yaml" | "object" } {
  if (flags.path) {
    const source = readFileSync(String(flags.path), "utf8");
    const format = String(flags.path).endsWith(".yaml") || String(flags.path).endsWith(".yml") ? "yaml" : "json";
    return { manifest: parseRecipeManifestProjection(source, format), sourceFormat: format };
  }
  if (flags.input) {
    return { manifest: parseRecipeManifestProjection(String(flags.input), assertProjectionFormat(String(flags.format ?? "json"))), sourceFormat: assertProjectionFormat(String(flags.format ?? "json")) };
  }
  if (flags.content) {
    return { manifest: parseRecipeManifestProjection(String(flags.content), assertProjectionFormat(String(flags.format ?? "json"))), sourceFormat: assertProjectionFormat(String(flags.format ?? "json")) };
  }
  throw new Error("recipe manifest requires --path, --input, or --content.");
}

export function readAgentTemplateManifestFromFlags(flags: Record<string, unknown>): { manifest: unknown; sourceFormat: "json" | "yaml" | "object" } {
  if (flags.path) {
    const source = readFileSync(String(flags.path), "utf8");
    const format = String(flags.path).endsWith(".yaml") || String(flags.path).endsWith(".yml") ? "yaml" : "json";
    return { manifest: parseAgentTemplateManifestProjection(source, format), sourceFormat: format };
  }
  if (flags.input) {
    return { manifest: parseAgentTemplateManifestProjection(String(flags.input), assertProjectionFormat(String(flags.format ?? "json"))), sourceFormat: assertProjectionFormat(String(flags.format ?? "json")) };
  }
  if (flags.content) {
    return { manifest: parseAgentTemplateManifestProjection(String(flags.content), assertProjectionFormat(String(flags.format ?? "json"))), sourceFormat: assertProjectionFormat(String(flags.format ?? "json")) };
  }
  throw new Error("agent template manifest requires --path, --input, or --content.");
}

export function parseStringRecord(value: unknown, flagName: string): Record<string, string> | undefined {
  const parsed = parseRecordPayload(value, flagName);
  if (!parsed) return undefined;
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item !== "string") throw new Error(`${flagName}.${key} must be a string.`);
  }
  return parsed as Record<string, string>;
}

export function parseSurfaceList(value: unknown): AgentSurface[] | undefined {
  if (!value) return undefined;
  return String(value).split(",").map((item) => assertSurface(item.trim())).filter(Boolean);
}

export function firstFileRef(value: unknown): string | undefined {
  if (!value) return undefined;
  return String(value).split(",").map((item) => item.trim()).find(Boolean);
}

function documentFileRefLooksText(mimeType: string | undefined): boolean {
  return !mimeType || mimeType.startsWith("text/") || mimeType.includes("json") || mimeType.includes("csv") || mimeType === "image/svg+xml";
}

function readDocumentTextFileRef(fileRef: string, mimeType: string | undefined): string {
  if (!documentFileRefLooksText(mimeType)) {
    throw new Error("document --fileRef only imports text files; store binary content behind --rawContentRef vault://...");
  }
  try {
    if (!statSync(fileRef).isFile()) throw new Error("not a file");
    const bytes = readFileSync(fileRef);
    if (bytes.includes(0)) {
      throw new Error("binary content is not supported by --fileRef; store it behind --rawContentRef vault://...");
    }
    return bytes.toString("utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`document --fileRef could not read text file ${fileRef}: ${message}`);
  }
}

export function documentWritePayloadFromFlags(flags: Record<string, unknown>): {
  path?: string;
  title?: string;
  mimeType?: string;
  content?: string;
  contentBase64?: string;
  rawContentRef?: string;
  metadata?: Record<string, unknown>;
  acceptSecretRiskReason?: string;
} {
  const fileRef = firstFileRef(flags.fileRef);
  const metadata = parseMetadata(flags.metadata);
  const mimeType = flags.mimeType ? String(flags.mimeType) : undefined;
  const fileRefIsVaultRef = fileRef?.startsWith("vault://") ?? false;
  const rawContentRef = flags.rawContentRef
    ? String(flags.rawContentRef)
    : fileRefIsVaultRef
      ? fileRef
      : undefined;

  let content = flags.content ? String(flags.content) : undefined;
  let contentBase64 = flags.contentBase64 ? String(flags.contentBase64) : undefined;
  if (!content && !contentBase64 && fileRef && !fileRefIsVaultRef) {
    content = readDocumentTextFileRef(fileRef, mimeType);
  }

  return {
    path: flags.path ? String(flags.path) : fileRef,
    title: flags.title ? String(flags.title) : flags.name ? String(flags.name) : undefined,
    mimeType,
    content,
    contentBase64,
    rawContentRef,
    metadata,
    acceptSecretRiskReason: flags.acceptSecretRisk ? String(flags.acceptSecretRisk) : undefined
  };
}

export function requireDocumentId(flags: Record<string, unknown>): string {
  const id = flags.documentId ?? flags.resourceId;
  if (!id) throw new Error("Document command requires --documentId (or --resourceId).");
  return String(id);
}

export function requireTargetRevision(flags: Record<string, unknown>): string {
  const id = flags.targetRevision;
  if (!id) throw new Error("document-restore requires --targetRevision.");
  return String(id);
}

export function documentReplacementContentFromFlags(flags: Record<string, unknown>): string {
  if (flags.replacementContentBase64 !== undefined) {
    return Buffer.from(String(flags.replacementContentBase64), "base64").toString("utf8");
  }
  if (flags.replacementContent !== undefined) return String(flags.replacementContent);
  if (flags.contentBase64 !== undefined) return Buffer.from(String(flags.contentBase64), "base64").toString("utf8");
  if (flags.content !== undefined) return String(flags.content);
  throw new Error("document-edit-lines requires --replacementContent, --replacementContentBase64, --content, or --contentBase64.");
}

// ------------------------------------------------------------------------------------------------
// Operations Layer v1 (dataset/operation verbs)
// ------------------------------------------------------------------------------------------------

export function assertDatasetStatus(value: string): DatasetStatus {
  if ((datasetStatusValues as readonly string[]).includes(value)) return value as DatasetStatus;
  throw new CliInputError(`--status must be one of ${datasetStatusValues.join(", ")} (got "${value}").`);
}

export function assertOperationStatus(value: string): OperationStatus {
  if ((operationStatusValues as readonly string[]).includes(value)) return value as OperationStatus;
  throw new CliInputError(`--status must be one of ${operationStatusValues.join(", ")} (got "${value}").`);
}

export function assertOperationDatasetLinkRole(value: string): OperationDatasetLinkRole {
  if ((operationDatasetLinkRoles as readonly string[]).includes(value)) return value as OperationDatasetLinkRole;
  throw new CliInputError(`--role must be one of ${operationDatasetLinkRoles.join(", ")} (got "${value}").`);
}

/**
 * Dataset ingest rows come from --input (inline JSON) or --file (path to a JSON file). Either may
 * hold a bare array of rows or an object with a `rows` array. Validation of each row's shape stays
 * in core (validateRow at ingest); this only pins the envelope so a malformed flag fails with a
 * flag-shaped error instead of a deep core throw.
 */
export function parseDatasetIngestRows(flags: Record<string, unknown>): DatasetIngestRowInput[] {
  let raw: unknown;
  if (flags.input) {
    raw = parseMaybeJson(String(flags.input));
    if (typeof raw === "string") throw new Error("--input must be valid JSON (an array of rows or {rows: [...]}).");
  } else if (flags.file) {
    try {
      raw = JSON.parse(readFileSync(String(flags.file), "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`--file could not be read as JSON: ${message}`);
    }
  } else {
    throw new Error("dataset ingest requires rows via --input '<json>' or --file <path>.");
  }
  const rows = Array.isArray(raw) ? raw : (raw as Record<string, unknown> | undefined)?.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("dataset ingest rows must be a non-empty JSON array (or {rows: [...]}).");
  }
  return rows as DatasetIngestRowInput[];
}

/** Agent-reported KPI values at cycle close: [{key, value}] or a {key: value} map. */
export function parseReportedKpis(value: unknown): Array<{ key: string; value: number | null }> | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = parseMaybeJson(String(value));
  if (Array.isArray(parsed)) return parsed as Array<{ key: string; value: number | null }>;
  if (parsed && typeof parsed === "object") {
    return Object.entries(parsed as Record<string, unknown>).map(([key, raw]) => ({
      key,
      value: typeof raw === "number" && Number.isFinite(raw) ? raw : null
    }));
  }
  throw new Error("--reportedKpis must be a JSON array of {key, value} or a {key: value} object.");
}
