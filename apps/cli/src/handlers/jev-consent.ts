import type { HubStore, UUID } from "@serai/core";

export interface JevConsentCommandInput {
  argv: readonly string[];
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  actorId?: UUID;
  /** The CLI's durable flush: the consent receipt, profile and version must land before we report. */
  flush: () => Promise<void>;
  projectRoot: string;
  /**
   * Drops the warm session-start mirror, as every other harness-profile rule writer does: a flip
   * changes the agent-first contract session-start serves, and a warm boot would otherwise keep
   * serving the previous one until the mirror ages out.
   */
  invalidateSessionStartMirror: (workspaceId: UUID, projectRoot: string) => boolean;
}

function subcommand(argv: readonly string[]): string {
  const value = argv[1];
  return value && !value.startsWith("--") ? String(value) : "status";
}

/**
 * `hub jev-consent status|on|off` — the one surface that flips the workspace's Jev master flag
 * (issue-42). `status` needs no governance role and prints the disclosure; `on` and `off` need an
 * owner or admin seat, checked in core independent of router mode (so `yolo` cannot skip it), and
 * `on` needs `--acknowledge <disclosure version>`. MCP and the web read the flag; they never flip it.
 * The substrate module is loaded only here, never on another command's path.
 */
export async function handleJevConsentCommand(input: JevConsentCommandInput): Promise<unknown> {
  const mode = subcommand(input.argv);
  const { changeJevConsent, jevConsentStatus, JEV_DISCLOSURE_VERSION } = await import("@serai/core/jev");
  if (mode === "status") return { jevConsent: jevConsentStatus(input.runtimeStore, input.workspaceId) };
  if (mode !== "on" && mode !== "off") throw new Error("jev-consent requires status, on, or off.");
  if (!input.actorId) throw new Error("jev-consent on|off needs an identified owner or admin actor.");
  const acknowledgement = input.flags.acknowledge === undefined ? undefined : String(input.flags.acknowledge);
  if (mode === "on" && acknowledgement !== JEV_DISCLOSURE_VERSION) {
    throw new Error(
      `Enabling Jev numeric scoring sends minimised material to a hosted model. Read the disclosure with ` +
      `\`hub jev-consent status\`, then pass --acknowledge ${JEV_DISCLOSURE_VERSION}. Nothing was written.`
    );
  }
  const result = await changeJevConsent(input.runtimeStore, input.flush, {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    enabled: mode === "on",
    ...(acknowledgement !== undefined ? { acknowledgement } : {})
  });
  let mirrorInvalidated = false;
  try {
    mirrorInvalidated = input.invalidateSessionStartMirror(input.workspaceId, input.projectRoot);
  } catch {
    // The flip is already durable; cache cleanup is best effort and its failure is reported, not
    // allowed to turn a recorded decision into an error.
  }
  return { jevConsent: result, mirrorInvalidated };
}
