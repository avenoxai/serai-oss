// P5.R8 — redacted mem0 detection. PURE rules over already-non-secret probes gathered by the
// host (CLI reads env/config/MCP; web reads the connection). NEVER accepts or emits a raw API
// key: probes carry presence flags, file paths, key NAMES, MCP urls, and versions only, and a
// defensive sanitize pass redacts anything key-shaped that slips through. The verdict drives the
// onboarding recommendation: connect an existing account (key → vault) vs. bootstrap a fresh
// agent account, then import. mem0 stays the memory provider; Serai owns identity + custody.

// A key-shaped token (mem0/m0/sk + 12+ token chars). A real env NAME like "MEM0_API_KEY" does
// NOT match (only 8 token chars follow "mem0"), so names survive while values are caught.
const SECRET_TOKEN_RE = /(?:mem0|m0-|sk-)[A-Za-z0-9_\-.]{12,}/i;
const SECRET_URL_PARAM_RE = /([?&][^=\s&#]*(?:api[_-]?key|authorization|credential|oauth|password|refresh[_-]?token|secret|session[_-]?token|token)[^=\s&#]*=)[^&#\s]+/gi;
const SECRET_URL_USERINFO_RE = /(\/\/)[^/\s:@]+:[^@\s/]+@/g;

function sanitizeToken(value: string): string {
  if (SECRET_TOKEN_RE.test(value)) return "[redacted]";
  return value
    .replace(SECRET_URL_PARAM_RE, "$1[redacted]")
    .replace(SECRET_URL_USERINFO_RE, "$1[redacted]:[redacted]@");
}

export type Mem0DetectedSignal =
  | { kind: "env"; name: string; present: true }
  | { kind: "config-file"; path: string; present: true; keys: string[] }
  | { kind: "mcp-config"; client: string; serverName: string; url?: string; tokenEnvVar?: string }
  | { kind: "cli"; command: "mem0"; installed: true; version?: string };

export interface Mem0DetectionProbes {
  // Names of mem0-related env vars that are PRESENT — never their values (e.g. ["MEM0_API_KEY"]).
  envKeys?: string[];
  // MEM0_USER_ID value — an addressing identifier, not a secret (still sanitized defensively).
  mem0UserId?: string;
  // Local config files: presence + top-level key NAMES (never values).
  configFiles?: { path: string; present: boolean; keys?: string[] }[];
  // MCP server entries already filtered to mem0 by the host (url/tokenEnvVar, never the token).
  mcpServers?: { client: string; serverName: string; url?: string; tokenEnvVar?: string }[];
  // `mem0` CLI presence on PATH + optional version string.
  cli?: { installed: boolean; version?: string };
}

export type Mem0DetectionVerdict = "connected" | "strong" | "weak" | "none";

export interface Mem0DetectionResult {
  signals: Mem0DetectedSignal[];
  verdict: Mem0DetectionVerdict;
  connected: boolean;
  mem0UserId?: string;
  recommendedAction: string;
  recommendedCommand: string;
}

const CONNECT_EXISTING_CMD = "hub mem0-bootstrap --mem0UserId <your-mem0-user-id>";
const BOOTSTRAP_AGENT_CMD = "hub mem0-bootstrap";
const IMPORT_CMD = "hub mem0-import --recordsFile <mem0-dump.json> --apply";

/**
 * Classify mem0 presence from redacted probes (plus whether Serai already has a connection for the
 * scope). PURE. Emits a sanitized signal list and a single recommended next step:
 *  - connected → import existing memories into the hub.
 *  - strong (env key or mem0 MCP server) → connect the existing account (key → vault), then import.
 *  - weak (config/CLI only, unproven) → validate then connect.
 *  - none → bootstrap a fresh agent-owned account.
 */
export function detectMem0Signals(
  probes: Mem0DetectionProbes,
  opts: { alreadyConnected?: boolean } = {}
): Mem0DetectionResult {
  const signals: Mem0DetectedSignal[] = [];

  for (const name of probes.envKeys ?? []) {
    if (typeof name === "string" && name.trim()) signals.push({ kind: "env", name: sanitizeToken(name.trim()), present: true });
  }
  for (const file of probes.configFiles ?? []) {
    if (!file?.present || !file.path) continue;
    signals.push({ kind: "config-file", path: file.path, present: true, keys: (file.keys ?? []).map(sanitizeToken) });
  }
  for (const server of probes.mcpServers ?? []) {
    if (!server?.serverName) continue;
    signals.push({
      kind: "mcp-config",
      client: server.client,
      serverName: server.serverName,
      url: server.url ? sanitizeToken(server.url) : undefined,
      tokenEnvVar: server.tokenEnvVar ? sanitizeToken(server.tokenEnvVar) : undefined
    });
  }
  if (probes.cli?.installed) {
    signals.push({ kind: "cli", command: "mem0", installed: true, version: probes.cli.version });
  }

  const hasEnvKey = signals.some((s) => s.kind === "env");
  const hasMcp = signals.some((s) => s.kind === "mcp-config");
  const hasConfig = signals.some((s) => s.kind === "config-file");
  const hasCli = signals.some((s) => s.kind === "cli");

  const verdict: Mem0DetectionVerdict = opts.alreadyConnected
    ? "connected"
    : hasEnvKey || hasMcp
      ? "strong"
      : hasConfig || hasCli
        ? "weak"
        : "none";

  const recommended = ((): { recommendedAction: string; recommendedCommand: string } => {
    switch (verdict) {
      case "connected":
        return {
          recommendedAction: "This workspace already has a mem0 connection. Import its existing memories into the hub so they become durable, governed records.",
          recommendedCommand: IMPORT_CMD
        };
      case "strong":
        return {
          recommendedAction: "An existing mem0 account was detected. Connect it to Serai (the raw key goes to the vault, never to agents), then import its memories.",
          recommendedCommand: CONNECT_EXISTING_CMD
        };
      case "weak":
        return {
          recommendedAction: "mem0 tooling is present but unproven. Validate it with `mem0 status`, then connect the existing account.",
          recommendedCommand: CONNECT_EXISTING_CMD
        };
      default:
        return {
          recommendedAction: "No existing mem0 was detected. Serai can bootstrap a fresh agent-owned mem0 account; the owner can claim it later.",
          recommendedCommand: BOOTSTRAP_AGENT_CMD
        };
    }
  })();

  return {
    signals,
    verdict,
    connected: verdict === "connected",
    mem0UserId: probes.mem0UserId ? sanitizeToken(probes.mem0UserId) : undefined,
    ...recommended
  };
}
