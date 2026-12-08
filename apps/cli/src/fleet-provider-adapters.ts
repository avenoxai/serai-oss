import {
  CODEX_FLEET_REASONING_EFFORTS,
  DEFAULT_CODEX_FLEET_MODEL,
  DEFAULT_CODEX_FLEET_REASONING_EFFORT,
  type AgentSurface
} from "@serai/core";

export interface LaneProviderAdapter {
  id: string;
  surface: AgentSurface;

  defaultModel: string;
  defaultTier: string;
  allowedTiers: readonly string[];
  validateModel(model: string): void;

  defaultSpawnTemplate: string;
  promptDelivery: "argv";
  maxPromptBytes?: number;

  laneEnv: Readonly<Record<string, string>>;
  environmentManifest: FleetLaneEnvironmentManifest;

  process: {
    matchesCommand(command: string): boolean;
    staleAgeSeconds: number;
    lowRssKiB: number;
  };

  readiness: {
    executable: string;
    versionArgs: readonly string[];
  };
}

export const FLEET_PERMISSION_SKIPPED_ENV_DENYLIST = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_DB_PASSWORD",
  "SUPABASE_JWT_SECRET",
  "SERAI_MASTER_KEK",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_HUB_TOKEN_ISSUER_SECRET",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_TUNNEL_TOKEN",
  "CF_API_KEY",
  "CF_API_TOKEN",
  "TUNNEL_TOKEN",
  "TUNNEL_CREDENTIALS",
  "DATABASE_URL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "COMPOSIO_API_KEY",
  "SERAI_COMPOSIO_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SSH_AUTH_SOCK",
  "PGPASSWORD",
  "PGPASSFILE",
  "NPM_CONFIG_USERCONFIG",
  "DOCKER_CONFIG",
  "NETRC"
] as const;

export const FLEET_LANE_PARENT_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "__CF_USER_TEXT_ENCODING",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SERAI_HUB_TOKEN",
  "SERAI_AGENT_TOKEN",
  "SERAI_HUB_URL"
] as const;

export interface FleetLaneEnvironmentManifest {
  kind: "serai-fleet-lane-environment.v1";
  provider: string;
  parentMode: "allowlist" | "compatibility-inherit";
  allowedParentEnv: readonly string[];
  deniedEnv: readonly string[];
  home: "worktree" | "inherit-compatibility";
  runtimeHome?: {
    env: string;
    parentHomeRelative: string;
  };
  filesystemPolicy: "cwd-and-home-scoped-host-unenforced";
  networkPolicy: "host-unenforced";
  compatibilityReason?: string;
}

function strictEnvironmentManifest(
  provider: string,
  input: Pick<FleetLaneEnvironmentManifest, "home" | "runtimeHome">
): FleetLaneEnvironmentManifest {
  return {
    kind: "serai-fleet-lane-environment.v1",
    provider,
    parentMode: "allowlist",
    allowedParentEnv: FLEET_LANE_PARENT_ENV_ALLOWLIST,
    deniedEnv: FLEET_PERMISSION_SKIPPED_ENV_DENYLIST,
    home: input.home,
    ...(input.runtimeHome ? { runtimeHome: input.runtimeHome } : {}),
    filesystemPolicy: "cwd-and-home-scoped-host-unenforced",
    networkPolicy: "host-unenforced"
  };
}

export function compatibilityFleetLaneEnvironmentManifest(provider: string): FleetLaneEnvironmentManifest {
  return {
    kind: "serai-fleet-lane-environment.v1",
    provider,
    parentMode: "compatibility-inherit",
    allowedParentEnv: [],
    deniedEnv: FLEET_PERMISSION_SKIPPED_ENV_DENYLIST,
    home: "inherit-compatibility",
    filesystemPolicy: "cwd-and-home-scoped-host-unenforced",
    networkPolicy: "host-unenforced",
    compatibilityReason: `provider ${provider} has no registered environment manifest; parent inheritance is compatibility-only and credential-shaped names remain denied`
  };
}

export const FLEET_HOST_UTILITY_ENVIRONMENT_MANIFEST = strictEnvironmentManifest("fleet-host-utility", {
  home: "worktree"
});

export const DEFAULT_CODEX_SPAWN_TEMPLATE =
  "codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C {laneDir} -m {model} -c model_reasoning_effort=\"{tier}\" -c mcp_servers={} {prompt}";

export const DEFAULT_CLAUDE_SPAWN_TEMPLATE =
  "claude -p {prompt} --strict-mcp-config --mcp-config '{\"mcpServers\":{}}' --setting-sources user,project,local --dangerously-skip-permissions --model {model} --output-format stream-json --verbose --include-hook-events";

function commandTokens(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean).map((token) => token.replace(/^["']|["']$/g, ""));
}

function tokenBasename(token: string): string {
  const normalized = token.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isCodexExecCommand(command: string): boolean {
  const tokens = commandTokens(command);
  if (tokenBasename(tokens[0] ?? "") === "codex" && tokens[1] === "exec") return true;
  return (
    tokenBasename(tokens[0] ?? "") === "node"
    && tokenBasename(tokens[1] ?? "") === "codex"
    && tokens[2] === "exec"
  );
}

export function isClaudePrintCommand(command: string): boolean {
  const tokens = commandTokens(command);
  const executableIndex = tokenBasename(tokens[0] ?? "") === "claude"
    ? 0
    : tokenBasename(tokens[0] ?? "") === "node" && tokenBasename(tokens[1] ?? "") === "claude"
      ? 1
      : -1;
  if (executableIndex < 0) return false;
  return tokens.slice(executableIndex + 1).some((token) => token === "-p" || token === "--print");
}

export const CODEX_LANE_PROVIDER_ADAPTER: LaneProviderAdapter = {
  id: "codex",
  surface: "codex",
  defaultModel: DEFAULT_CODEX_FLEET_MODEL,
  defaultTier: DEFAULT_CODEX_FLEET_REASONING_EFFORT,
  allowedTiers: CODEX_FLEET_REASONING_EFFORTS,
  validateModel(model) {
    if (!model.trim()) throw new Error("model must be non-empty");
  },
  defaultSpawnTemplate: DEFAULT_CODEX_SPAWN_TEMPLATE,
  promptDelivery: "argv",
  laneEnv: {},
  environmentManifest: strictEnvironmentManifest("codex", {
    home: "worktree",
    runtimeHome: { env: "CODEX_HOME", parentHomeRelative: ".codex" }
  }),
  process: {
    matchesCommand: isCodexExecCommand,
    staleAgeSeconds: 60 * 60,
    lowRssKiB: 8 * 1024
  },
  readiness: {
    executable: "codex",
    versionArgs: ["--version"]
  }
};

export const CLAUDE_LANE_PROVIDER_ADAPTER: LaneProviderAdapter = {
  id: "claude",
  surface: "claude-code",
  defaultModel: "sonnet",
  defaultTier: "default",
  allowedTiers: ["default"],
  validateModel(model) {
    if (model !== "opus" && model !== "sonnet") {
      throw new Error("accepted values: opus, sonnet");
    }
  },
  defaultSpawnTemplate: DEFAULT_CLAUDE_SPAWN_TEMPLATE,
  promptDelivery: "argv",
  maxPromptBytes: 96 * 1024,
  laneEnv: {
    CLAUDE_ENABLE_STREAM_WATCHDOG: "1"
  },
  environmentManifest: strictEnvironmentManifest("claude", {
    // Claude has no proven config-home override in this repository yet. Keep its
    // HOME only as a provider-specific compatibility requirement while still
    // removing the broad environment and every credential-shaped parent name.
    home: "inherit-compatibility"
  }),
  process: {
    matchesCommand: isClaudePrintCommand,
    staleAgeSeconds: 2 * 60 * 60,
    lowRssKiB: 32 * 1024
  },
  readiness: {
    executable: "claude",
    versionArgs: ["--version"]
  }
};

const LANE_PROVIDER_ADAPTERS = new Map<string, LaneProviderAdapter>([
  [CODEX_LANE_PROVIDER_ADAPTER.id, CODEX_LANE_PROVIDER_ADAPTER],
  [CLAUDE_LANE_PROVIDER_ADAPTER.id, CLAUDE_LANE_PROVIDER_ADAPTER]
]);

export function getLaneProviderAdapter(provider: string | undefined): LaneProviderAdapter | undefined {
  return LANE_PROVIDER_ADAPTERS.get(provider?.trim() || "codex");
}

export function listLaneProviderAdapters(): readonly LaneProviderAdapter[] {
  return [...LANE_PROVIDER_ADAPTERS.values()];
}

export function resolveLaneAssignedSurface(input: {
  adapter?: LaneProviderAdapter;
  assignedSurface?: string;
  laneId: string;
}): AgentSurface | undefined {
  const explicit = input.assignedSurface?.trim();
  if (!input.adapter) return explicit as AgentSurface | undefined;
  if (input.adapter.id !== "claude") return explicit as AgentSurface | undefined;
  if (explicit && explicit !== input.adapter.surface) {
    throw new Error(
      `Claude fleet lane ${input.laneId} assignedSurface must be claude-code; received ${JSON.stringify(explicit)}.`
    );
  }
  return (explicit || input.adapter.surface) as AgentSurface;
}
