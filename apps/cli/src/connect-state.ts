import type { StoreBackendKind, ToolCallReceipt } from "@serai/core";

export type ConnectSurface = "codex" | "claude-code" | "hermes" | "flowly" | "mcp";

export type ConnectState = "claim" | "restart" | "trust-hooks" | "reconnect" | "ready";

export type ConnectNextAction =
  | { label: string; command: string; instruction?: never }
  | { label: string; instruction: string; command?: never };

export interface ConnectStateResolution {
  state: ConnectState;
  nextAction: ConnectNextAction;
}

export interface ResolveConnectStateInput {
  surface: ConnectSurface;
  claimed: boolean;
  /**
   * False when the enrollment is not hosted: no browser claim exists for it and the
   * local owner manages approvals (see `isHostedEnrollmentBackend`). Defaults to true.
   */
  claimRequired?: boolean;
  wiringComplete: boolean;
  restartRequired: boolean;
  hooksUntrusted?: boolean;
  hasSessionStartReceipt: boolean;
  claimAction?: ConnectNextAction;
  restartInstruction?: string;
}

/**
 * Render an authenticated, surface-scoped harness repair command. Unmanaged or
 * locally-modified artifacts require an explicit adoption decision; the default
 * update intentionally will not overwrite them.
 */
export function harnessUpdateCommand(surface: ConnectSurface, includeLocalModified = false): string {
  return `hub update --surface ${surface} --surfaces ${surface}${includeLocalModified ? " --include-local-modified" : ""}`;
}

/**
 * Only a hosted backend can own the corresponding browser claim. Local journals
 * retain their enrollment and owner decisions on this machine, so connect issues
 * no claim URL for them and the claim step does not apply.
 *
 * A mirror is hosted: it is a local replica that writes through to the Supabase
 * store, so an enrollment made through it lands in the hosted workspace and still
 * needs its owner's claim. Only the purely local kinds skip the step.
 */
export function isHostedEnrollmentBackend(kind: StoreBackendKind): boolean {
  return kind === "supabase" || kind === "mirror";
}

const restartInstructions: Record<ConnectSurface, string> = {
  codex: "Restart Codex so the installed Serai hooks and MCP server load.",
  "claude-code": "Quit Claude Code fully and reopen it so the installed Serai wiring loads.",
  hermes: "Reload the Hermes session so the installed Serai runtime contract loads.",
  flowly: "Restart Flowly so the installed Serai skill and MCP server load.",
  mcp: "Restart the MCP client so the Serai server registration loads."
};

/**
 * Resolve the single next action shared by join, connect, and doctor.
 *
 * The order is deliberate: an unclaimed hosted identity cannot become governed (a
 * local owner store has no claim step, see `claimRequired`), local
 * files must be current before a client reload matters, and a surface is never
 * ready until the receipt ledger proves that SessionStart actually ran.
 */
export function resolveConnectState(input: ResolveConnectStateInput): ConnectStateResolution {
  if (!input.claimed && input.claimRequired !== false) {
    return {
      state: "claim",
      nextAction: input.claimAction ?? {
        label: "Claim this agent",
        instruction: "Complete the pending workspace claim for this agent."
      }
    };
  }

  if (!input.wiringComplete) {
    return {
      state: "restart",
      nextAction: {
        label: "Repair surface wiring",
        command: harnessUpdateCommand(input.surface)
      }
    };
  }

  if (input.restartRequired) {
    return {
      state: "restart",
      nextAction: {
        label: "Restart the client",
        instruction: input.restartInstruction ?? restartInstructions[input.surface]
      }
    };
  }

  if (input.surface === "codex" && (input.hooksUntrusted === true || !input.hasSessionStartReceipt)) {
    return {
      state: "trust-hooks",
      nextAction: {
        label: "Trust Serai hooks",
        instruction: "/hooks"
      }
    };
  }

  if (input.surface === "mcp" && !input.hasSessionStartReceipt) {
    return {
      state: "reconnect",
      nextAction: {
        label: "Reconnect the MCP client",
        instruction: "Reconnect your MCP client to the Serai server."
      }
    };
  }

  if (!input.hasSessionStartReceipt) {
    return {
      state: "restart",
      nextAction: {
        label: "Restart the client",
        instruction: input.restartInstruction ?? restartInstructions[input.surface]
      }
    };
  }

  return {
    state: "ready",
    nextAction: {
      label: "Governed and ready",
      instruction: "Continue working; this surface is governed and ready."
    }
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * A successful connect-time dry verification is not governed-and-ready proof.
 * Only a real SessionStart receipt in the bound actor/surface scope qualifies.
 */
export function hasGovernedSessionStartReceipt(
  receipts: readonly ToolCallReceipt[],
  scope: { workspaceId: string; projectId?: string; actorId: string; surface: ConnectSurface; after?: string }
): boolean {
  return receipts.some((receipt) => {
    if (receipt.workspaceId !== scope.workspaceId || receipt.actorId !== scope.actorId) return false;
    // An omitted project means global scope, not "any project in this workspace".
    if (receipt.projectId !== scope.projectId) return false;
    if (receipt.status !== "executed" || receipt.toolName !== "hub_hook_SessionStart") return false;
    if (scope.after !== undefined) {
      const receiptTime = Date.parse(receipt.startedAt);
      const boundaryTime = Date.parse(scope.after);
      if (!Number.isFinite(receiptTime) || !Number.isFinite(boundaryTime) || receiptTime <= boundaryTime) return false;
    }
    const hook = record(receipt.metadata?.hook);
    if (hook?.eventName !== "SessionStart") return false;
    // Missing/invalid legacy surface stamps are unknown evidence, not proof for
    // every client sharing an actor. A fresh, correctly stamped boot can qualify.
    if (hook.surface !== scope.surface) return false;
    return hook.connectVerification !== true;
  });
}
