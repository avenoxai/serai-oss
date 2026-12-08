import type { AgentSurface } from "./types.js";

// Every valid value of the agent_surface enum (mirrors the AgentSurface union and the
// Postgres `agent_surface` type). Keep this registry dependency-light: hook runtimes use it.
export const AGENT_SURFACES: readonly AgentSurface[] = [
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
];

export function isAgentSurface(value: string): value is AgentSurface {
  return (AGENT_SURFACES as readonly string[]).includes(value);
}
