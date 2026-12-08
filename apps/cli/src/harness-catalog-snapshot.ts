import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  compactToolLookupName,
  toolNameAliases,
  type RiskLevel,
  type ToolCatalogEntry
} from "@serai/core/hook";

export const HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION = 2 as const;
export const HARNESS_CATALOG_SNAPSHOT_FILE_NAME = "tool-catalog-snapshot.json";
export const DEFAULT_HARNESS_CATALOG_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1_000;

export interface HarnessCatalogSnapshotTool {
  toolId: string;
  canonicalName: string;
  providerToolSlug?: string;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  external: boolean;
  destructive: boolean;
  aliases: string[];
}

export interface HarnessCatalogSnapshot {
  schemaVersion: typeof HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION;
  workspaceId: string;
  projectId?: string;
  writtenAt: string;
  tools: HarnessCatalogSnapshotTool[];
}

export type HarnessCatalogSnapshotRead =
  | { status: "hit"; snapshot: HarnessCatalogSnapshot; ageMs: number }
  | { status: "expired"; ageMs: number }
  | { status: "scope-mismatch" }
  | { status: "invalid" }
  | { status: "miss" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return value === "read" || value === "write" || value === "external" || value === "destructive";
}

function parseSnapshotTool(value: unknown): HarnessCatalogSnapshotTool | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.toolId !== "string" || !value.toolId.trim()) return undefined;
  if (typeof value.canonicalName !== "string" || !value.canonicalName.trim()) return undefined;
  if (value.providerToolSlug !== undefined && (typeof value.providerToolSlug !== "string" || !value.providerToolSlug.trim())) return undefined;
  if (!isRiskLevel(value.riskLevel)) return undefined;
  if (typeof value.requiresApproval !== "boolean") return undefined;
  if (typeof value.external !== "boolean" || typeof value.destructive !== "boolean") return undefined;
  if (!Array.isArray(value.aliases) || value.aliases.some((alias) => typeof alias !== "string" || !alias.trim())) return undefined;
  if (value.destructive !== (value.riskLevel === "destructive")) return undefined;
  if (value.external !== (value.riskLevel === "external" || value.riskLevel === "destructive")) return undefined;
  return {
    toolId: value.toolId,
    canonicalName: value.canonicalName,
    ...(typeof value.providerToolSlug === "string" ? { providerToolSlug: value.providerToolSlug } : {}),
    riskLevel: value.riskLevel,
    requiresApproval: value.requiresApproval,
    external: value.external,
    destructive: value.destructive,
    aliases: [...new Set([value.canonicalName, ...value.aliases])]
  };
}

function parseSnapshot(value: unknown): HarnessCatalogSnapshot | undefined {
  if (!isRecord(value) || value.schemaVersion !== HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION) return undefined;
  if (typeof value.workspaceId !== "string" || !value.workspaceId.trim()) return undefined;
  if (value.projectId !== undefined && typeof value.projectId !== "string") return undefined;
  if (typeof value.writtenAt !== "string" || !Number.isFinite(Date.parse(value.writtenAt))) return undefined;
  if (!Array.isArray(value.tools)) return undefined;
  const tools = value.tools.map(parseSnapshotTool);
  if (tools.some((tool) => !tool)) return undefined;
  return {
    schemaVersion: HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION,
    workspaceId: value.workspaceId,
    ...(value.projectId ? { projectId: value.projectId } : {}),
    writtenAt: value.writtenAt,
    tools: tools as HarnessCatalogSnapshotTool[]
  };
}

export function harnessCatalogSnapshotPath(cacheDir: string): string {
  return join(cacheDir, "harness", HARNESS_CATALOG_SNAPSHOT_FILE_NAME);
}

export function writeHarnessCatalogSnapshot(
  cacheDir: string,
  input: {
    workspaceId: string;
    projectId?: string;
    tools: readonly ToolCatalogEntry[];
    now?: Date;
  }
): HarnessCatalogSnapshot {
  const snapshot: HarnessCatalogSnapshot = {
    schemaVersion: HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    writtenAt: (input.now ?? new Date()).toISOString(),
    // Preserve the live catalog's scope-filtered order. resolveToolForScope uses
    // that order as the final alias-collision tiebreak, so sorting this projection
    // would let offline classification choose a different risk class.
    tools: input.tools.map((tool): HarnessCatalogSnapshotTool => ({
      toolId: tool.id,
      canonicalName: tool.name,
      ...(tool.providerToolSlug ? { providerToolSlug: tool.providerToolSlug } : {}),
      riskLevel: tool.riskLevel,
      requiresApproval: tool.requiresApproval || tool.riskLevel !== "read",
      external: tool.riskLevel === "external" || tool.riskLevel === "destructive",
      destructive: tool.riskLevel === "destructive",
      aliases: toolNameAliases(tool)
    }))
  };
  const path = harnessCatalogSnapshotPath(cacheDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(snapshot)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tempPath, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file is absent when creation failed before the write boundary.
    }
    throw error;
  }
  return snapshot;
}

export function readHarnessCatalogSnapshot(
  cacheDir: string,
  expectedScope: { workspaceId: string; projectId?: string },
  options: { now?: Date; ttlMs?: number } = {}
): HarnessCatalogSnapshotRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(harnessCatalogSnapshotPath(cacheDir), "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "miss" } : { status: "invalid" };
  }
  const snapshot = parseSnapshot(parsed);
  if (!snapshot) return { status: "invalid" };
  if (snapshot.workspaceId !== expectedScope.workspaceId || snapshot.projectId !== expectedScope.projectId) {
    return { status: "scope-mismatch" };
  }
  const nowMs = (options.now ?? new Date()).getTime();
  const writtenAtMs = Date.parse(snapshot.writtenAt);
  const ageMs = Math.max(0, nowMs - writtenAtMs);
  const ttlMs = options.ttlMs ?? DEFAULT_HARNESS_CATALOG_SNAPSHOT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < 0) return { status: "invalid" };
  if (writtenAtMs > nowMs + 5 * 60_000) return { status: "invalid" };
  if (ageMs > ttlMs) return { status: "expired", ageMs };
  return { status: "hit", snapshot, ageMs };
}

export function findHarnessCatalogSnapshotTool(
  snapshot: HarnessCatalogSnapshot,
  toolName: string
): HarnessCatalogSnapshotTool | undefined {
  const lookup = compactToolLookupName(toolName);
  if (!lookup) return undefined;
  // Match the live resolver's exact name/provider/id pass before compacted
  // alias fallback, then retain snapshot order as the collision tiebreak.
  const exact = snapshot.tools.find((tool) =>
    tool.canonicalName === toolName || tool.providerToolSlug === toolName || tool.toolId === toolName
  );
  if (exact) return exact;
  return snapshot.tools.find((tool) =>
    tool.aliases.some((alias) => compactToolLookupName(alias) === lookup)
  );
}

export function formatHarnessCatalogSnapshotAge(ageMs: number): string {
  if (ageMs < 1_000) return "<1s";
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)}s`;
  if (ageMs < 60 * 60_000) return `${Math.floor(ageMs / 60_000)}m`;
  return `${Math.floor(ageMs / (60 * 60_000))}h`;
}
