import type { InMemoryHubStore } from "../store.js";
import { decisionGatedOutcome, param, safeParams, storeInput, type GraphMutationHandler } from "./shared.js";

export const handleRegisterMcpConnection: GraphMutationHandler = (store, input, scope) => {
  const result = store.registerMcpConnection({ ...scope, ...safeParams(input) } as Parameters<InMemoryHubStore["registerMcpConnection"]>[0]);
  return decisionGatedOutcome(input, {
    result,
    resource: result.resource,
    kind: "mcp-connection",
    name: result.resource?.name ?? String(param(input, "name") ?? "MCP connection"),
    snapshot: { name: result.resource?.name, transport: result.resource?.transport, enabled: result.resource?.enabled },
    title: `Registered MCP connection ${result.resource?.name ?? ""}`
  });
};

export const handleEnableConnector: GraphMutationHandler = (store, input, scope) => {
  const result = store.enableConnector({ ...scope, ...safeParams(input) } as Parameters<InMemoryHubStore["enableConnector"]>[0]);
  const integration = result.resource?.integration;
  return decisionGatedOutcome(input, {
    result,
    resource: integration,
    kind: "integration",
    name: integration?.displayName ?? String(param(input, "displayName") ?? param(input, "appSlug") ?? "Connector"),
    snapshot: {
      appSlug: integration?.appSlug,
      provider: integration?.provider,
      status: integration?.status,
      importedToolCount: result.resource?.importedTools.length ?? 0
    },
    title: `Enabled connector ${integration?.displayName ?? integration?.appSlug ?? ""}`
  });
};

// Web-native extension install/bind/activate (PRD operator-activation-loop E2).
// These dispatch to the SAME core methods the CLI (apps/cli) and MCP
// (apps/mcp-server) already call — no re-implemented logic — so the receipt +
// readiness audit trail persists identically across surfaces (PRD §4 guardrail 2).
export const handleInstallExtension: GraphMutationHandler = (store, input, scope) => {
  const result = store.installExtension(storeInput<"installExtension">(scope, input));
  const install = result.resource;
  return decisionGatedOutcome(input, {
    result,
    resource: install,
    kind: "extension-install",
    name: install ? `Extension install ${install.catalogEntryId}` : String(param(input, "catalogEntryId") ?? "Extension"),
    snapshot: {
      catalogEntryId: install?.catalogEntryId,
      status: install?.status,
      credentialRefKeys: install ? Object.keys(install.credentialRefs ?? {}) : []
    },
    title: `Installed extension ${install?.catalogEntryId ?? ""}`
  });
};

export const handleBindExtensionTool: GraphMutationHandler = (store, input, scope) => {
  const result = store.bindExtensionToolToProject(storeInput<"bindExtensionToolToProject">(scope, input));
  const binding = result.resource?.binding;
  const tool = result.resource?.tool;
  return decisionGatedOutcome(input, {
    result,
    resource: binding,
    kind: "project-tool-binding",
    name: tool?.name ?? String(param(input, "toolSlug") ?? "Extension tool binding"),
    snapshot: { toolSlug: binding?.toolSlug, toolName: tool?.name, status: binding?.status },
    title: `Bound extension tool ${tool?.name ?? binding?.toolSlug ?? ""}`
  });
};

export const handleActivateSessionExtension: GraphMutationHandler = (store, input, scope) => {
  const result = store.activateSessionExtension(storeInput<"activateSessionExtension">(scope, input));
  const activation = result.resource?.activation;
  const readiness = result.resource?.readiness;
  return decisionGatedOutcome(input, {
    result,
    resource: activation,
    kind: "session-extension-activation",
    name: activation?.id ?? String(param(input, "bindingId") ?? "Session activation"),
    snapshot: { status: readiness?.status, surface: activation?.surface, sessionId: activation?.sessionId },
    title: `Activated session extension ${activation?.id ?? ""}`
  });
};
