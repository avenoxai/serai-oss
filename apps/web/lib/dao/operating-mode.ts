import type { SupabaseClient } from "@supabase/supabase-js";
import {
  MODE_RISK_SLOTS,
  SERAI_MODES,
  hasGovernancePrivilege,
  invokeToolThroughHub,
  isModeName,
  resolveActorAccess,
  type ApplyModeResult,
  type ClearModeResult,
  type HubStore,
  type ModeName,
  type RiskLevel,
  type SeraiModeReach
} from "@serai/core";
import { getRequestDbClient } from "../request-context";
import { resolveWebScope, type ScopeInput } from "../scope-resolver";
import { logServerError, logServerEvent } from "../server-log";
import type { Result } from "./trust-presets";
import { applyGlobalOrProjectScope } from "./scope-kit";
import { withWebWrite, type WebEffectDeps } from "../web-effect";
import { WebAuthError } from "../actor-auth";
import { OPERATING_MODE_FAILED_REASON } from "../operating-mode-outcome";

// The operating-mode panel gives the web control plane visibility of the named permission
// styles (standard / safe / read-only / yolo) that the CLI/MCP surfaces set via `hub mode set`.
// A mode is stored as (a) `tool_trust_presets` rows stamped `metadata.seraiMode` with a `modeName`
// (tool_pattern '*', one per risk band) and (b) `agent_harness_profiles.rules.enforcement` + `.mode`.
// This DAO projects the live rows for the scope (mirroring lib/dao/trust-presets.ts scoping) and
// `deriveOperatingMode` folds them into a per-scope active-mode view.
//
// Changing a mode (`mutateOperatingMode`) is NOT a store write from here: it goes through the same
// governed `hub.set_mode` / `hub.clear_mode` tools the CLI and MCP surfaces use, so the web has the
// same seat, policy and per-action approval floor (B-C3-WEB-MODE-GOVERNED). The result says whether
// the change executed, is waiting on an approval, was blocked, or failed; only `executed` is known
// to have changed posture.

const MODE_DECISIONS = ["always_allow", "ask_before", "never_allow"] as const;
type ModeDecision = (typeof MODE_DECISIONS)[number];
type ModeRisk = RiskLevel | "any";
type ScopeKind = "workspace" | "project";

export type OperatingModePresetView = {
  riskLevel: ModeRisk;
  decision: ModeDecision;
  /** The row's `surface`, or "all" when the surface column is null (applies to every surface). */
  surface: string;
  expiresAt: string | null;
  expired: boolean;
};

export type OperatingModeSeatView = {
  actorId: string;
  actorLabel: string;
  surface: string;
  riskLevel: ModeRisk;
  decision: ModeDecision;
  expiresAt: string | null;
  expired: boolean;
};

export type OperatingModeScopeState =
  | { scope: ScopeKind; mode: "standard"; implicit: true }
  | {
      scope: ScopeKind;
      mode: ModeName;
      implicit: false;
      /** Filesystem-hook boundary of the selected mode's wildcard trust presets. */
      reach: SeraiModeReach;
      enforcement: "advisory" | "binding";
      /** True when a time-boxed mode (yolo) has lapsed: mode rows exist but all expired -> hub defaults. */
      expiredOut: boolean;
      /** Soonest expiry among still-live broad rows (for the countdown); null when nothing live expires. */
      soonestExpiresAt: string | null;
      /** null surface = every surface; otherwise the explicit surfaces the mode covers. */
      surfaceCoverage: { allSurfaces: boolean; surfaces: string[] };
      /** Rows that target a specific seat (actor_id set), listed apart from the broad gate. */
      seatTargeted: OperatingModeSeatView[];
      presets: OperatingModePresetView[];
    };

export type OperatingModeBlock = {
  workspace: OperatingModeScopeState;
  project: OperatingModeScopeState | null;
};

export type OperatingModeMutationAction = "set" | "clear";
export type OperatingModeMutationScope = "workspace" | "project";

export type OperatingModeMutationInput = ScopeInput & {
  actorId?: string;
  action: OperatingModeMutationAction;
  targetScope: OperatingModeMutationScope;
  mode?: string;
  ttlHours?: number;
  /**
   * A decided approval for THIS exact change. Only meaningful on the re-submit that follows a
   * `needs_approval` result; the governed router re-checks that it is approved, unexpired,
   * unconsumed, in scope, and bound to the same tool input before anything is written.
   */
  approvalId?: string;
};

type OperatingModeMutationBase = {
  action: OperatingModeMutationAction;
  scope: OperatingModeMutationScope;
  mode?: ModeName;
};

export type OperatingModeMutationResult =
  | (OperatingModeMutationBase & {
      status: "executed";
      expiresAt?: string;
      presetCount?: number;
      expiredCount: number;
      receiptId: string;
    })
  | (OperatingModeMutationBase & {
      /** Nothing changed. The change is waiting on a human decision for `approvalId`. */
      status: "needs_approval";
      approvalId: string;
      approvalExpiresAt?: string;
      reason: string;
      receiptId: string;
    })
  | (OperatingModeMutationBase & {
      /** Nothing changed. The governed path refused the change. */
      status: "blocked";
      reason: string;
      receiptId?: string;
    })
  | (OperatingModeMutationBase & {
      /**
       * The governed tool was allowed to run and did not complete. Unlike `blocked`, this makes no
       * claim about the mode: a tool that broke mid-run may have written part of the change.
       */
      status: "failed";
      reason: string;
      receiptId?: string;
    });

type ModePresetDbRow = {
  id: string;
  project_id?: string | null;
  trust_scope?: string | null;
  scope?: string | null;
  surface?: string | null;
  actor_id?: string | null;
  tool_pattern: string;
  risk?: string | null;
  decision: string;
  expires_at?: string | null;
  updated_at?: string | null;
  metadata?: Record<string, unknown> | null;
  agent_identities?:
    | { display_name?: string | null }
    | Array<{ display_name?: string | null }>
    | null;
};

type HarnessProfileDbRow = {
  id: string;
  project_id?: string | null;
  scope?: string | null;
  surface?: string | null;
  enabled?: boolean | null;
  rules?: ({ enforcement?: string | null; mode?: string | null } & Record<string, unknown>) | null;
  updated_at?: string | null;
};

// Mirror of lib/dao/trust-presets.ts applyTrustPresetProjectScope: never leak a sibling project's rows.
function applyModeProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" });
}

function implicitStandard(scope: ScopeKind): OperatingModeScopeState {
  return { scope, mode: "standard", implicit: true };
}

const emptyBlock: OperatingModeBlock = { workspace: implicitStandard("workspace"), project: null };

function isExpired(expiresAt: string | null | undefined, now: string): boolean {
  return Boolean(expiresAt && Date.parse(expiresAt) <= Date.parse(now));
}

// The ToolTrustPreset.scope the row maps to (mirrors supabase-store.mapToolTrustPresetRow): the
// text trust_scope wins; a legacy row without it falls back to the resource_scope enum.
function presetTrustScope(row: ModePresetDbRow): "workspace" | "project" | "session" {
  if (row.trust_scope === "workspace" || row.trust_scope === "project" || row.trust_scope === "session") {
    return row.trust_scope;
  }
  return row.scope === "global" ? "workspace" : "project";
}

function isSeraiModeRow(row: ModePresetDbRow): boolean {
  return Boolean(row.metadata?.seraiMode);
}

function rowModeName(row: ModePresetDbRow): ModeName | undefined {
  const raw = row.metadata?.modeName;
  return typeof raw === "string" && isModeName(raw) ? raw : undefined;
}

function normalizeSurface(surface: string | null | undefined): string {
  return surface ?? "all";
}

function coversAllSurfaces(surface: string | null | undefined): boolean {
  return surface == null || surface === "all";
}

function riskOf(row: ModePresetDbRow): ModeRisk {
  return (row.risk ?? "any") as ModeRisk;
}

function decisionOf(row: ModePresetDbRow): ModeDecision {
  return MODE_DECISIONS.includes(row.decision as ModeDecision) ? (row.decision as ModeDecision) : "ask_before";
}

function actorLabel(row: ModePresetDbRow): string {
  const identity = Array.isArray(row.agent_identities) ? row.agent_identities[0] : row.agent_identities;
  return identity?.display_name ?? row.actor_id ?? "any";
}

function toPresetView(row: ModePresetDbRow, now: string): OperatingModePresetView {
  return {
    riskLevel: riskOf(row),
    decision: decisionOf(row),
    surface: normalizeSurface(row.surface),
    expiresAt: row.expires_at ?? null,
    expired: isExpired(row.expires_at, now)
  };
}

function toSeatView(row: ModePresetDbRow, now: string): OperatingModeSeatView {
  return {
    actorId: String(row.actor_id),
    actorLabel: actorLabel(row),
    surface: normalizeSurface(row.surface),
    riskLevel: riskOf(row),
    decision: decisionOf(row),
    expiresAt: row.expires_at ?? null,
    expired: isExpired(row.expires_at, now)
  };
}

function riskOrder(risk: ModeRisk): number {
  const index = MODE_RISK_SLOTS.indexOf(risk as RiskLevel);
  return index === -1 ? MODE_RISK_SLOTS.length : index;
}

function deriveScopeState(
  scope: ScopeKind,
  presets: ModePresetDbRow[],
  harnessProfiles: HarnessProfileDbRow[],
  ctx: { projectId?: string; now: string }
): OperatingModeScopeState {
  const scopePresets = presets
    .filter(isSeraiModeRow)
    .filter((row) => row.tool_pattern === "*")
    .filter((row) => {
      const trustScope = presetTrustScope(row);
      if (scope === "workspace") return trustScope === "workspace";
      return trustScope === "project" && (row.project_id ?? undefined) === ctx.projectId;
    });
  const scopeHarness = harnessProfiles.filter((row) =>
    scope === "workspace" ? !row.project_id : (row.project_id ?? undefined) === ctx.projectId
  );

  const broad = scopePresets.filter((row) => !row.actor_id);
  const seat = scopePresets.filter((row) => row.actor_id);

  // Harness marker is the canonical mode carrier for workspace/project scope; rows are ordered
  // updated_at desc, so the first valid marker is the most recent.
  const harnessMarkers = scopeHarness
    .map((row) => ({ mode: row.rules?.mode, enforcement: row.rules?.enforcement }))
    .filter((entry): entry is { mode: ModeName; enforcement: string | null | undefined } =>
      typeof entry.mode === "string" && isModeName(entry.mode)
    );

  const primaryMode: ModeName | undefined =
    harnessMarkers[0]?.mode ?? broad.map(rowModeName).find((name): name is ModeName => Boolean(name));

  // No canonical mode carrier -> the scope runs on hub defaults. Seat-only rows without a base mode
  // stay out of this panel (they remain visible in the Trust Matrix's actor column below).
  if (!primaryMode || (harnessMarkers.length === 0 && broad.length === 0)) {
    return implicitStandard(scope);
  }

  const markerEnforcement = harnessMarkers.find(
    (entry) => entry.mode === primaryMode && (entry.enforcement === "advisory" || entry.enforcement === "binding")
  )?.enforcement as "advisory" | "binding" | undefined;
  const enforcement = markerEnforcement ?? SERAI_MODES[primaryMode].enforcement;

  const liveBroad = broad.filter((row) => !isExpired(row.expires_at, ctx.now));
  const expiredOut = broad.length > 0 && liveBroad.length === 0;

  const liveExpiries = liveBroad
    .map((row) => row.expires_at)
    .filter((value): value is string => Boolean(value))
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  const soonestExpiresAt = liveExpiries.length > 0 ? new Date(Math.min(...liveExpiries)).toISOString() : null;

  const surfaceSources = broad.length > 0 ? broad.map((row) => row.surface) : scopeHarness.map((row) => row.surface);
  const allSurfaces = surfaceSources.some(coversAllSurfaces);
  const surfaces = allSurfaces
    ? []
    : [...new Set(surfaceSources.filter((value): value is string => Boolean(value)))].sort();

  const presetViews = broad
    .map((row) => toPresetView(row, ctx.now))
    .sort((a, b) => riskOrder(a.riskLevel) - riskOrder(b.riskLevel));

  return {
    scope,
    mode: primaryMode,
    implicit: false,
    reach: SERAI_MODES[primaryMode].reach,
    enforcement,
    expiredOut,
    soonestExpiresAt,
    surfaceCoverage: { allSurfaces, surfaces },
    seatTargeted: seat.map((row) => toSeatView(row, ctx.now)),
    presets: presetViews
  };
}

/**
 * Pure derivation over already-projected rows: the active mode per scope. Exported so it can be
 * unit-tested with real row objects (no DB mock). `now` is injected for deterministic expiry math.
 */
export function deriveOperatingMode(
  presets: ModePresetDbRow[],
  harnessProfiles: HarnessProfileDbRow[],
  ctx: { projectId?: string; now: string }
): OperatingModeBlock {
  return {
    workspace: deriveScopeState("workspace", presets, harnessProfiles, ctx),
    project: ctx.projectId ? deriveScopeState("project", presets, harnessProfiles, ctx) : null
  };
}

export async function getOperatingMode(input: ScopeInput = {}): Promise<Result<OperatingModeBlock>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: emptyBlock };
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    if (scope.error === "Authentication required.") return { kind: "ok", data: emptyBlock };
    return { kind: "error", message: scope.error };
  }
  const client = db.client as SupabaseClient;
  // Assign each builder to a const before applying the shared scope helper, so the PostgREST
  // generic chain terminates (mirrors lib/dao/trust-presets.ts — inlining triggers TS2589).
  const presetQuery = client
    .from("tool_trust_presets")
    .select(
      "id, project_id, trust_scope, scope, surface, actor_id, tool_pattern, risk, decision, expires_at, updated_at, metadata, agent_identities!actor_id(display_name)"
    )
    .eq("workspace_id", scope.workspaceId)
    .eq("tool_pattern", "*");
  const harnessQuery = client
    .from("agent_harness_profiles")
    .select("id, project_id, scope, surface, enabled, rules, updated_at")
    .eq("workspace_id", scope.workspaceId);
  const [presetResult, harnessResult] = await Promise.all([
    applyModeProjectScope(presetQuery, scope.projectId)
      .order("updated_at", { ascending: false, nullsFirst: false })
      .limit(200),
    applyModeProjectScope(harnessQuery, scope.projectId)
      .order("updated_at", { ascending: false, nullsFirst: false })
      .limit(100)
  ]);

  if (presetResult.error) return { kind: "error", message: presetResult.error.message };
  if (harnessResult.error) return { kind: "error", message: harnessResult.error.message };

  return {
    kind: "ok",
    data: deriveOperatingMode(
      (presetResult.data ?? []) as ModePresetDbRow[],
      (harnessResult.data ?? []) as HarnessProfileDbRow[],
      { projectId: scope.projectId, now: new Date().toISOString() }
    )
  };
}

type ValidatedOperatingModeMutation =
  | { action: "set"; mode: ModeName }
  | { action: "clear" }
  | { message: string };

function validateMutation(input: OperatingModeMutationInput): ValidatedOperatingModeMutation {
  if (input.targetScope === "project" && !input.projectId) {
    return { message: "Project operating mode changes require a project scope." };
  }
  if (input.action === "set") {
    if (!input.mode || !isModeName(input.mode)) {
      return { message: `Unknown mode "${input.mode ?? ""}".` };
    }
    if (input.ttlHours !== undefined && (!Number.isFinite(input.ttlHours) || input.ttlHours <= 0)) {
      return { message: "ttlHours must be a positive number." };
    }
    return { action: "set", mode: input.mode };
  }
  return { action: "clear" };
}

// The hydration a governed invocation needs: the phase-one decision state (kernel, workspace,
// capabilities, policy, resourceAudience, receipts), the mode handler's own state (host), and the
// approval ledger plus its sealed-input keys so a decided approval can be validated and consumed.
const OPERATING_MODE_MUTATION_SECTIONS = [
  "kernel",
  "workspace",
  "capabilities",
  "policy",
  "resourceAudience",
  "receipts",
  "host",
  "approvals",
  "encryption"
] as const;

/**
 * What a refused or broken mode change answers. Without a `status` it is an invalid request (400,
 * its own text). A typed refusal carries its 401/403 and `errorOrigin: "intentional"`; anything
 * else that was thrown is a backend failure: 503, `errorOrigin: "backend"`, fixed copy.
 */
type OperatingModeMutationError = {
  kind: "error";
  message: string;
  status?: number;
  errorOrigin?: "backend" | "intentional";
  code?: string;
};

const OPERATING_MODE_FLOOR_CODE = "mode_change_requires_owner_or_admin";
const OPERATING_MODE_FLOOR_MESSAGE = "Operating-mode changes require an owner or admin seat.";
const OPERATING_MODE_UNAVAILABLE_MESSAGE = "The mode service is temporarily unavailable. Please try again.";

/** The owner/admin floor refusing the caller. Thrown inside the write so nothing is flushed. */
class OperatingModeFloorRefusal extends Error {
  constructor() {
    super(OPERATING_MODE_FLOOR_MESSAGE);
    this.name = "OperatingModeFloorRefusal";
  }
}

// What core's `evaluateToolPolicy` answers when the policy engine itself throws: it fails closed to
// `blocked` and appends the (redacted) thrown text behind a fixed prefix. Every other `blocked` /
// `needs_approval` reason the router can give for the mode tools is fixed, hub-authored copy and is
// passed through unchanged.
const POLICY_ENGINE_FAILURE_REASON = "Policy engine evaluation failed; failing closed to block.";

/** The fixed server-log tag for a mode change whose detail the browser is not given. */
function operatingModeLogTag(action: OperatingModeMutationAction, event: string): string {
  return `[operating-mode.${action}] ${event}`;
}

/**
 * The reason a `blocked` change may show. A policy-engine exception is replaced by fixed copy and
 * its text goes to the server log with the receipt id; anything else is the router's own sentence.
 */
export function browserSafeBlockedReason(
  action: OperatingModeMutationAction,
  reason: string,
  receiptId: string | undefined,
  policyReasonCode?: "engine_failure"
): string {
  if (policyReasonCode !== "engine_failure") return reason;
  logServerEvent(operatingModeLogTag(action, "decision reason withheld"), { decision: "blocked", receiptId, reason });
  return POLICY_ENGINE_FAILURE_REASON;
}

/**
 * Change (or clear) an operating mode through the governed mode tools.
 *
 * The web wall runs first (withWebWrite: authenticated owner, workspace membership, a
 * write-capable seat; the actor comes from the session, never from the request body), then the
 * owner/admin floor the mode store itself enforces. The change
 * itself is then one `invokeToolThroughHub` call for `hub.set_mode` / `hub.clear_mode` under that
 * principal — the same call `hub mode set` makes. There is no direct `applyMode` / `clearMode`
 * fallback: when the router answers needs_approval or blocked, nothing is written to the mode and
 * the caller is told so.
 */
export async function mutateOperatingMode(
  input: OperatingModeMutationInput,
  deps?: WebEffectDeps
): Promise<Exclude<Result<OperatingModeMutationResult>, { kind: "error" }> | OperatingModeMutationError> {
  const validated = validateMutation(input);
  if ("message" in validated) return { kind: "error", message: validated.message };

  try {
    const data = await withWebWrite(
      { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId },
      { sections: [...OPERATING_MODE_MUTATION_SECTIONS] },
      async (ctx): Promise<OperatingModeMutationResult> => {
        // The floor the direct write had (applyMode / clearMode refuse anyone but an owner or
        // admin) stays in front of the governed call. Without it a viewer or editor would be
        // answered needs_approval and leave a pending mode-change request behind, where this
        // surface used to refuse them with nothing written. Throwing here skips the flush.
        const role = resolveActorAccess(ctx.dataset, ctx.scope.workspaceId, ctx.auth.actorId).role;
        if (!hasGovernancePrivilege(role)) throw new OperatingModeFloorRefusal();
        const base: OperatingModeMutationBase = {
          action: validated.action,
          scope: input.targetScope,
          ...(validated.action === "set" ? { mode: validated.mode } : {})
        };
        // The bound tool input. `scope` is always explicit, so a workspace change made while a
        // project is selected cannot silently become a project change (or the reverse).
        const toolInput: Record<string, unknown> = validated.action === "set"
          ? {
              surface: "web",
              mode: validated.mode,
              scope: input.targetScope,
              ...(input.ttlHours === undefined ? {} : { ttlMs: Math.round(input.ttlHours * 3_600_000) })
            }
          : { surface: "web", scope: input.targetScope };
        const result = await invokeToolThroughHub({
          store: ctx.store as unknown as HubStore,
          workspaceId: ctx.scope.workspaceId,
          projectId: ctx.scope.projectId,
          actorId: ctx.auth.actorId,
          surface: "web",
          toolName: validated.action === "set" ? "hub.set_mode" : "hub.clear_mode",
          toolInput,
          approvalId: input.approvalId?.trim() ? input.approvalId.trim() : undefined,
          enrichment: false
        });

        if (result.decision === "executed") {
          if (validated.action === "set") {
            const output = result.output as ApplyModeResult;
            return {
              ...base,
              status: "executed",
              mode: output.mode.name,
              expiresAt: output.expiresAt,
              presetCount: output.presets.length,
              expiredCount: output.expired.length,
              receiptId: output.receipt.id
            };
          }
          const output = result.output as ClearModeResult;
          return { ...base, status: "executed", expiredCount: output.expired.length, receiptId: output.receipt.id };
        }
        if (result.decision === "needs_approval" && result.approval) {
          return {
            ...base,
            status: "needs_approval",
            approvalId: result.approval.id,
            approvalExpiresAt: result.approval.expiresAt,
            reason: result.reason,
            receiptId: result.receipt.id
          };
        }
        // A failure is not a refusal: the tool ran and broke, so "nothing changed" is not ours to
        // promise. It is reported as what it was. The router's reason for a failure is the text the
        // handler threw, so it is replaced by fixed copy; the receipt id is how it is looked up, and
        // the reason is logged here because the browser is not given it.
        if (result.decision === "failed") {
          logServerEvent(operatingModeLogTag(validated.action, "failed decision"), {
            receiptId: result.receipt?.id,
            reason: result.reason
          });
          return { ...base, status: "failed", reason: OPERATING_MODE_FAILED_REASON, receiptId: result.receipt?.id };
        }
        // blocked, or any decision this surface cannot act on: nothing changed.
        return {
          ...base,
          status: "blocked",
          reason: browserSafeBlockedReason(validated.action, result.reason, result.receipt?.id, result.policyReasonCode),
          receiptId: result.receipt?.id
        };
      },
      deps
    );
    return { kind: "ok", data };
  } catch (error) {
    // This surface's own refusals are fixed copy and keep their status.
    if (error instanceof OperatingModeFloorRefusal) {
      return {
        kind: "error",
        message: OPERATING_MODE_FLOOR_MESSAGE,
        status: 403,
        errorOrigin: "intentional",
        code: OPERATING_MODE_FLOOR_CODE
      };
    }
    if (error instanceof WebAuthError) {
      return { kind: "error", message: error.message, status: error.status, errorOrigin: "intentional" };
    }
    // Anything else came from the store or the backend. Its text is not for the browser, so it is
    // logged here (the skills DAO's shape) for whoever has to explain the 503.
    logServerError(operatingModeLogTag(validated.action, "backend failure"), error);
    return { kind: "error", message: OPERATING_MODE_UNAVAILABLE_MESSAGE, status: 503, errorOrigin: "backend" };
  }
}
