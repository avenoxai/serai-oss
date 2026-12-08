import { basename } from "node:path";
import { listAgentConfigs } from "./agent-config.js";

/** Explain an unresolved enrollment while keeping the bearer out of the error. */
export function unresolvedAgentTokenMessage(input: {
  agentToken: string;
  homeDir: string;
  detectedSurface?: string;
  command: string;
  persistedAgentToken?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = input.env ?? process.env;
  // `connect` deliberately prefers an existing persisted enrollment over the env override;
  // other commands use the env token first. Name the credential actually looked up.
  const fromEnv = input.command !== "connect" || !input.persistedAgentToken;
  const tokenSource = fromEnv && env.SERAI_AGENT_TOKEN?.trim() ? "env" : "persisted";
  const configs = tokenSource === "env" ? [] : listAgentConfigs(input.homeDir);
  const selectedConfig = configs.find((entry) => entry.config.token === input.agentToken && entry.surface === input.detectedSurface && entry.surface !== undefined)
    ?? configs.find((entry) => entry.config.token === input.agentToken && entry.surface !== undefined)
    ?? configs.find((entry) => entry.config.token === input.agentToken);
  const source = tokenSource === "env"
    ? "SERAI_AGENT_TOKEN"
    : selectedConfig ? basename(selectedConfig.path) : "persisted agent config";
  const resolvedSurface = selectedConfig?.surface ?? selectedConfig?.config.surface ?? input.detectedSurface;
  const surface = resolvedSurface ? ` for surface ${resolvedSurface}` : " with no selected surface";
  const remedy = tokenSource === "env"
    ? "Unset or correct SERAI_AGENT_TOKEN; it overrides every --surface selection. "
    : "Check the selected token source, or pass --surface <enrolled-surface> to select the enrolled agent. ";
  return `A durable agent token from ${source}${surface} is present, but its enrollment could not be resolved on the supabase backend. ` +
    remedy + "For local-only commands, set SERAI_AUTH_MODE=local; " +
    "for hub-backed commands, verify the enrollment or provide SERAI_HUB_TOKEN. The token value was not printed.";
}
