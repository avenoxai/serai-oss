import { CliInputError } from "../cli-problem.js";
import {
  getMode,
  isModeName,
  listModes,
  MODE_NAMES,
  resolveActiveMode,
  type AgentSurface,
  type HubStore,
  type UUID
} from "@serai/core";
import { findBypassMarker } from "../bypass-marker.js";
import { assertSurface } from "../cli-validators.js";
import { resolveModeScopeFlag } from "../dispatch/helpers.js";
import { invalidateSessionStartMirrorForRulesChange } from "../runtime-store.js";

export interface ModeCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

// Seat / surface targeting shared by set/clear/show: `--targetActor` addresses one seat's
// preset slots (posture stays scope-level — profiles have no actor column); `--onlySurface`
// opts back into the legacy single-surface activation instead of the all-surface default.
function modeTargetingFlags(flags: Record<string, unknown>): {
  targetActorId?: UUID;
  surfaceOverride?: AgentSurface;
} {
  return {
    targetActorId: flags.targetActor ? (String(flags.targetActor) as UUID) : undefined,
    surfaceOverride: flags.onlySurface ? assertSurface(String(flags.onlySurface)) : undefined
  };
}

export async function handleModeCommand(input: ModeCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool } = input;

  if (command === "mode" || command === "mode:list") {
    return {
      modes: listModes(),
      active: resolveActiveMode(runtimeStore.snapshot(), {
        workspaceId,
        projectId: projectId || undefined,
        surface: assertSurface(String(flags.surface)),
        scope: resolveModeScopeFlag(flags.scope, projectId),
        sessionId: flags.session ? String(flags.session) : undefined,
        targetActorId: modeTargetingFlags(flags).targetActorId
      })
    };
  }

  if (command === "mode:show") {
    const active = resolveActiveMode(runtimeStore.snapshot(), {
      workspaceId,
      projectId: projectId || undefined,
      surface: assertSurface(String(flags.surface)),
      scope: resolveModeScopeFlag(flags.scope, projectId),
      sessionId: flags.session ? String(flags.session) : undefined,
      targetActorId: modeTargetingFlags(flags).targetActorId
    });
    const requestedName = flags.name ? String(flags.name) : active.mode;
    // Codebase-level kill-switch visibility: a `.serai-bypass` marker (or SERAI_BYPASS=1)
    // silences every hook launcher for this tree BEFORE any hub contact, so whatever mode
    // the hub stores is not what this checkout actually runs under. Surface that here —
    // `mode show` is the one place an operator asks "what governs this repo right now?".
    const bypassMarker = findBypassMarker(flags.projectRoot ? String(flags.projectRoot) : process.cwd());
    return {
      active,
      mode: requestedName ? getMode(requestedName) : undefined,
      ...(bypassMarker !== undefined
        ? { codebaseBypass: { active: true, source: bypassMarker, note: "Serai hooks exit silently in this tree — no injection, no gate, no receipts. Remove the marker (or unset SERAI_BYPASS) to restore governance." } }
        : {})
    };
  }

  if (command === "mode:set") {
    if (!flags.name) throw new Error(`mode set requires --name (one of: ${MODE_NAMES.join(", ")}).`);
    if (!isModeName(String(flags.name))) {
      throw new CliInputError(`Unknown mode "${String(flags.name)}". Available modes: ${MODE_NAMES.join(", ")}.`);
    }
    let ttlMs: number | undefined;
    if (flags.ttlHours !== undefined) {
      const hours = Number(flags.ttlHours);
      if (!Number.isFinite(hours) || hours <= 0) throw new Error("--ttlHours must be a positive number of hours.");
      ttlMs = Math.round(hours * 3_600_000);
    }
    const result = await invokeGovernedCliTool("hub.set_mode", {
      surface: assertSurface(String(flags.surface)),
      mode: String(flags.name),
      scope: resolveModeScopeFlag(flags.scope, projectId),
      sessionId: flags.session ? String(flags.session) : undefined,
      ttlMs,
      ...modeTargetingFlags(flags)
    });
    if (!(result && typeof result === "object" && "decision" in result && result.decision !== "executed")) {
      invalidateSessionStartMirrorForRulesChange(
        workspaceId,
        flags.projectRoot ? String(flags.projectRoot) : process.cwd()
      );
    }
    return result;
  }

  if (command === "mode:clear") {
    const result = await invokeGovernedCliTool("hub.clear_mode", {
      surface: assertSurface(String(flags.surface)),
      scope: resolveModeScopeFlag(flags.scope, projectId),
      sessionId: flags.session ? String(flags.session) : undefined,
      ...modeTargetingFlags(flags)
    });
    if (!(result && typeof result === "object" && "decision" in result && result.decision !== "executed")) {
      invalidateSessionStartMirrorForRulesChange(
        workspaceId,
        flags.projectRoot ? String(flags.projectRoot) : process.cwd()
      );
    }
    return result;
  }

  throw new Error(`Unsupported mode command: ${command}`);
}
