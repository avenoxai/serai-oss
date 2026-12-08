import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "../../access.js";
import { composioUserId } from "../../composio.js";
import { mergeContextSourceExcludeGlobs } from "../../context-sources.js";
import { decryptPayload, encryptPayload, redactEncryptedPayloadForAgent, resolveActiveKey } from "../../encryption.js";
import { currentMcpConnectionAdapter } from "../../extensions/mcp-connections.js";
import { recordSeatProfileEventOnStore } from "../../crew.js";
import { syncMcpConnectionToolsOnStore } from "../../extensions/mcp-tool-sync.js";
import { grantOwnerElevationOnStore, revokeOwnerElevationOnStore } from "../../owner-elevation.js";
import { createProjectWithElevationOnStore, renameProjectWithElevationOnStore } from "../../owner-operations.js";
import { createReceipt, sha256 } from "../../receipt.js";
import { isHubInternalSealedResourceType } from "../../sealed-resource-types.js";
import { createSoulProfile, recordSoulEvolutionEvent, soulEventTypes, soulInjectionModes, soulStatuses, soulVisibilityValues } from "../../soul.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import type {
  AgentSurface,
  ContextSource,
  EncryptedPayload,
  EncryptionKeyScope,
  McpConnection,
  OwnerElevationTier,
  ResourceAudience,
  RiskLevel,
  SeatProfileEventType,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SeatRole,
  SeatTemplateStatus,
  SeatTemplateToolDefault,
  SensitivityLevel,
  SoulEventType,
  SoulInjectionMode,
  SoulStatus,
  SoulVisibility
} from "../../types.js";
import {
  agentSurfaceArrayField,
  agentSurfaceField,
  booleanField,
  contextSourceTypes,
  enumField,
  integrationProviderField,
  numberField,
  optionalRecordField,
  recordArrayField,
  recordField,
  requireStringField,
  requiredEnumField,
  riskLevelField,
  stringArrayField,
  stringField,
  stringRecordField
} from "../field-parsers.js";
import { actorOwnerIdForNativeMutation, getNativeStore, requireProjectId } from "../native-context.js";

export async function handleIdentityConfig(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (input.tool.name) {
    case "hub.register_mcp_connection": {
      const store = getNativeStore(input);
      const connectionId = stringField(toolInput, "connectionId");
      const importTools = booleanField(toolInput, "importTools") === true;
      const syncConnection = async (id: string) => {
        const adapter = currentMcpConnectionAdapter();
        if (!adapter) throw new Error("MCP discovery requires a host MCP connection adapter.");
        return await syncMcpConnectionToolsOnStore(store, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          connectionId: id,
          adapter,
          importTools,
          riskLevel: riskLevelField(toolInput, "riskLevel") ?? "write",
          timeoutMs: numberField(toolInput, "timeoutMs")
        });
      };
      if (connectionId) {
        const synced = await syncConnection(connectionId);
        return {
          ...synced,
          reusedConnection: booleanField(toolInput, "reusedConnection") ?? true,
          toolsImported: synced.decision === "executed" && synced.imported
        };
      }
      const registration = store.registerMcpConnection({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        transport: (stringField(toolInput, "transport") === undefined
          ? "stdio"
          : requiredEnumField(toolInput, "transport", input.tool.name, ["stdio", "http", "sse"] as const)) as McpConnection["transport"],
        endpoint: stringField(toolInput, "endpoint"),
        credentialRef: stringField(toolInput, "credentialRef")
      });
      if (!importTools || !registration.resource) return registration;
      const synced = await syncConnection(registration.resource.id);
      return {
        ...synced,
        registration,
        connection: registration.resource,
        reusedConnection: false,
        toolsImported: synced.decision === "executed" && synced.imported
      };
    }
    case "hub.enable_connector": {
      const store = getNativeStore(input);
      const provider = integrationProviderField(toolInput, "provider", "composio");
      const appSlug = requireStringField(toolInput, "appSlug", input.tool.name);
      let toolDefinitions = recordArrayField(toolInput, "toolDefinitions");
      if (!toolDefinitions && provider === "composio" && input.composioAdapter?.listTools && (stringArrayField(toolInput, "toolSlugs")?.length || stringField(toolInput, "query"))) {
        const catalog = await input.composioAdapter.listTools({
          toolkitSlug: appSlug,
          toolSlugs: stringArrayField(toolInput, "toolSlugs"),
          query: stringField(toolInput, "query"),
          limit: numberField(toolInput, "maxTools") ?? 100
        });
        toolDefinitions = catalog.tools as unknown as Array<Record<string, unknown>>;
      }
      let authLink;
      const authConfigId = stringField(toolInput, "authConfigId");
      if (provider === "composio" && authConfigId) {
        if (!input.composioAdapter?.createAuthLink) {
          throw new Error("Composio auth link creation requires a configured Composio adapter.");
        }
        authLink = await input.composioAdapter.createAuthLink({
          userId: composioUserId({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId
          }),
          authConfigId,
          callbackUrl: stringField(toolInput, "callbackUrl"),
          alias: stringField(toolInput, "providerConnectionId")
        });
      }
      return store.enableConnector({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        provider,
        appSlug,
        displayName: stringField(toolInput, "displayName"),
        providerConnectionId: stringField(toolInput, "providerConnectionId"),
        credentialRef: stringField(toolInput, "credentialRef"),
        toolSlugs: stringArrayField(toolInput, "toolSlugs"),
        toolDefinitions,
        riskLevel: riskLevelField(toolInput, "riskLevel"),
        authConfigId,
        authLink
      });
    }
    case "hub.register_context_source": {
      const store = getNativeStore(input);
      const actorAccess = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
      const name = requireStringField(toolInput, "name", input.tool.name);
      const sourceType = requiredEnumField(toolInput, "type", input.tool.name, contextSourceTypes);
      if (!actorAccess.permissions.includes("write")) {
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_register_context_source",
          riskLevel: "write",
          status: "blocked",
          input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, ...toolInput }
        }));
        return { accepted: false, reason: "Registering context sources requires write access.", actorAccess, receipt };
      }

      const source: ContextSource = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: input.projectId ? "project" : "global",
        type: sourceType,
        name,
        rootUri: requireStringField(toolInput, "rootUri", input.tool.name),
        alias: stringField(toolInput, "alias"),
        includeGlobs: stringArrayField(toolInput, "includeGlobs") ?? ["**/*.md"],
        excludeGlobs: mergeContextSourceExcludeGlobs(stringArrayField(toolInput, "excludeGlobs")),
        indexStrategy: stringField(toolInput, "indexStrategy") === undefined
          ? "manual"
          : requiredEnumField(toolInput, "indexStrategy", input.tool.name, ["watch", "manual", "scheduled"] as const),
        enabled: true,
        metadata: {
          secretHandling: "redact on ingest; store credential references only"
        }
      };
      store.appendContextSource(source);
      const receipt = store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: "hub_register_context_source",
        riskLevel: "write",
        status: "planned",
        outputHash: sha256(source),
        input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, ...toolInput }
      }));

      return { source, receipt };
    }
    case "hub.install_extension": {
      const store = getNativeStore(input);
      return store.installExtension({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        catalogEntryId: requireStringField(toolInput, "catalogEntryId", input.tool.name),
        credentialRefs: stringRecordField(toolInput, "credentialRefs"),
        config: optionalRecordField(toolInput, "config"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.disable_extension_install": {
      const store = getNativeStore(input);
      return store.disableExtensionInstall({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        installId: requireStringField(toolInput, "installId", input.tool.name)
      });
    }
    case "hub.bind_extension_tool": {
      const store = getNativeStore(input);
      return store.bindExtensionToolToProject({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: requireProjectId(input),
        actorId: input.actorId,
        installId: requireStringField(toolInput, "installId", input.tool.name),
        toolSlug: requireStringField(toolInput, "toolSlug", input.tool.name),
        allowedSurfaces: agentSurfaceArrayField(toolInput, "allowedSurfaces"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.activate_session_extension": {
      const store = getNativeStore(input);
      return store.activateSessionExtension({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: requireProjectId(input),
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId ?? "session_skeleton",
        bindingId: requireStringField(toolInput, "bindingId", input.tool.name),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.set_mode": {
      const store = getNativeStore(input);
      return store.applyMode({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        mode: requireStringField(toolInput, "mode", input.tool.name),
        scope: stringField(toolInput, "scope") as Parameters<typeof store.applyMode>[0]["scope"],
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        ttlMs: numberField(toolInput, "ttlMs"),
        targetActorId: stringField(toolInput, "targetActorId"),
        surfaceOverride: stringField(toolInput, "surfaceOverride")
          ? agentSurfaceField(toolInput, "surfaceOverride", input.surface)
          : undefined
      });
    }
    case "hub.clear_mode": {
      const store = getNativeStore(input);
      return store.clearMode({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        scope: stringField(toolInput, "scope") as Parameters<typeof store.clearMode>[0]["scope"],
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        targetActorId: stringField(toolInput, "targetActorId"),
        surfaceOverride: stringField(toolInput, "surfaceOverride")
          ? agentSurfaceField(toolInput, "surfaceOverride", input.surface)
          : undefined
      });
    }
    case "hub.create_soul_profile": {
      const store = getNativeStore(input);
      const result = createSoulProfile({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        summary: requireStringField(toolInput, "summary", input.tool.name),
        body: requireStringField(toolInput, "body", input.tool.name),
        status: enumField<SoulStatus>(toolInput, "status", soulStatuses, "draft"),
        visibility: enumField<SoulVisibility>(toolInput, "visibility", soulVisibilityValues, input.projectId ? "project" : "workspace"),
        injectionMode: enumField<SoulInjectionMode>(toolInput, "injectionMode", soulInjectionModes, "session-start"),
        appliesToSurfaces: stringArrayField(toolInput, "appliesToSurfaces") as AgentSurface[] | undefined,
        toneTags: stringArrayField(toolInput, "toneTags"),
        boundaries: stringArrayField(toolInput, "boundaries"),
        anchors: stringArrayField(toolInput, "anchors"),
        evolveFromMemory: booleanField(toolInput, "evolveFromMemory"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
      store.appendSoulProfile(result.profile);
      return { profile: result.profile };
    }
    case "hub.record_soul_event": {
      const store = getNativeStore(input);
      const result = recordSoulEvolutionEvent({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        profileId: requireStringField(toolInput, "profileId", input.tool.name),
        eventType: enumField<SoulEventType>(toolInput, "eventType", soulEventTypes, "agent-reflection"),
        summary: requireStringField(toolInput, "summary", input.tool.name),
        body: stringField(toolInput, "body"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds")
      });
      store.appendSoulEvent(result.event);
      return { event: result.event };
    }
    case "hub.encrypt_payload": {
      const store = getNativeStore(input);
      const resourceType = stringField(toolInput, "resourceType") ?? "context-excerpt";
      if (isHubInternalSealedResourceType(resourceType)) {
        throw new Error(`Resource type ${resourceType} is hub-internal and cannot be encrypted through hub.encrypt_payload.`);
      }
      const keyRecord = resolveActiveKey(store.snapshot(), {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        keyId: stringField(toolInput, "keyId"),
        keyScope: stringField(toolInput, "keyScope") as EncryptionKeyScope | undefined
      });
      const sealedPayload = encryptPayload({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        resourceType,
        sensitivity: (stringField(toolInput, "sensitivity") as SensitivityLevel | undefined) ?? "sensitive",
        plaintext: requireStringField(toolInput, "plaintext", input.tool.name),
        aad: {
          actorId: input.actorId,
          surface: input.surface,
          ...optionalRecordField(toolInput, "aad")
        },
        keyRecord
      });
      store.appendEncryptedPayload(sealedPayload);
      return {
        encrypted: redactEncryptedPayloadForAgent(sealedPayload)
      };
    }
    case "hub.create_seat_profile": {
      const store = getNativeStore(input);
      return store.createSeatProfile({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        memberId: requireStringField(toolInput, "memberId", input.tool.name),
        preferredName: requireStringField(toolInput, "preferredName", input.tool.name),
        legalName: stringField(toolInput, "legalName"),
        handle: stringField(toolInput, "handle"),
        pronouns: stringField(toolInput, "pronouns"),
        avatar: stringField(toolInput, "avatar"),
        roleSummary: stringField(toolInput, "roleSummary"),
        languages: stringArrayField(toolInput, "languages"),
        timezone: stringField(toolInput, "timezone"),
        briefing: stringField(toolInput, "briefing"),
        toneTags: stringArrayField(toolInput, "toneTags"),
        expertiseTags: stringArrayField(toolInput, "expertiseTags"),
        boundaries: stringArrayField(toolInput, "boundaries"),
        anchors: stringArrayField(toolInput, "anchors"),
        status: stringField(toolInput, "status") as SeatProfileStatus | undefined,
        visibility: stringField(toolInput, "visibility") as SeatProfileVisibility | undefined,
        injectionMode: stringField(toolInput, "injectionMode") as SeatProfileInjectionMode | undefined,
        appliesToSurfaces: agentSurfaceArrayField(toolInput, "appliesToSurfaces"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.record_seat_profile_event": {
      const store = getNativeStore(input);
      return recordSeatProfileEventOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        profileId: requireStringField(toolInput, "profileId", input.tool.name),
        eventType: (stringField(toolInput, "eventType") as SeatProfileEventType | undefined) ?? "agent-reflection",
        summary: requireStringField(toolInput, "summary", input.tool.name),
        body: stringField(toolInput, "body"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds")
      });
    }
    case "hub.bind_agent_to_seat": {
      const store = getNativeStore(input);
      return store.bindAgentToSeat({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        seatProfileId: requireStringField(toolInput, "seatProfileId", input.tool.name),
        // Optional confirmation only: core derives the authorizer from the acting actor's member.
        boundBy: stringField(toolInput, "boundBy"),
        sessionId: stringField(toolInput, "sessionId"),
        // Not stringField: that reads "" as absent, and an empty expiry would bind with no expiry at all.
        // Core refuses it instead.
        expiresAt: typeof toolInput.expiresAt === "string" ? toolInput.expiresAt : undefined,
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.revoke_agent_registration": {
      const store = getNativeStore(input);
      return store.revokeAgentRegistration({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        registrationId: requireStringField(toolInput, "registrationId", input.tool.name),
        actorId: input.actorId,
        // Optional confirmation only: core derives the revoker from the acting actor's member.
        revokedBy: stringField(toolInput, "revokedBy"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.create_seat_template": {
      const store = getNativeStore(input);
      return store.createSeatTemplate({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        key: stringField(toolInput, "key"),
        label: requireStringField(toolInput, "label", input.tool.name),
        description: stringField(toolInput, "description"),
        baseRole: requireStringField(toolInput, "baseRole", input.tool.name) as SeatRole,
        riskCeiling: stringField(toolInput, "riskCeiling") as RiskLevel | undefined,
        defaultAudience: stringField(toolInput, "defaultAudience") as ResourceAudience | undefined,
        capabilities: optionalRecordField(toolInput, "capabilities"),
        toolDefaults: recordArrayField(toolInput, "toolDefaults") as SeatTemplateToolDefault[] | undefined,
        isDefault: booleanField(toolInput, "isDefault"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.update_seat_template": {
      const store = getNativeStore(input);
      return store.updateSeatTemplate({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        key: requireStringField(toolInput, "key", input.tool.name),
        patch: {
          label: stringField(toolInput, "label"),
          description: stringField(toolInput, "description"),
          baseRole: stringField(toolInput, "baseRole") as SeatRole | undefined,
          riskCeiling: stringField(toolInput, "riskCeiling") as RiskLevel | undefined,
          defaultAudience: stringField(toolInput, "defaultAudience") as ResourceAudience | undefined,
          capabilities: optionalRecordField(toolInput, "capabilities"),
          toolDefaults: recordArrayField(toolInput, "toolDefaults") as SeatTemplateToolDefault[] | undefined,
          isDefault: booleanField(toolInput, "isDefault"),
          status: stringField(toolInput, "status") as SeatTemplateStatus | undefined
        }
      });
    }
    case "hub.onboard_seat_from_template": {
      const store = getNativeStore(input);
      return store.onboardSeatFromTemplate({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        templateKey: requireStringField(toolInput, "templateKey", input.tool.name),
        role: stringField(toolInput, "role") as SeatRole | undefined,
        invitedBy: actorOwnerIdForNativeMutation(store, input, "Onboarding seats from templates"),
        userId: stringField(toolInput, "userId"),
        inviteEmail: stringField(toolInput, "inviteEmail")
      });
    }
    case "hub.invite_member": {
      const store = getNativeStore(input);
      return store.inviteWorkspaceMember({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        role: (stringField(toolInput, "role") as SeatRole | undefined) ?? "viewer",
        invitedBy: actorOwnerIdForNativeMutation(store, input, "Inviting workspace members"),
        userId: stringField(toolInput, "userId"),
        inviteEmail: stringField(toolInput, "inviteEmail")
      });
    }
    case "hub.activate_member": {
      const store = getNativeStore(input);
      return store.activateWorkspaceMember({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        memberId: requireStringField(toolInput, "memberId", input.tool.name),
        userId: requireStringField(toolInput, "userId", input.tool.name)
      });
    }
    case "hub.change_member_role": {
      const store = getNativeStore(input);
      return store.changeWorkspaceMemberRole({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        memberId: requireStringField(toolInput, "memberId", input.tool.name),
        role: (stringField(toolInput, "role") as SeatRole | undefined) ?? "viewer"
      });
    }
    case "hub.disable_member": {
      const store = getNativeStore(input);
      return store.disableWorkspaceMember({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        memberId: requireStringField(toolInput, "memberId", input.tool.name),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.grant_owner_elevation": {
      const store = getNativeStore(input);
      return grantOwnerElevationOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: stringField(toolInput, "targetActorId") ?? input.actorId,
        tier: requireStringField(toolInput, "tier", input.tool.name) as OwnerElevationTier,
        // The grantor is derived from the ACTING actor; an input `grantedBy` only confirms it.
        principalId: input.actorId,
        grantedBy: stringField(toolInput, "grantedBy"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.revoke_owner_elevation": {
      const store = getNativeStore(input);
      return revokeOwnerElevationOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        grantId: requireStringField(toolInput, "grantId", input.tool.name),
        // The revoker is derived from the ACTING actor; an input `revokedBy` only confirms it.
        principalId: input.actorId,
        revokedBy: stringField(toolInput, "revokedBy"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.create_project": {
      const store = getNativeStore(input);
      return createProjectWithElevationOnStore(store, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        slug: stringField(toolInput, "slug")
      });
    }
    case "hub.rename_project": {
      const store = getNativeStore(input);
      return renameProjectWithElevationOnStore(store, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        projectId: requireStringField(toolInput, "projectId", input.tool.name),
        name: requireStringField(toolInput, "name", input.tool.name)
      });
    }
    case "hub.decrypt_payload": {
      const store = getNativeStore(input);
      const sealedPayload = recordField(toolInput, "sealedPayload", input.tool.name) as unknown as EncryptedPayload;
      // T1-5: bind the decrypt to the INVOCATION scope via the payload's authenticated AAD.
      // The envelope fields are caller-supplied and forgeable, but the reserved AAD fields
      // were bound under GCM at encrypt time: tampering with them to pass this check makes
      // decryptPayload's auth-tag verification fail. Without this, a project-scoped approval
      // could decrypt any same-workspace payload whose sealed object and key id leaked.
      const aad = (sealedPayload.aad ?? {}) as Record<string, unknown>;
      if (aad.workspaceId !== input.workspaceId) {
        throw new Error(`Encrypted payload ${sealedPayload.id} is not bound to workspace ${input.workspaceId}.`);
      }
      if (aad.projectId !== undefined && aad.projectId !== input.projectId) {
        throw new Error(`Encrypted payload ${sealedPayload.id} is bound to another project; decrypt it from its own project scope.`);
      }
      if (typeof aad.resourceType !== "string") {
        throw new Error(`Encrypted payload ${sealedPayload.id} has no valid authenticated resourceType and cannot be decrypted through hub.decrypt_payload.`);
      }
      if (isHubInternalSealedResourceType(aad.resourceType)) {
        throw new Error(`Encrypted payload ${sealedPayload.id} is a hub-internal ${aad.resourceType} payload and cannot be decrypted through hub.decrypt_payload.`);
      }
      const keyRecord = resolveActiveKey(store.snapshot(), {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        keyId: stringField(toolInput, "keyId") ?? sealedPayload.keyId
      });
      return {
        plaintext: decryptPayload(sealedPayload, keyRecord),
        sensitivity: sealedPayload.sensitivity as SensitivityLevel,
        policy: "Agents receive scoped plaintext only; keys stay in the hub."
      };
    }
    default:
      return undefined;
  }
}
