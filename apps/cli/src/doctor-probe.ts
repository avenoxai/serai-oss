// Pure, unit-testable trust logic for `hub doctor --probe` (dogfood-recon R11 / Change L).
// No I/O or runtimeStore. Runs in one process over a seeded receipt array and an injected clock.
import type { OnboardSurface } from "./onboard.js";
import { hydrationSectionsForCliCommand, type HubStoreHydrationFacetName, type ToolCallReceipt } from "@serai/core";
import type { AgentConfig } from "./agent-config.js";
import { createHmac, timingSafeEqual } from "node:crypto";

export interface DoctorExecutionPlan {
  roundTrip: boolean;
  sections?: HubStoreHydrationFacetName[];
}

export function buildDoctorExecutionPlan(flags: Record<string, unknown>): DoctorExecutionPlan {
  const probe = flags.probe === true;
  const roundTrip = flags.deep === true || probe;
  if (!roundTrip) return { roundTrip: false };
  const sections = hydrationSectionsForCliCommand("doctor");
  if (!sections?.length) throw new Error("Doctor hydration plan is unavailable.");
  return {
    roundTrip: true,
    sections: probe ? [...sections, "receipts"] : [...sections]
  };
}

export async function hydrateDoctorStoreForPlan(
  plan: DoctorExecutionPlan,
  scope: { workspaceId: string; projectId?: string },
  hydrate: (
    scope: { workspaceId: string; projectId?: string },
    options: { sections: HubStoreHydrationFacetName[] }
  ) => Promise<unknown>
): Promise<boolean> {
  if (!plan.roundTrip || !plan.sections) return false;
  await hydrate(scope, { sections: plan.sections });
  return true;
}

/** The branch used by the real doctor dispatch; dependencies make call counts observable. */
export async function executeDoctorPlan<Report>(
  plan: DoctorExecutionPlan,
  dependencies: {
    local: () => Report | Promise<Report>;
    roundTrip: (plan: DoctorExecutionPlan) => Report | Promise<Report>;
  }
): Promise<Report> {
  return plan.roundTrip
    ? dependencies.roundTrip(plan)
    : dependencies.local();
}

export interface DoctorIdentityReport {
  source: "enrollment-file";
  verified: boolean;
  file: string | null;
  agentId: string | null;
  surface: string;
  divergent: boolean;
  files: Array<{ file: string; agentId: string; surface: string; createdAt: string }>;
  selectedFile: string | null;
}

export function buildDoctorIdentityReport(
  entries: Array<{ surface?: string; path: string; config: AgentConfig }>,
  surface: string,
  verified: boolean
): DoctorIdentityReport {
  const files = entries.map((entry) => ({
    file: entry.path,
    agentId: entry.config.agentId,
    surface: entry.surface ?? entry.config.surface,
    createdAt: entry.config.createdAt
  }));
  const selected = entries.find((entry) => entry.surface === surface)
    ?? entries.find((entry) => entry.surface === undefined && (!entry.config.surface || entry.config.surface === surface));
  return {
    source: "enrollment-file",
    verified,
    file: selected?.path ?? null,
    agentId: selected?.config.agentId ?? null,
    surface,
    selectedFile: selected?.path ?? null,
    divergent: new Set(files.map((file) => file.agentId)).size > 1,
    files
  };
}

export function doctorIdentityVerified(
  identity: Pick<DoctorIdentityReport, "agentId">,
  actorId: string | undefined,
  hubRoundTripSucceeded: boolean
): boolean {
  return hubRoundTripSucceeded
    && identity.agentId !== null
    && actorId?.trim() === identity.agentId;
}

export type DoctorRestartReason =
  | "harness-artifacts-rewritten"
  | "mcp-dist-stale"
  | "mcp-process-predates-source"
  | "hook-bundle-stale";

export interface DoctorRestartReport {
  restartRequired: boolean;
  restartReasons: DoctorRestartReason[];
  restartFixes: Array<{ reason: DoctorRestartReason; fix: string }>;
}

export function deriveDoctorRestartReport(input: {
  harnessArtifactsRewritten: boolean;
  mcpDistStale: boolean;
  mcpProcesses: Array<{ pid: number; startedAt: string; predatesSource: boolean }>;
  hookBundleStale: boolean;
  srcNewestAt?: string | null;
}): DoctorRestartReport {
  const restartReasons: DoctorRestartReason[] = [];
  const restartFixes: DoctorRestartReport["restartFixes"] = [];
  const add = (reason: DoctorRestartReason, fix: string): void => {
    restartReasons.push(reason);
    restartFixes.push({ reason, fix });
  };
  if (input.harnessArtifactsRewritten) {
    add("harness-artifacts-rewritten", "Fully restart this client so the rewritten Serai harness artifacts are loaded.");
  }
  if (input.mcpDistStale) {
    add("mcp-dist-stale", "Run `pnpm --filter @serai/mcp-server build`, then restart the MCP client.");
  }
  const predating = input.mcpProcesses.find((process) => process.predatesSource);
  if (predating) {
    add(
      "mcp-process-predates-source",
      `Restart the MCP client (Codex/Claude Desktop): server pid ${predating.pid} started ${predating.startedAt} predates apps/mcp-server/src ${input.srcNewestAt ?? "unknown"}.`
    );
  }
  if (input.hookBundleStale) {
    add("hook-bundle-stale", "Run `hub update` for this surface, then fully restart the client to load the current hook bundle.");
  }
  return {
    restartRequired: restartReasons.length > 0,
    restartReasons,
    restartFixes
  };
}

/** Trust verdict for a positive-probe run. */
export type ProbeTrust = "confirmed" | "failed";

export interface ProbeResult {
  /** Always true once a probe was requested — the nonce is armed regardless of outcome. */
  armed: boolean;
  /** The nonce the operator must export as SERAI_PROBE_NONCE for the live session. */
  nonce: string;
  trust: ProbeTrust;
  /** Human-facing one-liner: the ONLY non-autonomously-verifiable step (a real session). */
  instruction: string;
  /** What to do when trust failed (the /hooks gesture for Codex, restart for CC, or connect-first). */
  remediation?: string;
  /** Receipt id that carried the nonce, when confirmed — for audit. */
  foundReceiptId?: string;
  /** Hermes-only runtime facet. Omitted for every other surface to preserve their JSON contract. */
  runtimeObserved?: boolean;
  /** Hermes-only freshness window used to accept the runtime receipt. */
  observationWindowMs?: number;
}

/** A runtime observation is deliberately short-lived: doctor reports current evidence, not history. */
export const HERMES_RUNTIME_OBSERVATION_WINDOW_MS = 15 * 60 * 1000;
const HERMES_PLUGIN_HOOK_SOURCE = "serai-hermes-plugin";
/** Reserved telemetry stamp emitted only by the managed native Hermes plugin adapter. */
export const HERMES_NATIVE_PLUGIN_PROVENANCE = "serai.plugin.native/serai-hermes@1";
const HERMES_RECEIPT_FUTURE_SKEW_MS = 60 * 1000;

export interface FindProbeReceiptOptions {
  /** Restrict the scan to this workspace (fail-closed: a nonce in another workspace does not count). */
  workspaceId?: string;
  /** Restrict the scan to this project (fail-closed: a nonce in another project does not count). */
  projectId?: string;
  /** Target surface. Hermes enables strict plugin-source and freshness checks. */
  surface?: OnboardSurface;
  /** Clock seam for deterministic freshness tests. */
  nowMs?: number;
  /** Override the Hermes runtime-observation freshness window. */
  windowMs?: number;
  /** Hermes-only private adapter key. */
  attestationKey?: string;
}

export interface FindHermesHookReceiptOptions extends Omit<FindProbeReceiptOptions, "surface"> {
  /** Optional actor fence for a connected surface identity. */
  actorId?: string;
  /** When supplied, require this doctor nonce on the receipt. */
  nonce?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function createHermesNativeAttestation(input: {
  eventName: string;
  sessionId: string;
  cwd: string;
  probeNonce?: string;
}, attestationKey: string): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(attestationKey)) return undefined;
  return createHmac("sha256", Buffer.from(attestationKey, "hex"))
    .update([input.eventName, input.sessionId, input.cwd, HERMES_NATIVE_PLUGIN_PROVENANCE, input.probeNonce ?? ""].join("\0"))
    .digest("hex");
}

function isNativeHermesSessionStartReceipt(receipt: ToolCallReceipt, attestationKey: string | undefined): boolean {
  const metadata = asRecord(receipt.metadata);
  const harness = asRecord(metadata?.harness);
  if (
    receipt.toolName !== "hub_hook_SessionStart" ||
    harness?.hookEventName !== "SessionStart" ||
    harness?.source !== HERMES_PLUGIN_HOOK_SOURCE ||
    harness?.trigger !== HERMES_NATIVE_PLUGIN_PROVENANCE
  ) return false;
  const supplied = typeof harness.nativeAttestation === "string" ? harness.nativeAttestation : "";
  const expected = createHermesNativeAttestation({
    eventName: "SessionStart",
    sessionId: receipt.sessionId ?? "",
    cwd: typeof harness.cwd === "string" ? harness.cwd : "",
    probeNonce: typeof metadata?.probeNonce === "string" ? metadata.probeNonce : undefined
  }, attestationKey ?? "");
  if (!expected || !/^[0-9a-f]{64}$/.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied, "hex"), Buffer.from(expected, "hex"));
}

function receiptIsFresh(receipt: ToolCallReceipt, nowMs: number, windowMs: number): boolean {
  const observedAt = Date.parse(receipt.completedAt ?? receipt.startedAt);
  if (!Number.isFinite(observedAt)) return false;
  return observedAt >= nowMs - windowMs && observedAt <= nowMs + HERMES_RECEIPT_FUTURE_SKEW_MS;
}

/**
 * Find recent, positive proof that the native serai-hermes plugin reached the hub.
 * Files, actor registration, or a generic receipt can never satisfy this predicate.
 */
export function findRecentHermesHookReceipt(
  receipts: readonly ToolCallReceipt[],
  options: FindHermesHookReceiptOptions = {}
): ToolCallReceipt | undefined {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? HERMES_RUNTIME_OBSERVATION_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs < 0) return undefined;
  return receipts.find((receipt) => {
    if (options.workspaceId && receipt.workspaceId !== options.workspaceId) return false;
    if (options.projectId && receipt.projectId !== options.projectId) return false;
    if (options.actorId && receipt.actorId !== options.actorId) return false;
    if (receipt.status !== "executed" || !isNativeHermesSessionStartReceipt(receipt, options.attestationKey)) return false;
    if (options.nonce && asRecord(receipt.metadata)?.probeNonce !== options.nonce) return false;
    return receiptIsFresh(receipt, nowMs, windowMs);
  });
}

/**
 * Scan a receipt ledger for the first receipt whose metadata.probeNonce equals the
 * armed nonce. Workspace- and project-scoped when supplied. Pure and synchronous.
 */
export function findProbeReceipt(
  receipts: readonly ToolCallReceipt[],
  nonce: string,
  options: FindProbeReceiptOptions = {}
): ToolCallReceipt | undefined {
  if (!nonce) return undefined;
  if (options.surface === "hermes") {
    const { surface: _surface, ...hermesOptions } = options;
    return findRecentHermesHookReceipt(receipts, { ...hermesOptions, nonce });
  }
  return receipts.find((receipt) => {
    if (options.workspaceId && receipt.workspaceId !== options.workspaceId) return false;
    // Project scoping is applied only when a projectId is requested. A probe armed
    // under a project must not be confirmed when doctor resolves a different project.
    if (options.projectId && receipt.projectId !== options.projectId) return false;
    const meta = receipt.metadata;
    return Boolean(meta) && (meta as Record<string, unknown>).probeNonce === nonce;
  });
}

/** The surface-specific remediation when no nonce-stamped receipt was observed. */
export function probeRemediation(surface: OnboardSurface | undefined): string {
  switch (surface) {
    case "codex":
      return "Run /hooks inside the Codex session and trust the serai hooks, then re-run this probe. Codex requires an explicit per-user trust gesture before hooks fire.";
    case "claude-code":
      return "Fully quit and reopen Claude Code so the SessionStart hook loads, then re-run this probe.";
    case "hermes":
      return "Run the exact `hermes chat -Q -q` one-shot printed above (never `hermes -z`), then re-run the printed doctor verification command.";
    default:
      return "Restart the agent session so the SessionStart hook loads, then re-run this probe.";
  }
}

/**
 * Build the human-facing instruction: export the nonce and run a one-line session.
 * This is the load-bearing string that confines the manual step.
 */
export function probeInstruction(surface: OnboardSurface | undefined, nonce: string): string {
  const surfaceFlag = surface ? ` --surface ${surface}` : "";
  if (surface === "hermes") {
    const nonceToken = JSON.stringify(nonce);
    const prompt = JSON.stringify(`Serai doctor acceptance probe ${nonce}. Reply with PROBE_OK and do not use tools.`);
    return [
      `Run this exact governed Hermes one-shot (do not use \`hermes -z\`):`,
      `  SERAI_PROBE_NONCE=${nonceToken} hermes chat -Q -q ${prompt}`,
      `Then verify the nonce-stamped serai-hermes hook receipt:`,
      `  hub doctor --probe --nonce ${nonce}${surfaceFlag}`
    ].join("\n");
  }
  return [
    `If this was a bare probe, it is already armed in ~/.serai/probe.json for the next local agent session.`,
    `Otherwise arm the probe in your agent session, then submit one prompt so a SessionStart/UserPromptSubmit hook fires:`,
    `  SERAI_PROBE_NONCE=${nonce} <start your ${surface ?? "agent"} session and submit any prompt>`,
    `Then re-run:  hub doctor --probe --nonce ${nonce}${surfaceFlag}`
  ].join("\n");
}

/** Shape the final probe result from a scan outcome. Pure. */
export function buildProbeResult(input: {
  nonce: string;
  surface: OnboardSurface | undefined;
  found: ToolCallReceipt | undefined;
  attestationKey?: string;
}): ProbeResult {
  const { nonce, surface, found, attestationKey } = input;
  const confirmed = surface === "hermes"
    ? findRecentHermesHookReceipt(found ? [found] : [], { nonce, attestationKey })
    : found;
  if (confirmed) {
    return {
      armed: true,
      nonce,
      trust: "confirmed",
      instruction: surface === "hermes"
        ? `A recent native serai-hermes hook stamped the probe nonce onto receipt ${confirmed.id}. contractInstalled and runtimeObserved are independently verifiable.`
        : `A live ${surface ?? "agent"} hook fired and stamped the probe nonce onto receipt ${confirmed.id}. Hooks are trusted and active.`,
      foundReceiptId: confirmed.id,
      ...(surface === "hermes"
        ? { runtimeObserved: true, observationWindowMs: HERMES_RUNTIME_OBSERVATION_WINDOW_MS }
        : {})
    };
  }
  return {
    armed: true,
    nonce,
    trust: "failed",
    instruction: probeInstruction(surface, nonce),
    remediation: probeRemediation(surface),
    ...(surface === "hermes"
      ? { runtimeObserved: false, observationWindowMs: HERMES_RUNTIME_OBSERVATION_WINDOW_MS }
      : {})
  };
}

/**
 * Fail-closed result for an unauthenticated default scope (no agent token resolved
 * AND workspaceId is the bare "ws_demo" default). We refuse to scan demo receipts for
 * a false confirm — the operator must connect this repo first. Honors no-silent-ws_demo.
 */
export function buildUnboundProbeResult(nonce: string): ProbeResult {
  return {
    armed: true,
    nonce,
    trust: "failed",
    instruction: `This repo is not bound to a Serai agent token (resolved the unauthenticated default workspace). A probe cannot confirm trust on an unbound scope.`,
    remediation: "Run `hub connect` in this repo to bind an agent token, then arm SERAI_PROBE_NONCE in a session and re-run `hub doctor --probe --nonce <nonce>`."
  };
}
