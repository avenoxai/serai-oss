import { AGENT_SURFACES, type AgentSurface } from "@serai/core/hook";

export function assertSurface(value: string): AgentSurface {
  if ((AGENT_SURFACES as readonly string[]).includes(value)) return value as AgentSurface;
  throw new Error(`Unknown surface "${value}". Expected one of: ${AGENT_SURFACES.join(", ")}`);
}

export function assertHarnessEnforcementMode(value: string): "advisory" | "binding" {
  if (value === "advisory" || value === "binding") return value;
  throw new Error('Unknown harness enforcement mode "' + value + '". Expected one of: advisory, binding');
}

export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function sessionIntentFromFlag(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  return text.trim() === "" ? null : text;
}

export function goalIdFromFlag(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  const normalized = text.trim();
  return normalized === "" || normalized.toLowerCase() === "null" ? null : text;
}
