import type { SensitivityLevel } from "./types.js";

export type EncryptedPayloadProducer =
  | "workspace-secret"
  | "resumable-tool-invocation"
  | "context-excerpt"
  | "provider-response"
  | "generic-encrypted-payload";

export interface EncryptedPayloadLifecyclePolicy {
  producer: EncryptedPayloadProducer;
  sensitivity: SensitivityLevel;
  expiresAfterDays: number | null;
  reason: string;
}

export function classifyEncryptedPayloadLifecycle(
  resourceType: string,
  sensitivity: SensitivityLevel
): EncryptedPayloadLifecyclePolicy {
  if (resourceType === "workspace-secret") {
    return {
      producer: "workspace-secret",
      sensitivity,
      expiresAfterDays: null,
      reason: "credential source truth expires only on explicit rotation or deletion"
    };
  }
  if (resourceType === "resumable-tool-invocation") {
    return {
      producer: "resumable-tool-invocation",
      sensitivity,
      expiresAfterDays: 7,
      reason: "sealed replay input is short-lived operational state"
    };
  }
  const producer: EncryptedPayloadProducer = resourceType === "context-excerpt"
    ? "context-excerpt"
    : /provider|response|tool-output/i.test(resourceType)
      ? "provider-response"
      : "generic-encrypted-payload";
  return {
    producer,
    sensitivity,
    expiresAfterDays: sensitivity === "secret" || sensitivity === "sensitive" ? 7 : 30,
    reason: "raw encrypted context is bounded by sensitivity"
  };
}

export function encryptedPayloadExpiryAt(input: {
  resourceType: string;
  sensitivity: SensitivityLevel;
  createdAt: string;
}): string | undefined {
  const createdMs = Date.parse(input.createdAt);
  if (!Number.isFinite(createdMs)) throw new Error("Encrypted payload createdAt must be an ISO timestamp.");
  const policy = classifyEncryptedPayloadLifecycle(input.resourceType, input.sensitivity);
  return policy.expiresAfterDays === null
    ? undefined
    : new Date(createdMs + policy.expiresAfterDays * 86_400_000).toISOString();
}
