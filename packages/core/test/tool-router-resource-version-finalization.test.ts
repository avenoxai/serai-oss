import { describe, expect, it } from "vitest";
import { sha256 } from "../src/receipt.js";
import {
  acquireResourceVersionFinalizationLock,
  appendFinalizedResourceVersion,
  isNativeResourceVersionInvocation,
  outputWithFinalResourceVersionReceipt,
  outputWithFinalizedResourceVersion
} from "../src/tool-router/resource-version-finalization.js";
import type {
  HubDataset,
  ResourceVersionRecord,
  ToolCatalogEntry
} from "../src/index.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const RESOURCE_ID = "memory_projection";
const RECEIPT_ID = "receipt_final";

function version(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
  return {
    id: "version_candidate",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    resourceKind: "memory",
    resourceId: RESOURCE_ID,
    resourceName: "Projection memory",
    version: 1,
    operation: "update",
    status: "active",
    sourceReceiptIds: ["receipt_old"],
    contentHash: "old_hash",
    snapshot: { subject: "Projection memory", body: "current" },
    changeSummary: "Update projection memory.",
    createdAt: "2026-07-05T02:25:00.000Z",
    ...overrides
  };
}

function nativeTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  return {
    id: "tool_record_resource_version",
    workspaceId: WORKSPACE_ID,
    scope: "global",
    provider: "native",
    name: "hub.record_resource_version",
    displayName: "Record resource version",
    description: "Record resource version.",
    riskLevel: "write",
    active: true,
    createdAt: "2026-07-05T02:25:00.000Z",
    ...overrides
  } as ToolCatalogEntry;
}

function storeWithVersions(resourceVersions: ResourceVersionRecord[] = []) {
  const appended: ResourceVersionRecord[] = [];
  const store = {
    snapshot: () => ({ resourceVersions }) as HubDataset,
    appendResourceVersion: (record: ResourceVersionRecord) => {
      appended.push(record);
      return record;
    }
  } as unknown as ToolInvocationInput["store"];
  return { store, appended };
}

function invocation(resourceVersions: ResourceVersionRecord[] = []): ToolInvocationInput & { appended: ResourceVersionRecord[] } {
  const { store, appended } = storeWithVersions(resourceVersions);
  return {
    store,
    appended,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "agent_codex",
    surface: "codex",
    toolName: "hub.record_resource_version"
  } as ToolInvocationInput & { appended: ResourceVersionRecord[] };
}

describe("tool-router resource-version finalization helpers", () => {
  it("recognizes only the native record-resource-version tool", () => {
    expect(isNativeResourceVersionInvocation(nativeTool())).toBe(true);
    expect(isNativeResourceVersionInvocation(nativeTool({ provider: "composio" }))).toBe(false);
    expect(isNativeResourceVersionInvocation(nativeTool({ name: "hub.get_context" }))).toBe(false);
  });

  it("adds the final receipt id to valid version outputs and leaves invalid outputs unchanged", () => {
    const invalid = { ok: true };
    expect(outputWithFinalResourceVersionReceipt(invalid, RECEIPT_ID)).toBe(invalid);
    expect(outputWithFinalResourceVersionReceipt({ version: { id: "missing_required_fields" } }, RECEIPT_ID)).toEqual({
      version: { id: "missing_required_fields" }
    });

    expect(outputWithFinalResourceVersionReceipt({ version: version({ sourceReceiptIds: [RECEIPT_ID, "receipt_old"] }) }, RECEIPT_ID)).toEqual({
      version: expect.objectContaining({
        sourceReceiptIds: [RECEIPT_ID, "receipt_old"]
      })
    });
  });

  it("finalizes version number, parent linkage, receipt ids, scope, and content hashes", () => {
    const parent = version({
      id: "version_parent",
      version: 3,
      contentHash: "parent_hash",
      previousContentHash: "grandparent_hash",
      createdAt: "2026-07-05T02:20:00.000Z"
    });
    const input = invocation([parent]);
    const candidate = version({
      workspaceId: "foreign_ws",
      projectId: undefined,
      scope: "global",
      version: 99,
      sourceReceiptIds: ["receipt_old", RECEIPT_ID],
      snapshot: { subject: "Projection memory", body: "new" }
    });

    const output = outputWithFinalizedResourceVersion(input, { version: candidate, extra: true }, RECEIPT_ID) as {
      version: ResourceVersionRecord;
      extra: boolean;
    };

    expect(output.extra).toBe(true);
    expect(output.version).toMatchObject({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      version: 4,
      parentVersionId: "version_parent",
      previousContentHash: "parent_hash",
      sourceReceiptIds: [RECEIPT_ID, "receipt_old"]
    });
    expect(output.version.contentHash).toBe(sha256({
      resourceKind: "memory",
      resourceId: RESOURCE_ID,
      resourceName: "Projection memory",
      snapshot: { subject: "Projection memory", body: "new" }
    }));
  });

  it("appends only native finalized resource-version outputs", () => {
    const input = invocation();
    const finalized = outputWithFinalizedResourceVersion(input, { version: version() }, RECEIPT_ID);

    appendFinalizedResourceVersion(input, nativeTool({ name: "hub.get_context" }), finalized);
    appendFinalizedResourceVersion(input, nativeTool(), { ok: true });
    expect(input.appended).toEqual([]);

    appendFinalizedResourceVersion(input, nativeTool(), finalized);
    expect(input.appended).toHaveLength(1);
    expect(input.appended[0]).toMatchObject({
      resourceKind: "memory",
      resourceId: RESOURCE_ID,
      sourceReceiptIds: [RECEIPT_ID, "receipt_old"]
    });
  });

  it("serializes finalization locks per scoped resource", async () => {
    const input = invocation();
    const output = { version: version() };
    const firstRelease = await acquireResourceVersionFinalizationLock(input, nativeTool(), output);
    expect(firstRelease).toBeTypeOf("function");

    let secondAcquired = false;
    const second = acquireResourceVersionFinalizationLock(input, nativeTool(), output).then((release) => {
      secondAcquired = true;
      return release;
    });
    await Promise.resolve();
    expect(secondAcquired).toBe(false);

    firstRelease?.();
    const secondRelease = await second;
    expect(secondAcquired).toBe(true);
    secondRelease?.();
  });
});
