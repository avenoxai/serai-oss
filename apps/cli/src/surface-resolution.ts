import type { AgentSurface } from "@serai/core/hook";
import {
  detectRuntimeMedia,
  detectTrustedRuntimeSurface,
  isSameHostFamily,
  policySurfaceForRuntimeMedium,
  type RuntimeMedium
} from "./surface-detect.js";

export type CommandSurfaceSource = "flag" | "enrollment" | "env" | "default";

/**
 * How the surface that disagrees with the runtime was established.
 *
 * Derived from the precedence branch that actually resolved, never a constant:
 * - `declared` — a `SERAI_INVOKING_SURFACE` / `SERAI_MCP_SURFACE` / `SERAI_RUNTIME_MEDIUM` marker.
 * - `enrollment` — the durable `~/.serai/agent.json` surface (this is the E6 path).
 * - `legacy` — the inherited `CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT` shell sniff.
 * - `default` — nothing identified the caller, so the bare flag default was used.
 *
 * `declared`, `enrollment` and `default` are all reachable (see the conflict tests). `legacy` is
 * currently unreachable BY CONSTRUCTION and kept so this mapping stays truthful rather than
 * asserting a branch it did not come from: the legacy branch only fires on `CLAUDECODE` /
 * `CLAUDE_CODE_ENTRYPOINT`, `detectRuntimeMedia` reads the same two markers, so that branch's
 * resolved `claude-code` is always corroborated and can never reach `surfaceConflict`. If a future
 * marker makes the legacy sniff resolve something the runtime contradicts, this mapping is already
 * correct instead of silently reporting `declared`.
 */
export type CommandSurfaceConflictSignal = "declared" | "enrollment" | "legacy" | "default";

/**
 * A recorded contradiction between the runtime this process can be OBSERVED to be and the surface
 * the precedence rules returned.
 *
 * This is a *measurement* record, not a correction: the resolved surface is still the one the caller
 * must act on. It exists so per-surface readouts (skill forge intake, adoption, closeout
 * attribution) can say "N of these rows were attributed to codex while the host observed
 * claude-code" instead of reporting an unfalsifiable per-surface split.
 */
export interface CommandSurfaceConflict {
  /** The strongest observed runtime medium that disagrees (`omp` stays distinct from `codex`). */
  observedMedium: RuntimeMedium;
  /** The policy surface that medium maps to — this is what disagrees. */
  observedSurface: AgentSurface;
  /** Every runtime medium the environment evidenced, strongest first. */
  observedMedia: RuntimeMedium[];
  /** The surface `resolveCommandSurface` actually returned. */
  resolvedSurface: AgentSurface;
  /** Which precedence branch established `resolvedSurface`. */
  signal: CommandSurfaceConflictSignal;
}

export interface CommandSurfaceResolution {
  surface: AgentSurface;
  source: CommandSurfaceSource;
  /**
   * The strongest medium this process's environment carries EVIDENCE for, kept distinct from its
   * policy-surface mapping (for example OMP -> Codex), and `null` when nothing observed it.
   *
   * This is runtime evidence only. It is deliberately NOT a restatement of a
   * `SERAI_INVOKING_SURFACE` / `SERAI_MCP_SURFACE` declaration: a field named "observed" that echoes
   * the declaration it is supposed to check can never contradict it, which is exactly how the E6
   * population stayed invisible.
   */
  observedMedium: RuntimeMedium | null;
  /** Every runtime medium evidenced by the environment, strongest first. */
  observedMedia: RuntimeMedium[];
  /**
   * Present ONLY when no observed runtime medium corroborates the returned surface and the caller
   * did not declare that surface itself. Absent (not `undefined`-valued) otherwise, so a
   * non-conflicting resolution serializes exactly as it did before this field existed.
   */
  conflict?: CommandSurfaceConflict;
}

/** Map the resolution's precedence branch onto the conflict signal. */
function signalForSource(source: CommandSurfaceSource, observedSignal: "declared" | "legacy" | undefined): CommandSurfaceConflictSignal {
  if (source === "enrollment") return "enrollment";
  if (source === "default") return "default";
  // `source: "env"` covers both marker strengths; the detector already distinguishes them.
  return observedSignal === "legacy" ? "legacy" : "declared";
}

/**
 * Report the observed-vs-resolved contradiction, if there is one.
 *
 * Rules, in order:
 * - No runtime evidence at all -> nothing to contradict.
 * - `resolvedSurface` corroborated by ANY observed medium -> agreement. A nested host inherits its
 *   parent's markers in both directions, so "some evidence supports this surface" is the honest bar;
 *   demanding the strongest medium match would false-flag every genuine Codex lane spawned from a
 *   Claude Code Bash call. `omp -> codex` is agreement for the same reason it is elsewhere: `omp` is
 *   a distinct medium but the Codex policy surface.
 * - A host-agnostic (`cli`, `skill`) or same-family (`claude-code` / `claude-managed-agent`)
 *   resolution -> not drift.
 */
function surfaceConflict(
  resolvedSurface: AgentSurface,
  media: RuntimeMedium[],
  signal: CommandSurfaceConflictSignal
): CommandSurfaceConflict | undefined {
  const observedSurfaces = media
    .map((medium) => policySurfaceForRuntimeMedium(medium))
    .filter((surface): surface is AgentSurface => surface !== undefined);
  if (observedSurfaces.length === 0) return undefined;
  if (observedSurfaces.some((observed) => isSameHostFamily(observed, resolvedSurface))) return undefined;
  return {
    observedMedium: media[0]!,
    observedSurface: observedSurfaces[0]!,
    observedMedia: [...media],
    resolvedSurface,
    signal
  };
}

/**
 * Resolve provenance for ordinary CLI commands after authentication.
 *
 * Precedence: flag > DECLARED runtime marker > enrollment > legacy shell sniff > default.
 * A caller-provided --surface is authoritative. A harness-stamped SERAI_INVOKING_SURFACE /
 * SERAI_RUNTIME_MEDIUM identifies THIS process's runtime and outranks the machine enrollment
 * (fleet lanes stamp it explicitly, so a nested Codex lane never inherits a parent Claude
 * marker as its identity). An inherited CLAUDECODE/CLAUDE_CODE_ENTRYPOINT sniff is real
 * evidence but must NOT override an explicit surface credential: a hand-run codex/hermes
 * agent launched from a Claude Code Bash call inherits that marker while holding a
 * Codex-bound token. The sniff still wins over the bare default.
 *
 * The precedence above is deliberate and unchanged. What it cannot do on its own is make the
 * resulting per-surface numbers falsifiable, because the surface a process DECLARES and the runtime
 * it can be OBSERVED to be are different facts. `observedMedium` + `conflict` carry the second one:
 * a codex-stamped lane inside a Claude Code host now reports the disagreement instead of echoing
 * its own declaration back. An explicit `--surface` is excluded from `conflict` on purpose — the
 * caller declared it, `resolveEffectiveSurface` already reports that override as `forced` with a
 * warning, and counting operator declarations as measurement drift would drown the real signal.
 */
export function resolveCommandSurface(input: {
  explicitSurface?: AgentSurface;
  enrollmentSurface?: AgentSurface;
  env?: NodeJS.ProcessEnv;
  defaultSurface?: AgentSurface;
}): CommandSurfaceResolution {
  const env = input.env ?? process.env;
  const observed = detectTrustedRuntimeSurface(env);
  const media = detectRuntimeMedia(env);

  // Precedence, unchanged. Resolved in one place so the conflict has exactly one computation site.
  const resolved: { surface: AgentSurface; source: CommandSurfaceSource } = input.explicitSurface
    ? { surface: input.explicitSurface, source: "flag" }
    : observed?.signal === "declared"
    ? { surface: observed.surface, source: "env" }
    : input.enrollmentSurface
    ? { surface: input.enrollmentSurface, source: "enrollment" }
    : observed
    ? { surface: observed.surface, source: "env" }
    : { surface: input.defaultSurface ?? "codex", source: "default" };

  const conflict = resolved.source === "flag"
    ? undefined
    : surfaceConflict(resolved.surface, media, signalForSource(resolved.source, observed?.signal));

  return {
    surface: resolved.surface,
    source: resolved.source,
    observedMedium: media[0] ?? null,
    observedMedia: [...media],
    ...(conflict ? { conflict } : {})
  };
}
