import { AGENT_SURFACES, type AgentSurface } from "@serai/core/hook";

export type RuntimeMedium = AgentSurface | "omp" | "unknown";
export type SurfaceSource = "hook" | "env" | "flag" | "session" | "default";

export interface TrustedRuntimeSurface {
  observedMedium: RuntimeMedium;
  surface: AgentSurface;
  source: "env" | "hook";
  /**
   * How confident the detection is. `declared` = a harness-stamped Serai marker
   * (SERAI_INVOKING_SURFACE / SERAI_MCP_SURFACE / SERAI_RUNTIME_MEDIUM) that identifies THIS process's
   * runtime. `legacy` = an inherited shell sniff (CLAUDECODE / CLAUDE_CODE_ENTRYPOINT)
   * that a nested child process inherits from its parent — real evidence, but not
   * strong enough to override an explicit surface credential.
   */
  signal: "declared" | "legacy";
}

export interface EffectiveSurfaceResolution {
  observedMedium: RuntimeMedium;
  /** Every runtime medium evidenced by the environment, strongest first. */
  observedMedia: RuntimeMedium[];
  requestedSurface: AgentSurface;
  requestedSurfaceSource: "flag" | "default" | "hook";
  effectiveSurface: AgentSurface;
  surfaceSource: SurfaceSource;
  corrected: boolean;
  strict: boolean;
  /** True when an explicit `--surface` overrode a contradictory observed runtime. */
  forced?: boolean;
  warning?: string;
}

const agentSurfaces = new Set<AgentSurface>(AGENT_SURFACES);

function normalizeRuntimeMedium(value: string | undefined): RuntimeMedium | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "omp" || normalized === "oh-my-pi" || normalized === "ohmypi") return "omp";
  return agentSurfaces.has(normalized as AgentSurface) ? (normalized as AgentSurface) : undefined;
}

/**
 * Map an observed host medium onto the policy surface it counts as.
 *
 * Exported so provenance consumers can compare an observed medium against a resolved
 * surface without re-deriving the mapping: `omp` is a distinct medium but counts as the
 * Codex policy surface, so an OMP lane resolving to `codex` is agreement, not drift.
 * Returns `undefined` for a medium that binds no surface (`unknown`).
 */
export function policySurfaceForRuntimeMedium(medium: RuntimeMedium | undefined): AgentSurface | undefined {
  if (!medium || medium === "unknown") return undefined;
  if (medium === "omp") return "codex";
  return medium;
}

/**
 * Surfaces that make no host claim, so a mismatch against an observed runtime medium is not drift.
 *
 * `cli` and `skill` describe HOW the hub was entered, not WHICH agent runtime is executing, so a
 * `cli`-enrolled token inside a Claude Code host is unspecific, not contradictory. Counting those
 * as drift would hand the first readout a standing false-positive population.
 */
const HOST_AGNOSTIC_SURFACES = new Set<AgentSurface>(["cli", "skill"]);

/**
 * Policy surfaces that are the same host family, so one observed as the other is not drift.
 * `claude-managed-agent` runs inside the Claude Code host; the pair is one family, not two runtimes.
 */
const HOST_FAMILIES: readonly ReadonlySet<AgentSurface>[] = [
  new Set<AgentSurface>(["claude-code", "claude-managed-agent"])
];

/** True when `observed` and `resolved` are the same policy surface or the same host family. */
export function isSameHostFamily(observed: AgentSurface, resolved: AgentSurface): boolean {
  if (observed === resolved) return true;
  if (HOST_AGNOSTIC_SURFACES.has(resolved)) return true;
  return HOST_FAMILIES.some((family) => family.has(observed) && family.has(resolved));
}

/**
 * Every runtime medium this process's environment carries EVIDENCE for, strongest first.
 *
 * This is deliberately NOT `detectTrustedRuntimeSurface`. That function answers "which surface do I
 * bind?" and returns at the first *surface declaration* (`SERAI_INVOKING_SURFACE` /
 * `SERAI_MCP_SURFACE`), which is a policy claim about identity — a fleet lane stamps it on every
 * spawned child. This function answers the independent question "what runtime is actually running
 * me?", so a declaration of identity can be checked against it instead of restating itself.
 *
 * Evidence admitted, strongest first:
 * - `SERAI_RUNTIME_MEDIUM` — first-party attestation naming a MEDIUM (not a surface). It is the only
 *   way `omp` is ever observable, and it is what the OMP/Codex launchers stamp.
 * - Claude Code host markers (`CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`).
 * - Codex host markers (`CODEX_SESSION_ID`, `CODEX_THREAD_ID`) — session-scoped, set by the host.
 *
 * Deliberately REFUSED: config-directory vars (`CODEX_HOME`, `HERMES_HOME`, `FLOWLY_HOME`). A user
 * who exports one globally would otherwise make every session look like drift — the same
 * "wrong attribution is worse than none" rule `detectTrustedRuntimeSurface` already states. Cursor,
 * Hermes and OpenClaw set no host marker this repo reads today; they stay unobservable rather than
 * being guessed at (see the S5 report's follow-up row).
 *
 * A nested host inherits its parent's markers in BOTH directions (Codex under Claude Code and the
 * reverse both occur — see `session-attribution.ts:18-21`), so the returned list is evidence, never
 * a verdict: a caller must treat "the resolved surface appears anywhere in this list" as corroborated.
 */
export function detectRuntimeMedia(env: NodeJS.ProcessEnv = process.env): RuntimeMedium[] {
  const media: RuntimeMedium[] = [];
  const push = (medium: RuntimeMedium | undefined): void => {
    if (medium && medium !== "unknown" && !media.includes(medium)) media.push(medium);
  };
  push(normalizeRuntimeMedium(env.SERAI_RUNTIME_MEDIUM));
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT?.trim() || env.CLAUDE_CODE_SESSION_ID?.trim()) {
    push("claude-code");
  }
  if (env.CODEX_SESSION_ID?.trim() || env.CODEX_THREAD_ID?.trim()) push("codex");
  return media;
}

function trustedSourceFromEnv(env: NodeJS.ProcessEnv): "env" | "hook" {
  return env.SERAI_SURFACE_SOURCE?.trim().toLowerCase() === "hook" ? "hook" : "env";
}

/**
 * Detect the agent runtime invoking the CLI from trusted harness-set env markers.
 *
 * - `SERAI_INVOKING_SURFACE`: first-class Serai policy surface.
 * - `SERAI_MCP_SURFACE`: declared policy surface inherited by the configured MCP child.
 * - `SERAI_RUNTIME_MEDIUM`: user-visible medium; `omp` maps to the Codex policy
 *   surface until OMP becomes a first-class enum.
 * - `SERAI_SURFACE_SOURCE=hook`: records that the runtime contract came from an
 *   installed harness hook rather than ambient env.
 * Legacy Claude Code shell markers still qualify. Weak/human-adjacent signals
 * such as CODEX_HOME never bind a surface: wrong attribution is worse than none.
 */
export function detectTrustedRuntimeSurface(env: NodeJS.ProcessEnv = process.env): TrustedRuntimeSurface | undefined {
  const source = trustedSourceFromEnv(env);
  const invoking = normalizeRuntimeMedium(env.SERAI_INVOKING_SURFACE);
  const invokingSurface = policySurfaceForRuntimeMedium(invoking);
  if (invoking && invokingSurface) return { observedMedium: invoking, surface: invokingSurface, source, signal: "declared" };

  const mcp = normalizeRuntimeMedium(env.SERAI_MCP_SURFACE);
  const mcpSurface = policySurfaceForRuntimeMedium(mcp);
  if (mcp && mcpSurface) return { observedMedium: mcp, surface: mcpSurface, source, signal: "declared" };

  const medium = normalizeRuntimeMedium(env.SERAI_RUNTIME_MEDIUM);
  const mediumSurface = policySurfaceForRuntimeMedium(medium);
  if (medium && mediumSurface) return { observedMedium: medium, surface: mediumSurface, source, signal: "declared" };

  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT?.trim()) {
    return { observedMedium: "claude-code", surface: "claude-code", source, signal: "legacy" };
  }
  return undefined;
}

export function detectInvokingSurface(env: NodeJS.ProcessEnv = process.env): AgentSurface | undefined {
  return detectTrustedRuntimeSurface(env)?.surface;
}

export function agentEnrollmentFallbackWarning(
  detectedSurface: string | undefined,
  explicitSurface: string | undefined,
  enrollment: { surface: string; surfaces: readonly string[] }
): string | undefined {
  if (!detectedSurface || explicitSurface || enrollment.surfaces.includes(detectedSurface)) return undefined;
  return `[serai] using ${enrollment.surface} agent enrollment for ${detectedSurface}; no matching surface token was found.\n`;
}

/**
 * The runtime named in a surface-mismatch message. `observedMedium` is runtime EVIDENCE only, so a
 * correction driven by a `SERAI_INVOKING_SURFACE` / `SERAI_MCP_SURFACE` declaration (or a session
 * pin) has none; name the surface that won instead of printing "running on unknown".
 */
export function describeObservedRuntime(
  provenance: Pick<EffectiveSurfaceResolution, "observedMedium" | "effectiveSurface">
): string {
  return provenance.observedMedium === "unknown"
    ? `${provenance.effectiveSurface} (declared; no runtime evidence observed)`
    : provenance.observedMedium;
}

export function resolveEffectiveSurface(input: {
  requestedSurface: AgentSurface;
  surfaceFlagProvided: boolean;
  env?: NodeJS.ProcessEnv;
  strictSurface?: boolean;
  forceSurface?: boolean;
  hookSurface?: boolean;
  /** A surface already established by this session's persisted lifecycle events. */
  establishedSessionSurface?: AgentSurface;
}): EffectiveSurfaceResolution {
  const trusted = detectTrustedRuntimeSurface(input.env);
  const observedMedia = detectRuntimeMedia(input.env);
  const requestedSurfaceSource = input.hookSurface ? "hook" : input.surfaceFlagProvided ? "flag" : "default";
  const strict = input.strictSurface === true;
  // An explicit caller-provided surface is authoritative. Env sniffing exists for the no-argument
  // case. `observedMedia` (and `observedMedium`, its first entry) records runtime EVIDENCE only, so
  // contradictory inherited host markers stay visible; a rival surface DECLARATION is not evidence
  // and is carried by `forced` plus the warning text instead. Neither field feeds the surface bound
  // below: that is decided by the flag, the session pin and `detectTrustedRuntimeSurface` alone.
  // `--forceSurface` is kept as a compatible alias for the old escape hatch, but is no longer
  // required to make `--surface` win.
  const explicitSurface = input.surfaceFlagProvided || input.hookSurface === true;
  const sessionSurface = input.establishedSessionSurface;
  const overrodeTrusted = sessionSurface === undefined && explicitSurface && trusted != null && trusted.surface !== input.requestedSurface;
  const effectiveSurface = sessionSurface ?? (explicitSurface ? input.requestedSurface : trusted?.surface ?? input.requestedSurface);
  const surfaceSource: SurfaceSource = sessionSurface !== undefined
    ? "session"
    : explicitSurface
    ? (input.hookSurface === true ? "hook" : "flag")
    : trusted
      ? trusted.source
      : input.hookSurface
        ? "hook"
        : input.surfaceFlagProvided
          ? "flag"
          : "default";
  const corrected = effectiveSurface !== input.requestedSurface;
  // An established session pin outranks --forceSurface, so never report `forced` when the pin won:
  // the provenance record would otherwise claim a forced surface that was not actually honored.
  const forced =
    sessionSurface === undefined && (overrodeTrusted || (input.forceSurface === true && input.surfaceFlagProvided));
  return {
    observedMedium: observedMedia[0] ?? "unknown",
    observedMedia,
    requestedSurface: input.requestedSurface,
    requestedSurfaceSource,
    effectiveSurface,
    surfaceSource,
    corrected,
    strict,
    forced,
    ...(sessionSurface !== undefined && corrected
      ? {
          warning: `Serai corrected the hook surface from ${input.requestedSurface} to the established session surface ${sessionSurface}.`
        }
      : corrected
      ? {
          warning: `Serai corrected the bootstrap surface from ${input.requestedSurface} to ${effectiveSurface} based on the observed runtime.`
        }
      : overrodeTrusted
        ? {
            warning: input.forceSurface === true
              ? `Serai honored explicit surface ${input.requestedSurface} over the observed ${trusted!.surface} runtime (--forceSurface accepted but no longer required).`
              : `Serai honored explicit surface ${input.requestedSurface} over the observed ${trusted!.surface} runtime.`
          }
        : {})
  };
}
