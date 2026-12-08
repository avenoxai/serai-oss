import {
  defaultCedarPolicyEngine,
  type ResourceAudience,
  type ResourcePromotion,
  type ResourceShareGrant,
  type ShareableResourceKind,
  type SharePermission,
  type ToolCallReceipt
} from "@serai/core";
import { getRequestDbClient } from "../request-context";
import { withWebMutationAuth } from "../actor-auth";
import { flushRuntimeStore, loadRuntimeStore } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { withWebWrite } from "../web-effect";

// Touch the Cedar engine so its registration side effect is never tree-shaken out
// of the web bundle; promotions are policy-gated and need the default engine.
void defaultCedarPolicyEngine;

const shareableKinds: ShareableResourceKind[] = [
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
];
const audiences: ResourceAudience[] = ["seat-private", "seat-crew", "project-shared", "workspace-shared"];
const permissions: SharePermission[] = ["read", "use", "write", "raw-io"];

export function isShareableKind(value: string): value is ShareableResourceKind {
  return shareableKinds.includes(value as ShareableResourceKind);
}

export function isAudience(value: unknown): value is ResourceAudience {
  return typeof value === "string" && audiences.includes(value as ResourceAudience);
}

export function isSharePermission(value: unknown): value is SharePermission {
  return typeof value === "string" && permissions.includes(value as SharePermission);
}

// Build the runtime store and hydrate it from the durable backend before use, so
// these read-modify-write operations (promote/grant/revoke) see existing audience
// bindings, grants, and contributors instead of a stale demo seed. Mirrors the
// war-room DAO. In-memory demo backend has no refresh and stays stateless.
// Sections: the audience gate (markings, grants, crews) is governance; the share target's kind is
// request-driven and can live in knowledge (memories, skills, documents, facts, contextSources) or
// capabilities (tools, integrations, mcpConnections), so both hydrate too (+ kernel, always
// included). None of these paths append resource versions, so the version ledger can be skipped.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStore(scope, { sections: ["governance", "knowledge", "capabilities"] });
}

export type PromoteInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  resourceKind: ShareableResourceKind;
  resourceId: string;
  toAudience: ResourceAudience;
  crewId?: string;
  reason?: string;
  approvalId?: string;
};

export type ShareGrantInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  resourceKind: ShareableResourceKind;
  resourceId: string;
  granteeWorkspaceId: string;
  granteeOwnerId?: string;
  permission?: SharePermission;
  ttlMinutes?: number;
};

export type RevokeShareInput = {
  workspaceId?: string;
  actorId?: string;
  grantId: string;
  reason?: string;
};

export async function promoteResourceRecord(
  input: PromoteInput
): Promise<{ source: "demo" | "supabase"; promotion: ResourcePromotion; receipt: ToolCallReceipt }> {
  // R05: the auth wall is a typed effect now. withWebWrite runs requireWebScope, hydrates the
  // governance/knowledge/capabilities sections, forces the write-capability gate
  // (withWebMutationAuth), and flushes exactly once after a successful callback — so a promotion
  // (a service-role, RLS-bypassing write) structurally cannot reach store.promoteResource without
  // clearing the wall. The callback receives a branded WebWriteContext that only this path can mint.
  return withWebWrite(
    input,
    { sections: ["governance", "knowledge", "capabilities"] },
    ({ db, scope, store, auth }) => {
      const { workspaceId, projectId } = scope;
      const { promotion, receipt } = store.promoteResource({
        workspaceId,
        projectId,
        actorId: auth.actorId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        toAudience: input.toAudience,
        crewId: input.crewId,
        reason: input.reason,
        approvalId: input.approvalId
      });
      return {
        source: db.kind === "supabase" ? ("supabase" as const) : ("demo" as const),
        promotion,
        receipt
      };
    }
  );
}

export async function grantResourceShareRecord(
  input: ShareGrantInput
): Promise<{ source: "demo" | "supabase"; grant: ResourceShareGrant; receipt: ToolCallReceipt }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  // Granting a share is a service-role write; require a write-capable seat at the app layer.
  const { actorId } = await withWebMutationAuth(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });
  const { grant, receipt } = store.grantResourceShare({
    workspaceId,
    projectId,
    actorId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    granteeWorkspaceId: input.granteeWorkspaceId,
    granteeOwnerId: input.granteeOwnerId,
    permission: input.permission ?? "read",
    ttlMs: input.ttlMinutes === undefined ? undefined : input.ttlMinutes * 60 * 1000
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", grant, receipt };
}

export async function revokeResourceShareRecord(
  input: RevokeShareInput
): Promise<{ source: "demo" | "supabase"; grant: ResourceShareGrant; receipt: ToolCallReceipt }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, { workspaceId: input.workspaceId, projectId: null });
  const { workspaceId } = scope;
  const store = await loadStore({ workspaceId });
  // Revoking a share is a service-role write; require a write-capable seat at the app layer.
  const { actorId } = await withWebMutationAuth(db, store.snapshot(), {
    workspaceId,
    requestedActorId: input.actorId
  });
  const { grant, receipt } = store.revokeResourceShare({
    workspaceId,
    actorId,
    grantId: input.grantId,
    reason: input.reason
  });
  await flushRuntimeStore(store);
  return { source: db.kind === "supabase" ? "supabase" : "demo", grant, receipt };
}
