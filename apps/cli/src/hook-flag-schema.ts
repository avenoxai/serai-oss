/**
 * Command flag schema for hook-relevant flags.
 * Shared between slim `hub-hook` parser and full `hub` CLI (`Hub.flags`)
 * to derive boolean and value hook flags without importing the full oclif command graph.
 */

export interface HookFlagSchemaEntry {
  type: "boolean" | "string";
  description: string;
  char?: string;
  aliases?: readonly string[];
}

export const HOOK_FLAG_SCHEMA = {
  // Boolean hook flags
  harness: {
    type: "boolean",
    description:
      "Run a hook in surface-native mode: read the harness event from stdin and emit the surface's hook-output protocol (deny/ask/allow) so the hub binds at the wire."
  },
  global: {
    type: "boolean",
    description: "Create or query workspace-global scope instead of the default project scope."
  },
  json: {
    type: "boolean",
    description: "Emit machine-readable JSON."
  },
  strictSurface: {
    type: "boolean",
    description:
      "session-start/start: fail instead of auto-correcting when the observed runtime disagrees with --surface."
  },
  forceSurface: {
    type: "boolean",
    description:
      "session-start/start: honor --surface as authoritative over the observed runtime (use when a Codex/other agent runs under a Claude Code shell that sets CLAUDECODE=1). Opposite of --strictSurface; requires an explicit --surface and a matching agent token."
  },
  autoArtifact: {
    type: "boolean",
    description: "On hook-precompact, auto-create a compaction artifact for the active --runId (P5.R6 opt-in)."
  },
  help: {
    type: "boolean",
    char: "h",
    description: "Show command help and exit."
  },

  // Value-taking hook flags
  surface: {
    type: "string",
    description:
      "Agent surface. Defaults to the invoking harness when detectable (Claude Code exports CLAUDECODE=1), else codex."
  },
  session: {
    type: "string",
    description:
      "Agent session id. The harness path takes the session id from the hook payload first; omit to leave a session unattributed rather than forcing a fixture id (P0.R1)."
  },
  workspace: {
    type: "string",
    description: "Workspace id."
  },
  project: {
    type: "string",
    description: "Project id."
  },
  actor: {
    type: "string",
    description:
      "Agent actor id. When omitted, resolved from --surface by single-match (exactly one actor for the surface); ambiguous/none stays unbound rather than mis-attributing (P0.R1)."
  },
  goal: {
    type: "string",
    aliases: ["goalId", "goal-id"],
    description: "Goal id/name to bind, or null to explicitly clear the active context lens."
  },
  projectRoot: {
    type: "string",
    description:
      "Project root for memory-file writes (CLAUDE.md/AGENTS.md/...), `hub init`, and doctor project-binding checks. Defaults to the enclosing git root (cwd when outside a git checkout)."
  },
  homeDir: {
    type: "string",
    description:
      "Override $HOME for local filesystem operations such as onboard and Hermes pending recovery. Used in tests and ephemeral environments."
  }
} as const satisfies Record<string, HookFlagSchemaEntry>;

export const BOOLEAN_HOOK_FLAGS: ReadonlySet<string> = new Set(
  Object.entries(HOOK_FLAG_SCHEMA)
    .filter(([_, schema]) => schema.type === "boolean")
    .map(([name]) => name)
);

export const HOOK_VALUE_FLAGS: readonly string[] = Object.entries(HOOK_FLAG_SCHEMA)
  .filter(([_, schema]) => schema.type === "string")
  .map(([name]) => name);
