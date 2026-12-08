import { createHash, randomUUID } from "node:crypto";
import { hasGovernancePrivilege, resolveActorAccess } from "./access.js";
import { adoptDormantHarnessProfile, createHarnessProfile, findHarnessProfileByNaturalKey, resolveHarnessProfiles } from "./harness.js";
import { createReceipt, sha256 } from "./receipt.js";
import {
  GOVERNANCE_MUTATING_HUB_TOOL_NAMES,
  isGovernanceMutatingHubTool
} from "./registry/control-verbs.js";
import { knobNumber } from "./tuning/index.js";
import type { ToolTrustPresetInput, ToolTrustPresetPlan } from "./trust-presets.js";
import type {
  AgentHarnessProfile,
  AgentSurface,
  HubDataset,
  JevConsentRule,
  ResourceScope,
  RiskLevel,
  ToolCallReceipt,
  ToolTrustPreset,
  ToolTrustPresetDecision,
  ToolTrustPresetScope,
  UUID
} from "./types.js";

/**
 * Prebuilt operating modes — a named bundle of harness enforcement + tool-trust
 * presets that replaces hand-wiring policy. A mode is the Serai analogue of a
 * harness "profile preset": `hub mode set yolo` makes the gate behave like Claude
 * Code's `--dangerously-skip-permissions`; `safe` locks everything behind approval;
 * `read-only` blocks every mutation; `standard` is the sensible default.
 *
 * Modes compose over the EXISTING primitives — they never touch the policy engine:
 *   - enforcement posture → AgentHarnessProfile.rules.enforcement (binding/advisory)
 *   - per-tool decisions   → ToolTrustPreset rows layered by effectiveToolTrustPolicyBundle
 *
 * Switching modes UPDATES the per-(scope,surface,risk) preset rows in place (reusing
 * row ids) and EXPIRES the slots the new mode does not define, so a looser mode can
 * never be silently blocked by a stricter mode's leftover rows (and so the Supabase
 * matrix UNIQUE index on tool_trust_presets is never violated by stacked rows).
 */
export type ModeName = "standard" | "dogfood" | "safe" | "read-only" | "yolo";

export const MODE_NAMES: ModeName[] = ["standard", "dogfood", "safe", "read-only", "yolo"];

/** The wildcard risk bands a mode reasons over, in escalating order. */
export const MODE_RISK_SLOTS: RiskLevel[] = ["read", "write", "external", "destructive"];

/** Legacy/default explicit TTL value retained for callers that choose a time-boxed mode. */
export const DEFAULT_MODE_TTL_MS = knobNumber("modes.defaultModeTtlMs");

/** Marker stamped on every preset a mode provisions, so activation can find + supersede them. */
export const MODE_PRESET_MARKER = "seraiMode" as const;

/**
 * Governance-mutating verbs must never inherit a mode's wildcard `always_allow`: otherwise
 * yolo could extend, re-grant, or hand out its own authority. DERIVED from the canonical
 * registry rather than hand-typed — the hand-typed version carried nine names that exist in
 * no catalog, so it protected two verbs while reading as thirteen.
 */
export const ALWAYS_ALLOW_CONTROL_VERBS = GOVERNANCE_MUTATING_HUB_TOOL_NAMES;

export { isGovernanceMutatingHubTool };

export interface ModeToolDefault {
  riskLevel: RiskLevel;
  decision: ToolTrustPresetDecision;
}

export interface SeraiModeReach {
  /** The calls whose risk-level decisions are actually changed by this mode's wildcard presets. */
  governedTools: string;
  /** The agent-native path that does not consult those wildcard presets. */
  localAllowTools: string;
  /** Local guards evaluated before an agent-native primitive can reach the local-allow path. */
  guardExceptions: string;
}

export interface SeraiMode {
  name: ModeName;
  title: string;
  description: string;
  /** Honest boundary of the mode's wildcard trust presets at the filesystem hook. */
  reach: SeraiModeReach;
  /**
   * PreToolUse posture. standard/dogfood/safe/read-only are `binding` (gates enforce).
   * yolo is `advisory` (operator decision, 2026-06-11): every check still runs and
   * every decision/receipt is persisted, but nothing blocks or asks — yolo means
   * "keep the receipts and the hub context, drop the gates".
   */
  enforcement: "advisory" | "binding";
  /**
   * Per-risk wildcard decisions. A risk band that is OMITTED is left at the hub
   * default (read → allowed; write/external/destructive → approval-gated). Only the
   * bands listed here get an explicit `*` preset.
   */
  toolDefaults: ModeToolDefault[];
  /** When set, the mode auto-expires after this many ms. */
  defaultTtlMs?: number;
}

const MODE_REACH: SeraiModeReach = {
  governedTools: "Hub-routed catalog and MCP tools, through wildcard trust presets by risk level.",
  localAllowTools: "Agent-native primitives can resolve as local-allow without consulting those presets.",
  guardExceptions: "Secret-file, memory, and skill write guards run before local-allow and remain outside mode presets."
};

export const SERAI_MODES: Record<ModeName, SeraiMode> = {
  standard: {
    name: "standard",
    title: "Standard",
    description:
      "Hub-routed catalog/MCP reads flow; write, external, and destructive risks ask for approval. Agent-native primitives can resolve local-allow after secret-file, memory, and skill guards, outside these presets.",
    reach: MODE_REACH,
    enforcement: "binding",
    toolDefaults: [
      { riskLevel: "write", decision: "ask_before" },
      { riskLevel: "external", decision: "ask_before" },
      { riskLevel: "destructive", decision: "ask_before" }
    ]
  },
  dogfood: {
    name: "dogfood",
    title: "Dogfood",
    description:
      "Hub-routed catalog/MCP write, external, and destructive risks ask for approval; egress-shaped native Bash gets dogfood checkpoints. Other agent-native primitives can resolve local-allow after secret-file, memory, and skill guards.",
    reach: MODE_REACH,
    enforcement: "binding",
    toolDefaults: [
      { riskLevel: "write", decision: "ask_before" },
      { riskLevel: "external", decision: "ask_before" },
      { riskLevel: "destructive", decision: "ask_before" }
    ]
  },
  safe: {
    name: "safe",
    title: "Safe (strict)",
    description:
      "Every hub-routed catalog/MCP risk level asks for approval. Agent-native primitives can still resolve local-allow after secret-file, memory, and skill guards.",
    reach: MODE_REACH,
    enforcement: "binding",
    toolDefaults: [
      { riskLevel: "read", decision: "ask_before" },
      { riskLevel: "write", decision: "ask_before" },
      { riskLevel: "external", decision: "ask_before" },
      { riskLevel: "destructive", decision: "ask_before" }
    ]
  },
  "read-only": {
    name: "read-only",
    title: "Read-only (plan)",
    description:
      "Hub-routed catalog/MCP reads flow while write, external, and destructive risks are blocked. Agent-native primitives can still resolve local-allow after secret-file, memory, and skill guards.",
    reach: MODE_REACH,
    enforcement: "binding",
    toolDefaults: [
      { riskLevel: "write", decision: "never_allow" },
      { riskLevel: "external", decision: "never_allow" },
      { riskLevel: "destructive", decision: "never_allow" }
    ]
  },
  yolo: {
    name: "yolo",
    title: "YOLO",
    description:
      "Serai records policy, approval, inspector and hook recommendations without blocking or asking while active. Agent and user permissions remain in control, and tools still report their own technical failures.",
    reach: {
      ...MODE_REACH,
      guardExceptions: "Under active yolo, secret-file, memory, and skill guards run for audit only and never block or ask."
    },
    enforcement: "advisory",
    toolDefaults: [
      { riskLevel: "read", decision: "always_allow" },
      { riskLevel: "write", decision: "always_allow" },
      { riskLevel: "external", decision: "always_allow" },
      { riskLevel: "destructive", decision: "always_allow" }
    ]
  }
};

export function listModes(): SeraiMode[] {
  return MODE_NAMES.map((name) => SERAI_MODES[name]);
}

export function getMode(name: string): SeraiMode | undefined {
  return isModeName(name) ? SERAI_MODES[name] : undefined;
}

export function isModeName(value: string): value is ModeName {
  return (MODE_NAMES as string[]).includes(value);
}

/** Resolve the effective preset scope for an activation, defaulting to project when a project is in play. */
export function resolveModeScope(input: { scope?: ToolTrustPresetScope; projectId?: UUID }): ToolTrustPresetScope {
  if (input.scope) return input.scope;
  return input.projectId ? "project" : "workspace";
}

// The minimal store surface a mode activation needs, so InMemoryHubStore and
// SupabaseHubStore can share one implementation (mirrors SeatTemplateOnboardStore).
export interface ModeStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
  appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset;
  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan;
}

export interface ApplyModeInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  mode: string;
  scope?: ToolTrustPresetScope;
  sessionId?: UUID;
  /** When set, use the legacy single-surface slot/profile behavior; omitted means all surfaces. */
  surfaceOverride?: AgentSurface;
  /**
   * Seat-targeted modes govern only the per-actor trust-preset layer. Harness profiles have
   * no actor column, so they are not touched; ActiveModeView.hookEnforcement reports the
   * scope-level posture the hook will still use.
   */
  targetActorId?: UUID;
  /** Optional time-box (ms). Modes are persistent unless explicitly set. */
  ttlMs?: number;
  now?: string;
}

export interface ApplyModeResult {
  mode: SeraiMode;
  scope: ToolTrustPresetScope;
  /**
   * The surface that ASKED for the change (the caller's own identity, `--surface`).
   * It does NOT describe who the mode applies to — read `appliesToSurface` for that.
   */
  surface: AgentSurface;
  /**
   * Who the provisioned presets actually bind: one surface when the caller opted into
   * legacy single-surface targeting (`--onlySurface`), otherwise `"all"`. Reporting only
   * `surface` read as a per-surface activation while the write was workspace-wide across
   * every surface, so the envelope now states the written targeting outright.
   */
  appliesToSurface: AgentSurface | "all";
  expiresAt?: string;
  harnessProfile?: AgentHarnessProfile;
  presets: ToolTrustPresetPlan[];
  expired: ToolTrustPreset[];
  receipt: ToolCallReceipt;
}

export interface ClearModeInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  scope?: ToolTrustPresetScope;
  sessionId?: UUID;
  /** When set, clear only legacy rows/profile state for this single surface; omitted means all surfaces. */
  surfaceOverride?: AgentSurface;
  /**
   * Seat-targeted clears address only that actor's trust-preset rows. Omitting this field clears
   * only the scope-wide (actor-null) rows and leaves seat rows intact.
   */
  targetActorId?: UUID;
  now?: string;
}

export interface ClearModeResult {
  scope: ToolTrustPresetScope;
  /** The caller's own surface (`--surface`), not the cleared targeting. */
  surface: AgentSurface;
  /** Which surface's presets were cleared: one surface under `--onlySurface`, else `"all"`. */
  appliesToSurface: AgentSurface | "all";
  expired: ToolTrustPreset[];
  harnessProfile?: AgentHarnessProfile;
  receipt: ToolCallReceipt;
}

function isModePreset(preset: ToolTrustPreset): boolean {
  return Boolean((preset.metadata as { [MODE_PRESET_MARKER]?: unknown } | undefined)?.[MODE_PRESET_MARKER]);
}

// The preset-scope coordinates a mode writes its `*` rows under.
function presetCoords(input: { scope: ToolTrustPresetScope; projectId?: UUID; sessionId?: UUID }): {
  projectId?: UUID;
  sessionId?: UUID;
} {
  return {
    projectId: input.scope === "workspace" ? undefined : input.projectId,
    sessionId: input.scope === "session" ? input.sessionId : undefined
  };
}

// The harness profile that turns gating ON lives at global (workspace mode) or project
// scope — it has no session scope, so a session mode still anchors a project profile.
function harnessProjectId(scope: ToolTrustPresetScope, projectId?: UUID): UUID | undefined {
  return scope === "workspace" ? undefined : projectId;
}

function uuidFromSeed(seed: string): UUID {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}` as UUID;
}

function modeHarnessProfileId(input: {
  workspaceId: UUID;
  projectId?: UUID;
  surface: AgentHarnessProfile["surface"];
}): UUID {
  const scopeKey = input.projectId ? `project:${input.projectId}` : "global";
  return uuidFromSeed(`mode:harness-profile:${input.workspaceId}:${scopeKey}:${input.surface}`);
}

/**
 * The id of a workspace's global, all-surface harness profile: the row modes.ts creates on the
 * first `hub mode set`, and the one row `agent_harness_profiles_global_surface_idx` allows per
 * workspace. Any other owner of that row (the Jev consent flag) creates it under this same id so
 * both converge on one row instead of colliding on the index.
 */
export function workspaceModeHarnessProfileId(workspaceId: UUID): UUID {
  return modeHarnessProfileId({ workspaceId, surface: "all" });
}

/** The disclosure version a stored Jev consent must carry (`JEV_DISCLOSURE_VERSION`). */
export const JEV_CONSENT_RULE_VERSION = "jev-consent.v1" as const;
const JEV_CONSENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JEV_CONSENT_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Read the Jev master opt-in from a profile's `rules.jev`. Pure and network-free on purpose: the
 * agent-first contract (compiled on hook paths) derives its model-execution statement from the
 * same function the Jev runner admits calls with, so the contract can never say "off" while the
 * arm runs. Anything malformed, foreign or from another disclosure version reads as absent (off).
 */
export function readJevConsentRule(profile: Pick<AgentHarnessProfile, "rules" | "workspaceId" | "scope" | "projectId" | "surface"> | undefined, workspaceId: UUID): JevConsentRule | undefined {
  if (!profile || profile.workspaceId !== workspaceId || profile.scope !== "global" || profile.projectId || profile.surface !== "all") return undefined;
  const raw: unknown = profile.rules.jev;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rule = raw as Record<string, unknown>;
  if (rule.version !== JEV_CONSENT_RULE_VERSION || rule.workspaceId !== workspaceId || typeof rule.enabled !== "boolean") return undefined;
  if (typeof rule.receiptId !== "string" || !JEV_CONSENT_UUID_RE.test(rule.receiptId)) return undefined;
  if (typeof rule.actorId !== "string" || !rule.actorId || typeof rule.changedAt !== "string" || !JEV_CONSENT_TIMESTAMP_RE.test(rule.changedAt) || !Number.isFinite(Date.parse(rule.changedAt))) return undefined;
  return {
    version: JEV_CONSENT_RULE_VERSION,
    workspaceId,
    enabled: rule.enabled,
    receiptId: rule.receiptId,
    actorId: rule.actorId,
    changedAt: new Date(Date.parse(rule.changedAt)).toISOString()
  };
}

/** The workspace's Jev consent, read from its one global all-surface profile (enabled or not). */
export function workspaceJevConsent(dataset: Pick<HubDataset, "harnessProfiles">, workspaceId: UUID): JevConsentRule | undefined {
  return readJevConsentRule(findHarnessProfileByNaturalKey(dataset, { workspaceId, surface: "all" }), workspaceId);
}

/** True only when the workspace has switched the Jev typed scorer on. */
export function workspaceJevScorerEnabled(dataset: Pick<HubDataset, "harnessProfiles">, workspaceId: UUID): boolean {
  return workspaceJevConsent(dataset, workspaceId)?.enabled === true;
}

function modePresetSlotMatches(
  preset: ToolTrustPreset,
  match: {
    workspaceId: UUID;
    scope: ToolTrustPresetScope;
    projectId?: UUID;
    sessionId?: UUID;
    surface?: AgentSurface;
    targetActorId?: UUID;
    riskLevel: RiskLevel;
  }
): boolean {
  return (
    isModePreset(preset) &&
    preset.workspaceId === match.workspaceId &&
    preset.scope === match.scope &&
    (preset.projectId ?? undefined) === (match.projectId ?? undefined) &&
    (preset.sessionId ?? undefined) === (match.sessionId ?? undefined) &&
    (preset.surface ?? undefined) === (match.surface ?? undefined) &&
    (preset.actorId ?? undefined) === (match.targetActorId ?? undefined) &&
    preset.toolPattern === "*" &&
    (preset.riskLevel ?? undefined) === match.riskLevel
  );
}

function findModePresetSlot(
  dataset: HubDataset,
  match: {
    workspaceId: UUID;
    scope: ToolTrustPresetScope;
    projectId?: UUID;
    sessionId?: UUID;
    surface?: AgentSurface;
    targetActorId?: UUID;
    riskLevel: RiskLevel;
  }
): ToolTrustPreset | undefined {
  return dataset.toolTrustPresets.find((preset) => modePresetSlotMatches(preset, match));
}

/**
 * Every row in this matrix slot that is still live at `now`. Duplicate batches can exist
 * (repeated mode:set runs that minted fresh ids); slot operations must see ALL of them —
 * picking only the first match lets an already-expired row shadow live duplicates, leaving
 * always_allow rows active after a clear that reported success.
 */
function findActiveModePresetSlots(
  dataset: HubDataset,
  match: {
    workspaceId: UUID;
    scope: ToolTrustPresetScope;
    projectId?: UUID;
    sessionId?: UUID;
    surface?: AgentSurface;
    targetActorId?: UUID;
    riskLevel: RiskLevel;
  },
  now: string
): ToolTrustPreset[] {
  return dataset.toolTrustPresets.filter(
    (preset) => modePresetSlotMatches(preset, match) && !isPresetExpired(preset, now)
  );
}

function modePresetBaseMatches(
  preset: ToolTrustPreset,
  match: { workspaceId: UUID; scope: ToolTrustPresetScope; projectId?: UUID; sessionId?: UUID; targetActorId?: UUID }
): boolean {
  return (
    isModePreset(preset) &&
    preset.workspaceId === match.workspaceId &&
    preset.scope === match.scope &&
    (preset.projectId ?? undefined) === (match.projectId ?? undefined) &&
    (preset.sessionId ?? undefined) === (match.sessionId ?? undefined) &&
    (preset.actorId ?? undefined) === (match.targetActorId ?? undefined) &&
    preset.toolPattern === "*"
  );
}

function modePresetAppliesToSurface(preset: ToolTrustPreset, surface: AgentSurface): boolean {
  return preset.surface === undefined || preset.surface === surface;
}

function findActiveModePresetSlotsForClear(
  dataset: HubDataset,
  match: {
    workspaceId: UUID;
    scope: ToolTrustPresetScope;
    projectId?: UUID;
    sessionId?: UUID;
    surfaceOverride?: AgentSurface;
    targetActorId?: UUID;
    riskLevel: RiskLevel;
  },
  now: string
): ToolTrustPreset[] {
  return dataset.toolTrustPresets.filter(
    (preset) =>
      modePresetBaseMatches(preset, match) &&
      (preset.riskLevel ?? undefined) === match.riskLevel &&
      (match.surfaceOverride ? preset.surface === match.surfaceOverride : true) &&
      !isPresetExpired(preset, now)
  );
}

function findActiveLegacySurfaceModePresetSlots(
  dataset: HubDataset,
  match: { workspaceId: UUID; scope: ToolTrustPresetScope; projectId?: UUID; sessionId?: UUID; targetActorId?: UUID; riskLevel: RiskLevel },
  now: string
): ToolTrustPreset[] {
  return dataset.toolTrustPresets.filter(
    (preset) =>
      modePresetBaseMatches(preset, match) &&
      preset.surface !== undefined &&
      (preset.riskLevel ?? undefined) === match.riskLevel &&
      !isPresetExpired(preset, now)
  );
}

function writeModeHarnessProfile(
  store: ModeStore,
  base: AgentHarnessProfile,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentHarnessProfile["surface"];
    scope: ToolTrustPresetScope;
    enforcement: "advisory" | "binding";
    mode?: ModeName;
    now: string;
  }
): AgentHarnessProfile {
  const profileProjectId = harnessProjectId(input.scope, input.projectId);
  const expectedScope: ResourceScope = profileProjectId ? "project" : "global";
  const profile: AgentHarnessProfile = {
    ...base,
    scope: expectedScope,
    projectId: profileProjectId,
    surface: input.surface,
    enabled: true,
    rules: {
      ...base.rules,
      enforcement: input.scope === "session" ? base.rules.enforcement : input.enforcement,
      // A session-scoped activation shares this project-anchored profile with every other session
      // (the profile has no session scope). Writing the marker here would let one session's mode
      // overwrite the marker every other session reports. So for session scope PRESERVE the existing
      // marker (project/workspace modes own it); session mode is derived from session presets instead.
      mode: input.scope === "session" ? base.rules.mode : input.mode
    },
    updatedAt: input.now
  };
  return store.appendHarnessProfile(profile);
}

function resolveModeHarnessProfiles(
  store: ModeStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentSurface;
    surfaceOverride?: AgentSurface;
    scope: ToolTrustPresetScope;
    enforcement: "advisory" | "binding";
    mode?: ModeName;
    targetActorId?: UUID;
    now: string;
  }
): AgentHarnessProfile[] {
  if (input.targetActorId) return [];

  const dataset = store.snapshot();
  const profileProjectId = harnessProjectId(input.scope, input.projectId);
  if (input.surfaceOverride) {
    const existing = resolveHarnessProfiles(dataset, {
      workspaceId: input.workspaceId,
      projectId: profileProjectId,
      surface: input.surfaceOverride,
      exactScope: true
    })[0];
    const base =
      existing ??
      adoptDormantHarnessProfile(dataset, createHarnessProfile({
        id: modeHarnessProfileId({
          workspaceId: input.workspaceId,
          projectId: profileProjectId,
          surface: input.surfaceOverride
        }),
        workspaceId: input.workspaceId,
        projectId: profileProjectId,
        surface: input.surfaceOverride,
        enforcement: input.scope === "session" ? "binding" : input.enforcement
      }));
    return [
      writeModeHarnessProfile(store, base, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        surface: input.surfaceOverride,
        scope: input.scope,
        enforcement: input.enforcement,
        mode: input.mode,
        now: input.now
      })
    ];
  }

  const enabledProfiles = resolveHarnessProfiles(dataset, {
    workspaceId: input.workspaceId,
    projectId: profileProjectId,
    exactScope: true
  });
  const allSurface = enabledProfiles.find((profile) => profile.surface === "all");
  const bases = [...enabledProfiles];
  if (!allSurface) {
    // A disabled row may already hold this key (a template uninstall, or the Jev consent flag in a
    // workspace that had no profile yet): reuse its id instead of inserting a second row.
    bases.push(adoptDormantHarnessProfile(dataset, createHarnessProfile({
      id: modeHarnessProfileId({
        workspaceId: input.workspaceId,
        projectId: profileProjectId,
        surface: "all"
      }),
      workspaceId: input.workspaceId,
      projectId: profileProjectId,
      surface: "all"
    })));
  } else if (enabledProfiles.length === 0) {
    bases.push(allSurface);
  }

  return bases.map((base) =>
    writeModeHarnessProfile(store, base, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      surface: base.surface,
      scope: input.scope,
      enforcement: input.enforcement,
      mode: input.mode,
      now: input.now
    })
  );
}

function clearHarnessProfiles(
  store: ModeStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentSurface;
    surfaceOverride?: AgentSurface;
    scope: ToolTrustPresetScope;
    targetActorId?: UUID;
    now: string;
  }
): AgentHarnessProfile[] {
  if (input.targetActorId) return [];

  const dataset = store.snapshot();
  if (input.scope === "session") {
    const current = findGoverningModeHarnessProfile(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      surface: input.surface
    });
    return current ? [current] : [];
  }

  const profileProjectId = harnessProjectId(input.scope, input.projectId);
  const profiles = resolveHarnessProfiles(dataset, {
    workspaceId: input.workspaceId,
    projectId: profileProjectId,
    surface: input.surfaceOverride,
    exactScope: true
  });

  return profiles.map((profile) => {
    if (profile.rules.mode === undefined && profile.rules.enforcement === "binding") return profile;
    return store.appendHarnessProfile({
      ...profile,
      rules: { ...profile.rules, mode: undefined, enforcement: "binding" },
      updatedAt: input.now
    });
  });
}

function findGoverningModeHarnessProfile(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; surface: AgentSurface }
): AgentHarnessProfile | undefined {
  return resolveHarnessProfiles(dataset, input)[0];
}

export function effectiveModeEnforcement(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; surface: AgentSurface; now?: string }
): { enforcement?: "advisory" | "binding"; modeName?: ModeName; expiredOut: boolean } {
  const now = input.now ?? new Date().toISOString();
  const profile = findGoverningModeHarnessProfile(dataset, input);
  if (!profile) return { enforcement: undefined, expiredOut: false };

  const rawMode = profile.rules.mode;
  const modeName = rawMode && isModeName(rawMode) ? rawMode : undefined;
  if (!modeName) return { enforcement: profile.rules.enforcement, expiredOut: false };

  const scope: ToolTrustPresetScope = profile.projectId ? "project" : "workspace";
  const modePresets = dataset.toolTrustPresets.filter(
    (preset) =>
      modePresetBaseMatches(preset, {
        workspaceId: input.workspaceId,
        scope,
        projectId: profile.projectId,
        targetActorId: undefined
      }) &&
      modePresetAppliesToSurface(preset, input.surface) &&
      presetModeName(preset) === modeName
  );
  const expiredOut = modePresets.length > 0 && modePresets.every((preset) => isPresetExpired(preset, now));
  if (expiredOut) return { enforcement: "binding", modeName, expiredOut: true };
  return { enforcement: profile.rules.enforcement, modeName, expiredOut: false };
}

/**
 * Authorize a mode transition. A mode change rewrites the governance posture for a scope, so it
 * requires an owner/admin actor on EVERY surface — the CLI (`mode:set`/`mode:clear`), the MCP
 * governed route, and agent-template installs all reach the store methods, so gating here closes
 * the escalation regardless of caller. An absent/unknown actor resolves to `role: undefined`,
 * which fails `hasGovernancePrivilege` — omission does NOT skip the gate.
 */
function assertModeMutationAuthority(
  store: ModeStore,
  input: { workspaceId: UUID; actorId: UUID }
): void {
  const role = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId).role;
  if (!hasGovernancePrivilege(role)) {
    throw new Error(`Operating-mode changes require an owner or admin actor; got ${role ?? "no active role"}.`);
  }
}

/**
 * Activate a prebuilt mode for a scope. Ensures a binding harness profile exists (so
 * the PreToolUse gate runs at all), provisions one `*` trust preset per risk band the
 * mode defines, and expires any leftover mode preset the new mode does not define.
 * Mirrors onboardSeatFromTemplateOnStore: pure orchestration over the store surface.
 */
export function applyModeOnStore(store: ModeStore, input: ApplyModeInput): ApplyModeResult {
  // Authorize before any validation or store mutation: an unauthorized actor writes nothing and
  // learns nothing about mode/scope validity.
  assertModeMutationAuthority(store, input);
  const mode = getMode(input.mode);
  if (!mode) {
    throw new Error(`Unknown mode "${input.mode}". Available modes: ${MODE_NAMES.join(", ")}.`);
  }
  const now = input.now ?? new Date().toISOString();
  const scope = resolveModeScope({ scope: input.scope, projectId: input.projectId });
  if (scope === "project" && !input.projectId) {
    throw new Error('Project-scoped mode activation requires a projectId. Pass --project or use --scope workspace.');
  }
  if (scope === "session" && !input.sessionId) {
    throw new Error('Session-scoped mode activation requires a sessionId. Pass --session or use --scope project.');
  }
  if (scope !== "workspace" && !input.projectId) {
    throw new Error("Mode activation requires a projectId to anchor the harness profile. Pass --project or use --scope workspace.");
  }

  const ttlMs = input.ttlMs ?? mode.defaultTtlMs;
  // Guard before any store mutation: a non-positive/non-finite ttl would otherwise surface as an
  // opaque "expiresAt must be in the future" throw from createToolTrustPreset AFTER the harness
  // profile was already persisted, leaving a half-applied mode (profile set, presets not).
  if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new Error("Mode ttlMs must be a positive, finite number of milliseconds.");
  }
  const expiresAtDate = ttlMs !== undefined ? new Date(Date.parse(now) + ttlMs) : undefined;
  // A finite ttl can still carry the expiry past the last representable instant (toISOString would
  // throw a bare RangeError); name the cause before anything is written, like the guard above.
  if (expiresAtDate && !Number.isFinite(expiresAtDate.getTime())) {
    throw new Error("Mode ttlMs puts the expiry outside the supported timestamp range.");
  }
  const expiresAt = expiresAtDate?.toISOString();
  const { projectId: presetProjectId, sessionId: presetSessionId } = presetCoords({
    scope,
    projectId: input.projectId,
    sessionId: input.sessionId
  });
  const presetSurface = input.surfaceOverride;

  const harnessProfiles = resolveModeHarnessProfiles(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    surfaceOverride: input.surfaceOverride,
    scope,
    enforcement: mode.enforcement,
    mode: mode.name,
    targetActorId: input.targetActorId,
    now
  });
  const harnessProfile = harnessProfiles[0];

  const decisionByRisk = new Map<RiskLevel, ToolTrustPresetDecision>(
    mode.toolDefaults.map((entry) => [entry.riskLevel, entry.decision])
  );

  const presets: ToolTrustPresetPlan[] = [];
  const expired: ToolTrustPreset[] = [];
  for (const riskLevel of MODE_RISK_SLOTS) {
    const activeSlots = findActiveModePresetSlots(
      store.snapshot(),
      {
        workspaceId: input.workspaceId,
        scope,
        projectId: presetProjectId,
        sessionId: presetSessionId,
        surface: presetSurface,
        targetActorId: input.targetActorId,
        riskLevel
      },
      now
    );
    const existingSlot = activeSlots[0] ?? findModePresetSlot(store.snapshot(), {
      workspaceId: input.workspaceId,
      scope,
      projectId: presetProjectId,
      sessionId: presetSessionId,
      surface: presetSurface,
      targetActorId: input.targetActorId,
      riskLevel
    });
    const legacySurfaceSlots = input.surfaceOverride
      ? []
      : findActiveLegacySurfaceModePresetSlots(
          store.snapshot(),
          {
            workspaceId: input.workspaceId,
            scope,
            projectId: presetProjectId,
            sessionId: presetSessionId,
            targetActorId: input.targetActorId,
            riskLevel
          },
          now
        );
    // Drain duplicate live rows beyond the one being reused: stacked batches from repeated
    // mode:set runs would otherwise keep gating under the old decision.
    for (const duplicate of [...activeSlots.slice(1), ...legacySurfaceSlots]) {
      expired.push(store.appendToolTrustPreset({ ...duplicate, expiresAt: now, updatedAt: now }));
    }
    const decision = decisionByRisk.get(riskLevel);
    if (decision) {
      // A persistent always_allow is allowed only through this owner/admin-gated mode path.
      // Direct trust-preset writes retain their explicit admin/owner confirmation rail.
      const plan = store.upsertToolTrustPreset({
        dataset: store.snapshot(),
        id: existingSlot?.id ?? randomUUID(),
        workspaceId: input.workspaceId,
        projectId: presetProjectId,
        actorId: input.actorId,
        scope,
        targetActorId: input.targetActorId,
        surface: presetSurface,
        sessionId: presetSessionId,
        toolPattern: "*",
        riskLevel,
        decision,
        reason: `Mode "${mode.name}" ${decision} for ${riskLevel} tools.`,
        expiresAt,
        adminOwnerConfirmation: decision === "always_allow" && expiresAt === undefined,
        now,
        metadata: {
          [MODE_PRESET_MARKER]: true,
          modeName: mode.name,
          modeSlot: riskLevel
        }
      });
      presets.push(plan);
    } else if (existingSlot && !isPresetExpired(existingSlot, now)) {
      // The new mode leaves this band at default — expire the prior mode's row in place
      // (same id/matrix, so no stacked-row conflict) so it stops gating.
      expired.push(store.appendToolTrustPreset({ ...existingSlot, expiresAt: now, updatedAt: now }));
    }
  }

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: presetProjectId,
      actorId: input.actorId,
      sessionId: presetSessionId,
      toolName: "hub_set_mode",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ mode: mode.name, scope, presets: presets.length, expired: expired.length, expiresAt }),
      input: { mode: mode.name, scope, surface: input.surface, surfaceOverride: input.surfaceOverride, targetActorId: input.targetActorId, ttlMs, expiresAt }
    })
  );

  return {
    mode,
    scope,
    surface: input.surface,
    appliesToSurface: presetSurface ?? "all",
    expiresAt,
    harnessProfile,
    presets,
    expired,
    receipt
  };
}

/**
 * Clear any active mode for a scope: expire every mode-provisioned preset (reverting the
 * gate to the hub default — equivalent to `standard`) and drop the mode marker from the
 * harness profile while keeping it binding. Idempotent.
 */
export function clearModeOnStore(store: ModeStore, input: ClearModeInput): ClearModeResult {
  // Clearing a mode reverts governance posture, so it is as privileged as applying one.
  assertModeMutationAuthority(store, input);
  const now = input.now ?? new Date().toISOString();
  const scope = resolveModeScope({ scope: input.scope, projectId: input.projectId });
  // Mirror applyModeOnStore's validation: without these guards a malformed clear silently no-ops
  // (session clear with no sessionId matches zero rows; project clear with no projectId would clear
  // workspace-anchored rows instead), returning a deceptive "executed" receipt that expired nothing.
  if (scope === "project" && !input.projectId) {
    throw new Error('Project-scoped mode clear requires a projectId. Pass --project or use --scope workspace.');
  }
  if (scope === "session" && !input.sessionId) {
    throw new Error('Session-scoped mode clear requires a sessionId. Pass --session or use --scope project.');
  }
  if (scope !== "workspace" && !input.projectId) {
    throw new Error("Mode clear requires a projectId to anchor the scope. Pass --project or use --scope workspace.");
  }
  const { projectId: presetProjectId, sessionId: presetSessionId } = presetCoords({
    scope,
    projectId: input.projectId,
    sessionId: input.sessionId
  });

  const expired: ToolTrustPreset[] = [];
  for (const riskLevel of MODE_RISK_SLOTS) {
    const activeSlots = findActiveModePresetSlotsForClear(
      store.snapshot(),
      {
        workspaceId: input.workspaceId,
        scope,
        projectId: presetProjectId,
        sessionId: presetSessionId,
        surfaceOverride: input.surfaceOverride,
        targetActorId: input.targetActorId,
        riskLevel
      },
      now
    );
    for (const slot of activeSlots) {
      expired.push(store.appendToolTrustPreset({ ...slot, expiresAt: now, updatedAt: now }));
    }
  }

  // Session clears must NOT touch the project-anchored marker: it is shared by every other session
  // in the project, and dropping it would blank a live sibling session's reported mode. The session
  // is reverted purely by expiring its own presets above; resolveActiveMode derives session mode
  // from those presets, not the marker. Project/workspace scopes own the marker, so clear it there.
  const harnessProfiles = clearHarnessProfiles(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    surfaceOverride: input.surfaceOverride,
    scope,
    targetActorId: input.targetActorId,
    now
  });
  const harnessProfile = harnessProfiles[0];

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: presetProjectId,
      actorId: input.actorId,
      sessionId: presetSessionId,
      toolName: "hub_clear_mode",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ scope, expired: expired.length, targetActorId: input.targetActorId }),
      input: { scope, surface: input.surface, surfaceOverride: input.surfaceOverride, targetActorId: input.targetActorId }
    })
  );

  return {
    scope,
    surface: input.surface,
    appliesToSurface: input.surfaceOverride ?? "all",
    expired,
    harnessProfile,
    receipt
  };
}

export interface ActiveModeView {
  scope: ToolTrustPresetScope;
  surface: AgentSurface;
  targetActorId?: UUID;
  mode?: ModeName;
  /** Nominal posture advertised by the active mode. */
  enforcement?: "advisory" | "binding";
  /** Actual PreToolUse posture from the governing scope-level harness profile. */
  hookEnforcement?: "advisory" | "binding";
  harnessProfile?: AgentHarnessProfile;
  presets: Array<{ riskLevel?: RiskLevel; decision: ToolTrustPresetDecision; expiresAt?: string; expired: boolean }>;
  /**
   * True when a mode activated with an explicit ttlMs has
   * had all its presets lapse, so the gate has reverted to hub defaults. Mode-agnostic by design.
   */
  expiredOut: boolean;
}

export function isPresetExpired(preset: Pick<ToolTrustPreset, "expiresAt">, now: string): boolean {
  return Boolean(preset.expiresAt && Date.parse(preset.expiresAt) <= Date.parse(now));
}

/** The mode name a mode-provisioned preset was stamped with (metadata.modeName), if valid. */
function presetModeName(preset: ToolTrustPreset): ModeName | undefined {
  const raw = (preset.metadata as { modeName?: unknown } | undefined)?.modeName;
  return typeof raw === "string" && isModeName(raw) ? raw : undefined;
}

/** Derive the active mode for a (scope, surface): the harness marker + its live presets. */
export function resolveActiveMode(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentSurface;
    scope?: ToolTrustPresetScope;
    sessionId?: UUID;
    targetActorId?: UUID;
    now?: string;
  }
): ActiveModeView {
  const now = input.now ?? new Date().toISOString();
  const scope = resolveModeScope({ scope: input.scope, projectId: input.projectId });
  const { projectId: presetProjectId, sessionId: presetSessionId } = presetCoords({
    scope,
    projectId: input.projectId,
    sessionId: input.sessionId
  });
  const hook = effectiveModeEnforcement(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    now
  });
  const harnessProfile = findGoverningModeHarnessProfile(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface
  });
  const matched = dataset.toolTrustPresets.filter(
    (preset) =>
      modePresetBaseMatches(preset, {
        workspaceId: input.workspaceId,
        scope,
        projectId: presetProjectId,
        sessionId: presetSessionId,
        targetActorId: input.targetActorId
      }) &&
      modePresetAppliesToSurface(preset, input.surface)
  );
  // For session scope the harness marker is project-anchored and session-blind (it reports only the
  // last writer's mode across all sessions in the project), so derive THIS session's mode from its
  // own live presets' metadata. Project/workspace modes own the marker and read it directly.
  let mode: ModeName | undefined;
  if (scope === "session" || input.targetActorId) {
    const rankForSurface = (preset: ToolTrustPreset) => preset.surface === input.surface ? 0 : 1;
    const ranked = [...matched].sort((left, right) =>
      rankForSurface(left) - rankForSurface(right) ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    );
    const liveMode = ranked
      .filter((preset) => !isPresetExpired(preset, now))
      .map(presetModeName)
      .find((name): name is ModeName => Boolean(name));
    mode = liveMode ?? ranked.map(presetModeName).find((name): name is ModeName => Boolean(name));
  } else {
    const rawMode = harnessProfile?.rules.mode;
    mode = rawMode && isModeName(rawMode) ? rawMode : undefined;
  }
  const enforcement = mode ? SERAI_MODES[mode].enforcement : harnessProfile?.rules.enforcement;
  const presets = matched
    .map((preset) => ({
      riskLevel: preset.riskLevel,
      decision: preset.decision,
      expiresAt: preset.expiresAt,
      expired: isPresetExpired(preset, now)
    }))
    .sort((a, b) => MODE_RISK_SLOTS.indexOf(a.riskLevel ?? "read") - MODE_RISK_SLOTS.indexOf(b.riskLevel ?? "read"));
  const livePresets = presets.filter((preset) => !preset.expired);
  return {
    scope,
    surface: input.surface,
    targetActorId: input.targetActorId,
    mode,
    enforcement,
    hookEnforcement: hook.enforcement,
    harnessProfile,
    presets,
    expiredOut: Boolean(mode) && presets.length > 0 && livePresets.length === 0
  };
}

/**
 * Resolve the full YOLO reach for one invocation. Modes can be granted at workspace,
 * project, session, or actor-targeted variants of those scopes; callers must not infer
 * one scope from a governing harness profile because a workspace profile can govern a
 * project hook after its own presets have expired.
 */
export function activeYoloForInvocation(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentSurface;
    sessionId?: UUID;
    actorId?: UUID;
    now?: string;
  }
): boolean {
  const base = {
    workspaceId: input.workspaceId,
    surface: input.surface,
    ...(input.now ? { now: input.now } : {})
  };
  const candidates: ActiveModeView[] = [
    resolveActiveMode(dataset, { ...base, scope: "workspace" })
  ];
  if (input.projectId) {
    candidates.push(resolveActiveMode(dataset, {
      ...base,
      projectId: input.projectId,
      scope: "project"
    }));
  }
  if (input.projectId && input.sessionId) {
    candidates.push(resolveActiveMode(dataset, {
      ...base,
      projectId: input.projectId,
      scope: "session",
      sessionId: input.sessionId
    }));
  }
  if (input.actorId) {
    candidates.push(resolveActiveMode(dataset, {
      ...base,
      scope: "workspace",
      targetActorId: input.actorId
    }));
    if (input.projectId) {
      candidates.push(resolveActiveMode(dataset, {
        ...base,
        projectId: input.projectId,
        scope: "project",
        targetActorId: input.actorId
      }));
    }
    if (input.projectId && input.sessionId) {
      candidates.push(resolveActiveMode(dataset, {
        ...base,
        projectId: input.projectId,
        scope: "session",
        sessionId: input.sessionId,
        targetActorId: input.actorId
      }));
    }
  }
  const scopedProfileYolo = (projectId?: UUID) => {
    const effective = effectiveModeEnforcement(dataset, {
      ...base,
      projectId
    });
    return effective.modeName === "yolo" && effective.enforcement === "advisory" && !effective.expiredOut;
  };
  if (scopedProfileYolo(undefined) || (input.projectId && scopedProfileYolo(input.projectId))) return true;
  return candidates.some((mode) =>
    (mode.targetActorId || mode.scope === "session") &&
    mode.mode === "yolo" &&
    mode.enforcement === "advisory" &&
    !mode.expiredOut &&
    mode.presets.some((preset) => !preset.expired)
  );
}
