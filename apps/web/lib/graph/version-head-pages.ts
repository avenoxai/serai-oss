export type GraphVersionHeadAuthority = {
  status: "complete" | "partial";
  proof: "demo" | "rls-visible-set" | "partial";
  resourceScopeBindings: "demo" | "current-target-rls" | "partial";
  unprovenResourcesOmitted: boolean;
};

export type GraphVersionHeadContinuation = {
  status: "complete" | "incomplete" | "retryable";
  nextCursor?: string;
};

export type GraphVersionHeadPageEnvelope = {
  resourceVersionHeads: Record<string, string>;
  resourceVersionHeadsAuthority: GraphVersionHeadAuthority;
  resourceVersionHeadsContinuation: GraphVersionHeadContinuation;
};

const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_SOURCE}$`, "i");
const VERSION_HEAD_KEY = new RegExp(`^(memory|skill|tool|context-source|document|fact|integration|mcp-connection):${UUID_SOURCE}$`, "i");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGraphVersionHeadPageEnvelope(value: unknown): value is GraphVersionHeadPageEnvelope {
  if (!isRecord(value) || !isRecord(value.resourceVersionHeads) || !isRecord(value.resourceVersionHeadsAuthority)
      || !isRecord(value.resourceVersionHeadsContinuation)) return false;
  const heads = value.resourceVersionHeads;
  if (Object.keys(heads).length > 300) return false;
  if (!Object.entries(heads).every(([key, versionId]) => VERSION_HEAD_KEY.test(key) && typeof versionId === "string" && UUID.test(versionId))) {
    return false;
  }
  const authority = value.resourceVersionHeadsAuthority;
  const continuation = value.resourceVersionHeadsContinuation;
  if (!(["complete", "partial"] as unknown[]).includes(authority.status)
      || !(["demo", "rls-visible-set", "partial"] as unknown[]).includes(authority.proof)
      || !(["demo", "current-target-rls", "partial"] as unknown[]).includes(authority.resourceScopeBindings)
      || typeof authority.unprovenResourcesOmitted !== "boolean") return false;
  if (!(["complete", "incomplete", "retryable"] as unknown[]).includes(continuation.status)) return false;
  if (continuation.nextCursor !== undefined && (typeof continuation.nextCursor !== "string" || continuation.nextCursor.length < 16)) return false;
  if (continuation.status === "incomplete" && !continuation.nextCursor) return false;
  if (continuation.status === "complete" && (continuation.nextCursor || authority.status !== "complete")) return false;
  return true;
}

export class GraphVersionHeadMergeConflict extends Error {
  constructor(readonly key: string) {
    super("A version-head continuation conflicted with an earlier page.");
    this.name = "GraphVersionHeadMergeConflict";
  }
}

export function mergeGraphVersionHeads(
  target: Record<string, string>,
  page: Readonly<Record<string, string>>
): Record<string, string> {
  const merged = { ...target };
  for (const [key, versionId] of Object.entries(page)) {
    const prior = merged[key];
    if (prior !== undefined && prior !== versionId) throw new GraphVersionHeadMergeConflict(key);
    merged[key] = versionId;
  }
  return merged;
}
