import type { ResourceVersionRecord, ToolCatalogEntry, UUID } from "../types.js";
import { sha256 } from "../receipt.js";
import { latestResourceVersions, listResourceVersions } from "../versioning.js";
import type { ToolInvocationInput } from "./types.js";

export function isNativeResourceVersionInvocation(tool: ToolCatalogEntry): boolean {
  return tool.provider === "native" && tool.name === "hub.record_resource_version";
}

function resourceVersionFromOutput(output: unknown): ResourceVersionRecord | undefined {
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined;
  const version = (output as { version?: unknown }).version;
  if (!version || typeof version !== "object" || Array.isArray(version)) return undefined;
  const record = version as Partial<ResourceVersionRecord>;
  return typeof record.id === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.resourceKind === "string" &&
    typeof record.resourceId === "string"
    ? record as ResourceVersionRecord
    : undefined;
}

const finalizationLocks = new Map<string, Promise<void>>();

function resourceVersionLockKey(input: ToolInvocationInput, version: ResourceVersionRecord): string {
  return [
    input.workspaceId,
    input.projectId ?? "",
    version.resourceKind,
    version.resourceId
  ].join("|");
}

export async function acquireResourceVersionFinalizationLock(
  input: ToolInvocationInput,
  tool: ToolCatalogEntry,
  output: unknown
): Promise<(() => void) | undefined> {
  if (!isNativeResourceVersionInvocation(tool)) return undefined;
  const version = resourceVersionFromOutput(output);
  if (!version) return undefined;
  const key = resourceVersionLockKey(input, version);
  const previous = finalizationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = previous.then(() => new Promise<void>((resolve) => {
    release = resolve;
  }));
  finalizationLocks.set(key, next);
  await previous;
  return () => {
    release();
    if (finalizationLocks.get(key) === next) finalizationLocks.delete(key);
  };
}

function finalizeResourceVersion(input: ToolInvocationInput, version: ResourceVersionRecord, receiptId: UUID): ResourceVersionRecord {
  const parent = latestResourceVersions(
    listResourceVersions(input.store.snapshot(), input.workspaceId, input.projectId, {
      resourceKind: version.resourceKind,
      resourceId: version.resourceId
    })
  )[0];
  const sourceReceiptIds = [...new Set([receiptId, ...(version.sourceReceiptIds ?? [])])];
  const contentHash = sha256({
    resourceKind: version.resourceKind,
    resourceId: version.resourceId,
    resourceName: version.resourceName,
    snapshot: version.snapshot
  });
  return {
    ...version,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    version: (parent?.version ?? 0) + 1,
    parentVersionId: parent?.id,
    sourceReceiptIds,
    contentHash,
    previousContentHash: parent?.contentHash
  };
}

export function outputWithFinalResourceVersionReceipt(output: unknown, receiptId: UUID): unknown {
  const version = resourceVersionFromOutput(output);
  if (!version) return output;
  const sourceReceiptIds = [...new Set([receiptId, ...(version.sourceReceiptIds ?? [])])];
  return {
    ...(output as Record<string, unknown>),
    version: {
      ...version,
      sourceReceiptIds
    }
  };
}

export function outputWithFinalizedResourceVersion(input: ToolInvocationInput, output: unknown, receiptId: UUID): unknown {
  const version = resourceVersionFromOutput(output);
  if (!version) return output;
  return {
    ...(output as Record<string, unknown>),
    version: finalizeResourceVersion(input, version, receiptId)
  };
}

export function appendFinalizedResourceVersion(input: ToolInvocationInput, tool: ToolCatalogEntry, output: unknown): void {
  if (!isNativeResourceVersionInvocation(tool)) return;
  const version = resourceVersionFromOutput(output);
  if (!version) return;
  input.store.appendResourceVersion(version);
}
