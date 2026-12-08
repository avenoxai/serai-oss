import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasGovernancePrivilege, resolveActorAccess } from "../src/access.js";
import { createDemoDataset } from "../src/fixtures.js";
import { applyGraphMutation, GraphMutationAccessError } from "../src/graph-mutations.js";
import { InMemoryHubStore } from "../src/store.js";
import type { GraphMutationInput, GraphMutationType, VersionedResourceKind, WarRoomEventType } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-06-27T12:00:00.000Z";
const scope = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

/**
 * The demo approval (`approval_github_push`) carries a request lifetime that ended on 2026-05-19,
 * and a lapsed pending approval can no longer be GRANTED (B-C3-LAPSED-APPROVAL-DECISION). The tests
 * that use it are about the decision itself, so they decide it while its request is still live.
 */
function freshStore() {
  const dataset = createDemoDataset();
  for (const approval of dataset.approvals) {
    if (approval.status === "pending" && approval.expiresAt) approval.expiresAt = "2099-01-01T00:00:00.000Z";
  }
  return new InMemoryHubStore(dataset);
}

function input(mutationType: GraphMutationType, params: Record<string, unknown>): GraphMutationInput {
  return { ...scope, mutationType, params, now: NOW };
}

function goalParams(store: InMemoryHubStore, linked = false) {
  const { profile } = store.createGoalProfile({
    ...scope, dataset: store.snapshot(), name: "Dispatch goal", anchors: ["original"], status: "active"
  });
  const params = { goalId: profile.id, resourceKind: "memory", resourceId: "memory_no_agent" };
  if (linked) store.linkResourceToGoal({ ...scope, dataset: store.snapshot(), ...params });
  return params;
}

function extensionParams(store: InMemoryHubStore, activated = false) {
  const install = store.installExtension({ ...scope, dataset: store.snapshot(), catalogEntryId: "ext_cat_hub_native" }).resource!;
  if (!activated) return { installId: install.id, toolSlug: "diagnostics", allowedSurfaces: ["web", "cli", "mcp"] };
  const binding = store.bindExtensionToolToProject({
    ...scope, dataset: store.snapshot(), installId: install.id, toolSlug: "diagnostics", allowedSurfaces: ["web", "cli", "mcp"]
  }).resource!.binding;
  return { bindingId: binding.id, sessionId: "dispatch_session", surface: "web" };
}

function promotionParams(store: InMemoryHubStore) {
  store.snapshot().resourceMarkings.push({
    id: "dispatch_marking", workspaceId: WS, resourceKind: "memory", resourceId: "memory_no_agent",
    audience: "seat-private", seatOwnerId: "user_avenox", createdBy: ACTOR, createdAt: NOW, updatedAt: NOW
  });
  return { resourceKind: "memory", resourceId: "memory_no_agent", toAudience: "workspace-shared" };
}

const skillParams = { name: "Dispatch orchard workflow", description: "Harvest orchard inventories.", triggerReason: "Repeated harvest checks." };
const mcpParams = { name: "Dispatch MCP", transport: "stdio" };
const seatParams = { seatProfileId: "seat_avenox", boundBy: "user_avenox", sessionId: "dispatch_session" };
const revokeParams = { registrationId: "reg_codex_for_avenox", revokedBy: "user_avenox", reason: "Session closed." };

// Every dispatch arm is exercised through the public envelope with real store methods.
// Keep the expected mappings independent of the implementation's handler table.
const mappings: Array<{
  type: GraphMutationType;
  kind: VersionedResourceKind;
  event: WarRoomEventType;
  params: (store: InMemoryHubStore) => Record<string, unknown>;
}> = [
  { type: "register_mcp_connection", kind: "mcp-connection", event: "workflow_state_changed", params: () => mcpParams },
  { type: "enable_connector", kind: "integration", event: "workflow_state_changed", params: () => ({ provider: "composio", appSlug: "linear", displayName: "Linear", toolSlugs: ["create_issue"] }) },
  { type: "install_extension", kind: "extension-install", event: "workflow_state_changed", params: () => ({ catalogEntryId: "ext_cat_hub_native" }) },
  { type: "bind_extension_tool", kind: "project-tool-binding", event: "workflow_state_changed", params: (store) => extensionParams(store) },
  { type: "activate_session_extension", kind: "session-extension-activation", event: "workflow_state_changed", params: (store) => extensionParams(store, true) },
  { type: "register_context_source", kind: "context-source", event: "workflow_state_changed", params: () => ({ name: "Dispatch source" }) },
  { type: "add_skill", kind: "skill", event: "workflow_state_changed", params: () => skillParams },
  { type: "bind_agent_to_seat", kind: "agent-registration", event: "agent_presence_changed", params: () => seatParams },
  { type: "revoke_agent_registration", kind: "agent-registration", event: "agent_presence_changed", params: () => revokeParams },
  { type: "request_approval", kind: "workflow-state", event: "approval_requested", params: () => ({ surface: "web", toolName: "github.push_branch", riskLevel: "write", reason: "ship", input: {} }) },
  { type: "decide_approval", kind: "workflow-state", event: "approval_decided", params: () => ({ approvalId: "approval_github_push", decision: "approved", ownerOverride: true }) },
  { type: "upsert_policy_rule", kind: "workflow-state", event: "workflow_state_changed", params: () => ({ name: "Dispatch policy", policyText: "permit(principal, action, resource);" }) },
  { type: "grant_resource_share", kind: "workflow-state", event: "workflow_state_changed", params: () => ({ resourceKind: "memory", resourceId: "memory_no_agent", granteeWorkspaceId: "ws_partner", permission: "use" }) },
  { type: "promote_resource", kind: "workflow-state", event: "workflow_state_changed", params: promotionParams },
  { type: "create_goal", kind: "goal-profile", event: "workflow_state_changed", params: () => ({ name: "Dispatch goal", anchors: ["orchard"] }) },
  { type: "update_goal", kind: "goal-profile", event: "workflow_state_changed", params: (store) => ({ ...goalParams(store), name: "Updated dispatch goal", anchors: ["new"] }) },
  { type: "link_resource_to_goal", kind: "goal-resource-link", event: "workflow_state_changed", params: (store) => goalParams(store) },
  { type: "unlink_resource_from_goal", kind: "goal-resource-link", event: "workflow_state_changed", params: (store) => goalParams(store, true) },
  { type: "advance_setup_step", kind: "workspace-setup-step", event: "workflow_state_changed", params: () => ({ stepKey: "connect_agent" }) },
  { type: "save_layout", kind: "workflow-state", event: "workflow_state_changed", params: () => ({ positions: {} }) },
  { type: "enqueue_task", kind: "workflow-task", event: "workflow_state_changed", params: () => ({ brief: "Draft the orchard harvest plan." }) },
  { type: "start_run", kind: "workflow-state", event: "workflow_state_changed", params: () => ({ brief: "Draft the orchard harvest plan." }) }
];

describe("applyGraphMutation dispatch mappings", () => {
  it.each([
    { name: "array", value: ["add_skill"] },
    { name: "coercing object", value: { toString: () => "add_skill" } },
    { name: "boxed string", value: Object("add_skill") }
  ])("rejects a $name that coerces to a valid type before writes", ({ value }) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    expect(() => applyGraphMutation(store, input(value as unknown as GraphMutationType, skillParams)))
      .toThrow(/^Unsupported graph mutation type: add_skill$/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["", "toString", "__proto__", "missing_mutation"])("rejects unsupported type %j before writes", (type) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    expect(() => applyGraphMutation(store, input(type as GraphMutationType, {})))
      .toThrow(new RegExp(`^Unsupported graph mutation type: ${type}$`));
    expect(store.snapshot()).toEqual(before);
  });

  it.each(mappings)("$type preserves its resource kind and event type", ({ type, kind, event, params }) => {
    const store = freshStore();
    const result = applyGraphMutation(store, input(type, params(store)));
    expect(result.applied).toBe(true);
    expect(result.decisionReason).toBeUndefined();
    expect(result.resourceKind).toBe(kind);
    expect(result.version?.resourceKind).toBe(kind);
    expect(result.warRoomEvent?.eventType).toBe(event);
    expect(result.version?.sourceReceiptIds).toEqual([result.receipt.id]);
    expect(result.warRoomEvent?.receiptId).toBe(result.receipt.id);
  });
});

const readonlyOutcomes: Record<GraphMutationType, "blocked" | "applied" | RegExp> = {
  register_mcp_connection: "blocked",
  enable_connector: "blocked",
  install_extension: "blocked",
  bind_extension_tool: "blocked",
  activate_session_extension: "blocked",
  register_context_source: "blocked",
  add_skill: "blocked",
  bind_agent_to_seat: /^Binding agents to seats requires a write-capable agent identity\.$/,
  revoke_agent_registration: /^Revoking agent registrations requires a write-capable agent identity\.$/,
  request_approval: "applied",
  decide_approval: /^Role viewer may not perform decide_approval\.$/,
  upsert_policy_rule: /^Role viewer may not perform upsert_policy_rule\.$/,
  grant_resource_share: /^Granting a resource share requires a write-capable agent identity\.$/,
  promote_resource: "blocked",
  create_goal: /^Role viewer may not perform create_goal\.$/,
  update_goal: /^Role viewer may not perform update_goal\.$/,
  link_resource_to_goal: /^Role viewer may not perform link_resource_to_goal\.$/,
  unlink_resource_from_goal: /^Role viewer may not perform unlink_resource_from_goal\.$/,
  advance_setup_step: "applied",
  save_layout: "applied",
  enqueue_task: /^Role viewer may not perform enqueue_task\.$/,
  start_run: /^Role viewer may not perform start_run\.$/
};

describe("applyGraphMutation per-type authorization", () => {
  it.each(mappings)("$type preserves its viewer-seat failure mode", ({ type, kind, params }) => {
    const store = freshStore();
    const mutation = { ...input(type, params(store)), actorId: "agent_readonly" };
    const before = structuredClone(store.snapshot());
    const expected = readonlyOutcomes[type];
    if (expected instanceof RegExp) {
      expect(() => applyGraphMutation(store, mutation)).toThrow(expected);
      expect(store.snapshot()).toEqual(before);
    } else {
      const result = applyGraphMutation(store, mutation);
      expect(result.applied).toBe(expected === "applied");
      expect(result.resourceKind).toBe(kind);
      if (expected === "blocked") {
        expect(result.receipt.status).toBe("blocked");
        expect(result.decisionReason).toEqual(expect.any(String));
        expect(result.version).toBeUndefined();
        expect(result.warRoomEvent).toBeUndefined();
        expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
        expect(store.snapshot().warRoomEvents).toEqual(before.warRoomEvents);
      } else {
        expect(result.decisionReason).toBeUndefined();
        expect(result.version?.sourceReceiptIds).toEqual([result.receipt.id]);
        expect(result.warRoomEvent?.receiptId).toBe(result.receipt.id);
      }
    }
  });
});

const goalKeys = ["id", "workspaceId", "projectId", "scope", "ownerId", "name", "description", "anchors", "sourceWeightOverrides", "toolBoosts", "skillBoosts", "status", "sourceReceiptIds", "metadata", "createdAt", "updatedAt"];
const linkKeys = ["id", "workspaceId", "projectId", "scope", "goalId", "resourceKind", "resourceId", "boost", "status", "source", "createdBy", "sourceReceiptIds", "metadata", "createdAt", "updatedAt"];
const pins = [
  { type: "register_mcp_connection", name: "Dispatch MCP", keys: ["name", "transport", "enabled"], title: "Registered MCP connection Dispatch MCP", tool: "hub_register_mcp_connection", snapshot: { name: "Dispatch MCP", transport: "stdio", enabled: true } },
  { type: "bind_agent_to_seat", name: undefined, keys: ["actorId", "seatProfileId", "status"], title: "Bound agent to seat", tool: "hub_bind_agent_to_seat", snapshot: { actorId: ACTOR, seatProfileId: "seat_avenox", status: "active" } },
  { type: "revoke_agent_registration", name: "registration reg_codex_for_avenox", keys: ["status", "revokedAt"], title: "Revoked agent registration", tool: "hub_revoke_agent_registration", snapshot: { status: "revoked", revokedAt: NOW } },
  { type: "update_goal", name: "Updated dispatch goal", keys: goalKeys, title: "Updated goal Updated dispatch goal", tool: "hub_update_goal", snapshot: { name: "Updated dispatch goal", anchors: ["original", "new"], status: "active" } },
  { type: "link_resource_to_goal", name: "memory:memory_no_agent", keys: linkKeys, title: "Linked memory to goal", tool: "hub_link_resource_to_goal", snapshot: { resourceKind: "memory", resourceId: "memory_no_agent", status: "active", source: "agent" } },
  { type: "unlink_resource_from_goal", name: "memory:memory_no_agent", keys: linkKeys, title: "Unlinked memory from goal", tool: "hub_unlink_resource_from_goal", snapshot: { resourceKind: "memory", resourceId: "memory_no_agent", status: "archived", source: "agent" } },
  { type: "add_skill", name: skillParams.name, keys: ["name", "status", "origin"], title: `Added skill ${skillParams.name}`, tool: "hub_add_skill", snapshot: { name: skillParams.name, status: "candidate", origin: "agent" } }
] satisfies Array<{ type: GraphMutationType; name: string | undefined; keys: string[]; title: string; tool: string; snapshot: Record<string, unknown> }>;

describe("applyGraphMutation under-tested outcomes", () => {
  it.each(pins)("$type pins its receipt, version snapshot and war-room title", (pin) => {
    const store = freshStore();
    const mapping = mappings.find((item) => item.type === pin.type)!;
    const params = mapping.params(store);
    const before = store.snapshot();
    const counts = [before.receipts.length, before.resourceVersions.length, before.warRoomEvents.length];
    const result = applyGraphMutation(store, input(pin.type, params));
    expect(result).toMatchObject({ applied: true, idempotent: false, resourceKind: mapping.kind });
    expect(result.decisionReason).toBeUndefined();
    expect(result.receipt).toMatchObject({ toolName: pin.tool, status: "planned", ...scope });
    expect(result.version).toMatchObject({ resourceName: pin.name ?? `registration ${result.resourceId}`, snapshot: pin.snapshot });
    expect(Object.keys(result.version!.snapshot).sort()).toEqual([...pin.keys].sort());
    expect(result.warRoomEvent).toMatchObject({ eventType: mapping.event, safeTitle: pin.title, receiptId: result.receipt.id });
    const after = store.snapshot();
    expect([after.receipts.length, after.resourceVersions.length, after.warRoomEvents.length]).toEqual(counts.map((count) => count + 1));
  });

  it.each([
    { type: "register_mcp_connection", params: mcpParams, kind: "mcp-connection", tool: "hub_register_mcp_connection", reason: "Registering MCP connections requires an admin-capable agent identity." },
    { type: "add_skill", params: skillParams, kind: "skill", tool: "hub_add_skill", reason: "Adding skills requires an editor-capable agent identity." }
  ] as const)("$type denies with a blocked receipt and no version/event", ({ type, params, kind, tool, reason }) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    const result = applyGraphMutation(store, { ...input(type, params), actorId: "agent_readonly", target: { id: "denied_target" } });
    expect(result).toMatchObject({ applied: false, idempotent: false, decisionReason: reason, resourceKind: kind, resourceId: "denied_target" });
    expect(result.receipt).toMatchObject({ toolName: tool, status: "blocked", actorId: "agent_readonly" });
    expect(result.version).toBeUndefined();
    expect(result.warRoomEvent).toBeUndefined();
    expect(store.snapshot()).toEqual({ ...before, receipts: [...before.receipts, result.receipt] });
  });

  it.each([
    { type: "bind_agent_to_seat", message: /^Binding agents to seats requires a write-capable agent identity\.$/ },
    { type: "revoke_agent_registration", message: /^Revoking agent registrations requires a write-capable agent identity\.$/ },
    { type: "update_goal", message: /^Role viewer may not perform update_goal\.$/ },
    { type: "link_resource_to_goal", message: /^Role viewer may not perform link_resource_to_goal\.$/ },
    { type: "unlink_resource_from_goal", message: /^Role viewer may not perform unlink_resource_from_goal\.$/ }
  ] satisfies Array<{ type: GraphMutationType; message: RegExp }>)("$type throws on denial before any write", ({ type, message }) => {
    const store = freshStore();
    const params = mappings.find((item) => item.type === type)!.params(store);
    const before = structuredClone(store.snapshot());
    expect(() => applyGraphMutation(store, { ...input(type, params), actorId: "agent_readonly" })).toThrow(message);
    expect(store.snapshot()).toEqual(before);
  });
});

describe("applyGraphMutation reserved params", () => {
  const smuggled = { dataset: {}, workspaceId: "ws_other", projectId: "proj_other", actorId: "agent_readonly", allowOversizedBundle: true };

  it("strips reserved params for a decision-gated store call", () => {
    const store = freshStore();
    const observed = vi.spyOn(store, "addAgentSkill"); // call through to the real store
    const result = applyGraphMutation(store, input("add_skill", { ...skillParams, ...smuggled }));
    expect(result.applied).toBe(true);
    const arg = observed.mock.calls[0]![0];
    expect(arg).toMatchObject(scope);
    expect(arg.dataset).toBe(store.snapshot());
    expect(arg).not.toHaveProperty("allowOversizedBundle");
    expect(result.receipt.actorId).toBe(ACTOR);
  });

  it("strips reserved params for a direct store call", () => {
    const store = freshStore();
    const observed = vi.spyOn(store, "bindAgentToSeat");
    const result = applyGraphMutation(store, input("bind_agent_to_seat", { ...seatParams, ...smuggled }));
    expect(result.applied).toBe(true);
    const arg = observed.mock.calls[0]![0];
    expect(arg).toMatchObject(scope);
    expect(arg.dataset).toBe(store.snapshot());
    expect(arg).not.toHaveProperty("allowOversizedBundle");
    expect(result.version?.snapshot.actorId).toBe(ACTOR);
  });
});

describe("applyGraphMutation write-seat failure modes", () => {
  it("register_context_source writes a blocked receipt even when its payload is empty", () => {
    const store = freshStore();
    const result = applyGraphMutation(store, { ...input("register_context_source", {}), actorId: "agent_readonly" });
    expect(result).toMatchObject({ applied: false, decisionReason: "Registering context sources requires an editor-capable agent identity." });
    expect(result.receipt).toMatchObject({ toolName: "hub_register_context_source", status: "blocked" });
    expect(result.version).toBeUndefined();
    expect(result.warRoomEvent).toBeUndefined();
  });

  it.each(["enqueue_task", "start_run"] as const)("%s checks the seat before validating the brief", (type) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    const invoke = () => applyGraphMutation(store, { ...input(type, { brief: "" }), actorId: "agent_readonly" });
    expect(invoke).toThrow(GraphMutationAccessError);
    expect(invoke).toThrow(new RegExp(`^Role viewer may not perform ${type}\\.$`));
    expect(store.snapshot()).toEqual(before);
  });
});

const seatPins = [
  { type: "enqueue_task", editor: "allow", operator: "throw", params: { brief: "Draft the orchard harvest plan." }, reason: undefined },
  { type: "start_run", editor: "allow", operator: "throw", params: { brief: "Draft the orchard harvest plan." }, reason: undefined },
  { type: "register_context_source", editor: "allow", operator: "blocked", params: { name: "Dispatch source" }, reason: "Registering context sources requires an editor-capable agent identity." },
  { type: "add_skill", editor: "allow", operator: "blocked", params: skillParams, reason: "Adding skills requires an editor-capable agent identity." },
  { type: "register_mcp_connection", editor: "blocked", operator: "blocked", params: mcpParams, reason: "Registering MCP connections requires an admin-capable agent identity." },
  { type: "enable_connector", editor: "blocked", operator: "blocked", params: { provider: "composio", appSlug: "linear", displayName: "Linear", toolSlugs: ["create_issue"] }, reason: "Enabling connectors requires an admin-capable agent identity." }
] satisfies Array<{ type: GraphMutationType; editor: "allow" | "blocked"; operator: "throw" | "blocked"; params: Record<string, unknown>; reason: string | undefined }>;

describe("applyGraphMutation editor and operator seats", () => {
  it.each(seatPins.flatMap((pin) => (["editor", "operator"] as const).map((role) => ({ ...pin, role, outcome: pin[role] }))))
    ("$type preserves the $role seat outcome ($outcome)", ({ type, role, outcome, params, reason }) => {
      const store = freshStore();
      const actorId = `agent_${role}`;
      const ownerId = role === "editor" ? "user_ayse" : "user_dispatch_operator";
      if (role === "operator") {
        store.snapshot().members.push({ id: "member_dispatch_operator", workspaceId: WS, userId: ownerId, role, status: "active", createdAt: NOW });
      }
      store.snapshot().actors.push({
        id: actorId, workspaceId: WS, projectId: PROJECT, ownerId, surface: "cli", label: `${role} Agent`, displayName: `${role} Agent`,
        runtimeFamily: "generic-agent", connectionMode: "cli", capabilities: ["context-read", "tool-routing", "receipt-write"]
      });
      const access = resolveActorAccess(store.snapshot(), WS, actorId);
      expect(access.role).toBe(role);
      expect(hasGovernancePrivilege(access.role)).toBe(false);
      expect(access.permissions.includes("write")).toBe(role === "editor");
      const before = structuredClone(store.snapshot());
      const invoke = () => applyGraphMutation(store, { ...input(type, params), actorId });

      if (outcome === "throw") {
        expect(invoke).toThrow(GraphMutationAccessError);
        expect(invoke).toThrow(new RegExp(`^Role ${role} may not perform ${type}\\.$`));
        expect(store.snapshot()).toEqual(before);
      } else {
        const result = invoke();
        expect(result.applied).toBe(outcome === "allow");
        expect(result.decisionReason).toBe(outcome === "allow" ? undefined : reason);
        if (outcome === "allow") {
          expect(result.version?.sourceReceiptIds).toEqual([result.receipt.id]);
          expect(result.warRoomEvent?.receiptId).toBe(result.receipt.id);
        } else {
          expect(result.receipt.status).toBe("blocked");
          expect(result.version).toBeUndefined();
          expect(result.warRoomEvent).toBeUndefined();
          expect(store.snapshot()).toEqual({ ...before, receipts: [...before.receipts, result.receipt] });
        }
      }
    });
});
