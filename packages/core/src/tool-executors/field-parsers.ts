import { isVersionedResourceKind } from "../versioning.js";
import { AGENT_SURFACES } from "../agent-surfaces.js";
import type {
  AgentSurface,
  ContextSourceType,
  IntegrationProvider,
  ResourceVersionOperation,
  RiskLevel
} from "../types.js";

export interface StdioEndpointConfig {
  command: string;
  args?: string[];
  // The env var names that may receive named vault credentials at execute time.
  envKeys?: string[];
  credentialEnv?: Record<string, string>;
}

export function recordInput(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function requireNumberField(record: Record<string, unknown>, key: string, toolName: string): number {
  const value = numberField(record, key);
  if (value === undefined) throw new Error(`${toolName} requires ${key}.`);
  return value;
}

export function positiveIntegerField(record: Record<string, unknown>, key: string, toolName: string): number | undefined {
  const value = numberField(record, key);
  if (value === undefined) return undefined;
  if (Number.isInteger(value) && value > 0) return value;
  throw new Error(`${toolName} ${key} must be a positive integer.`);
}

export function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

export function requireStringField(record: Record<string, unknown>, key: string, toolName: string): string {
  const value = stringField(record, key);
  if (!value) throw new Error(`${toolName} requires ${key}.`);
  return value;
}

export function requireOneStringField(record: Record<string, unknown>, keys: readonly string[], toolName: string): string {
  for (const key of keys) {
    const value = stringField(record, key);
    if (value) return value;
  }
  throw new Error(`${toolName} requires one of ${keys.join(", ")}.`);
}

export function stringArrayField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`${key} must be an array of strings.`);
  }
  return value;
}

export function recordField(record: Record<string, unknown>, key: string, toolName: string): Record<string, unknown> {
  const value = record[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${toolName} requires ${key} to be an object.`);
  }
  return value as Record<string, unknown>;
}

export function optionalRecordField(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${key} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function stringRecordField(record: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${key} must be an object of string values.`);
  }
  const output: Record<string, string> = {};
  for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof fieldValue !== "string" || fieldValue.length === 0) {
      throw new Error(`${key}.${field} must be a non-empty string.`);
    }
    output[field] = fieldValue;
  }
  return output;
}

export function recordArrayField(record: Record<string, unknown>, key: string): Array<Record<string, unknown>> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    throw new Error(`${key} must be an array of objects.`);
  }
  return value as Array<Record<string, unknown>>;
}

export function integrationProviderField(record: Record<string, unknown>, key: string, fallback: IntegrationProvider): IntegrationProvider {
  const value = stringField(record, key);
  if (value === undefined) return fallback;
  if (value === "composio" || value === "mcp" || value === "native" || value === "manual") return value;
  throw new Error(`${key} must be one of composio, mcp, native, manual.`);
}

export function riskLevelField(record: Record<string, unknown>, key: string): RiskLevel | undefined {
  const value = stringField(record, key);
  if (value === undefined) return undefined;
  if (value === "read" || value === "write" || value === "external" || value === "destructive") return value;
  throw new Error(`${key} must be one of read, write, external, destructive.`);
}

export function requireRiskLevelField(record: Record<string, unknown>, key: string, toolName: string): RiskLevel {
  const value = riskLevelField(record, key);
  if (!value) throw new Error(`${toolName} requires ${key}.`);
  return value;
}

export const contextSourceTypes: ContextSourceType[] = ["obsidian-vault", "markdown-folder", "git-repo", "mcp-resource", "manual-upload"];

export function requiredEnumField<T extends string>(record: Record<string, unknown>, key: string, toolName: string, allowed: readonly T[]): T {
  const value = requireStringField(record, key, toolName);
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${key} must be one of ${allowed.join(", ")}.`);
}

export function receiptStatusField(record: Record<string, unknown>, key: string, toolName: string) {
  const value = stringField(record, key);
  if (value === "planned" || value === "blocked" || value === "executed" || value === "failed") return value;
  throw new Error(`${toolName} requires ${key} to be one of planned, blocked, executed, failed.`);
}

function agentSurfaceValue(value: string, key: string): AgentSurface {
  if ((AGENT_SURFACES as readonly string[]).includes(value)) return value as AgentSurface;
  throw new Error(`${key} must be one of ${AGENT_SURFACES.join(", ")}.`);
}

export function agentSurfaceField(record: Record<string, unknown>, key: string, fallback: AgentSurface): AgentSurface {
  const value = stringField(record, key);
  return value === undefined ? fallback : agentSurfaceValue(value, key);
}

export function agentSurfaceArrayField(record: Record<string, unknown>, key: string): AgentSurface[] | undefined {
  const values = stringArrayField(record, key);
  return values?.map((value) => agentSurfaceValue(value, key));
}

export function enumField<T extends string>(record: Record<string, unknown>, key: string, allowed: readonly T[], fallback: T): T {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${key} must be one of: ${allowed.join(", ")}.`);
}

const resourceVersionOperations: ResourceVersionOperation[] = ["create", "update", "deprecate", "archive", "restore", "delete"];

export function resourceVersionOperationField(record: Record<string, unknown>, key: string): ResourceVersionOperation {
  return enumField(record, key, resourceVersionOperations, "update");
}

export function resourceKindField(record: Record<string, unknown>, key: string, toolName: string) {
  const value = requireStringField(record, key, toolName);
  if (!isVersionedResourceKind(value)) {
    throw new Error(`${key} must be a supported versioned resource kind.`);
  }
  return value;
}
