import { authenticateMcpRequest } from "../auth.js";
import {
  currentAgentTemplateVersion,
  isVaultCredentialRef,
  listAgentTemplates,
  parseAgentTemplateManifestProjection,
  projectAgentTemplateInstallForActor,
  resolveActorAccess,
  resolveAgentTemplate,
  type AgentSurface,
  type HubDataset
} from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  registerTool
} from "../server-context.js";

type TemplateProjectionFormat = "json" | "yaml";

function templateSourceFormat(
  source: string | undefined,
  format: TemplateProjectionFormat | undefined
): TemplateProjectionFormat | "object" {
  if (!source) return "object";
  if (format) return format;
  return source.trimStart().startsWith("{") ? "json" : "yaml";
}

function authenticatedTemplateActor(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; projectId?: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  if (!auth.actorId) {
    throw new Error("actorId is required for agent template tools (pass actorId or a hub token bound to an actor).");
  }
  return { workspaceId: auth.workspaceId, projectId: auth.projectId, actorId: auth.actorId };
}

function assertTemplateMutationAccess(
  dataset: HubDataset,
  auth: { workspaceId: string; actorId: string }
): void {
  const access = resolveActorAccess(dataset, auth.workspaceId, auth.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error("Agent template import/install requires an owner or admin workspace role.");
  }
}

function scopedInstall(
  dataset: HubDataset,
  input: { workspaceId: string; projectId?: string; templateId: string }
) {
  const installs = dataset.agentTemplateInstalls.filter((item) =>
    item.workspaceId === input.workspaceId &&
    item.projectId === input.projectId &&
    item.templateId === input.templateId
  );
  return installs.find((item) => item.status !== "uninstalled") ?? installs.at(-1);
}

const vaultCredentialRecordSchema = z.record(
  z.string().refine(isVaultCredentialRef, "Credential overrides must be vault:// references.")
);

const templateRefSchema = {
  templateId: z.string().optional(),
  resourceId: z.string().optional(),
  slug: z.string().optional(),
  name: z.string().optional()
};

function templateRef(input: {
  templateId?: string;
  resourceId?: string;
  slug?: string;
  name?: string;
}): { templateId?: string; slug?: string } {
  return {
    templateId: input.templateId ?? input.resourceId,
    slug: input.slug ?? input.name
  };
}

/** Portable agent-template tools. Every mutation delegates to the canonical HubStore API. */
export function registerTemplatesTools(): void {
registerTool(
  "hub_list_agent_templates",
    "List portable agent templates and their current versions in the authenticated scope.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticateMcpRequest(input);
      const snapshot = handlerContext.store.snapshot();
      const templates = listAgentTemplates(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId
      }).map((template) => {
        const version = currentAgentTemplateVersion(snapshot, template);
        return {
          id: template.id,
          slug: template.slug,
          displayName: template.displayName,
          description: template.description,
          status: template.status,
          currentVersionId: template.currentVersionId,
          version: version?.versionNumber,
          templateVersion: version?.manifest.templateVersion,
          targetSurfaces: version?.manifest.targetSurfaces ?? []
        };
      });
      return jsonResponse({ templates });
    }
  );

registerTool(
  "hub_show_agent_template",
    "Show a portable agent template, its requested/current version, and actor-visible install state.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      ...templateRefSchema,
      versionId: z.string().optional(),
      parentVersion: z.string().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticatedTemplateActor(input);
      const snapshot = handlerContext.store.snapshot();
      const template = resolveAgentTemplate(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        ...templateRef(input)
      });
      if (!template) throw new Error("Agent template not found in this workspace/project scope.");
      const version = currentAgentTemplateVersion(
        snapshot,
        template,
        input.versionId ?? input.parentVersion
      );
      if (!version) throw new Error("Agent template has no version to show.");
      const install = scopedInstall(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        templateId: template.id
      });
      return jsonResponse({
        template,
        version,
        install: install
          ? projectAgentTemplateInstallForActor(snapshot, install, {
              workspaceId: auth.workspaceId,
              projectId: auth.projectId,
              actorId: auth.actorId,
              surface: "mcp"
            })
          : undefined
      });
    }
  );

registerTool(
  "hub_import_agent_template",
    "Import a serai.template.v1 manifest from an object, JSON, or YAML into the authenticated scope.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      templateId: z.string().optional(),
      resourceId: z.string().optional(),
      manifest: z.unknown().optional(),
      source: z.string().optional(),
      format: z.enum(["json", "yaml"]).optional(),
      publish: z.boolean().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticatedTemplateActor(input);
      if ((input.source === undefined) === (input.manifest === undefined)) {
        throw new Error("hub_import_agent_template requires exactly one of manifest or source.");
      }
      assertTemplateMutationAccess(handlerContext.store.snapshot(), auth);
      const sourceFormat = templateSourceFormat(input.source, input.format);
      const manifest = input.source
        ? parseAgentTemplateManifestProjection(input.source, input.format)
        : input.manifest;
      return jsonResponse(handlerContext.store.importAgentTemplate({
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        actorId: auth.actorId,
        templateId: input.templateId ?? input.resourceId,
        manifest,
        sourceFormat,
        publish: input.publish === true
      }));
    }
  );

registerTool(
  "hub_plan_agent_template_install",
    "Plan a portable agent-template install without writes, including blockers and credential prompts.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      ...templateRefSchema,
      versionId: z.string().optional(),
      parentVersion: z.string().optional(),
      credentials: vaultCredentialRecordSchema.optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticatedTemplateActor(input);
      return jsonResponse(handlerContext.store.planAgentTemplateInstall({
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        actorId: auth.actorId,
        surface: input.surface as AgentSurface,
        ...templateRef(input),
        versionId: input.versionId ?? input.parentVersion,
        credentials: input.credentials
      }));
    }
  );

registerTool(
  "hub_install_agent_template",
    "Install or upgrade a portable agent template through the canonical forward-only installer.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      surface: agentSurfaceSchema.default("mcp"),
      ...templateRefSchema,
      versionId: z.string().optional(),
      parentVersion: z.string().optional(),
      credentials: vaultCredentialRecordSchema.optional(),
      seatInviteEmail: z.string().email().optional(),
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticatedTemplateActor(input);
      assertTemplateMutationAccess(handlerContext.store.snapshot(), auth);
      const installInput = {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        actorId: auth.actorId,
        surface: input.surface as AgentSurface,
        ...templateRef(input),
        versionId: input.versionId ?? input.parentVersion,
        ...(input.credentials ? { credentials: input.credentials } : {}),
        ...(input.seatInviteEmail ? { seatInviteEmail: input.seatInviteEmail } : {})
      };
      const result = handlerContext.store.installAgentTemplateAtomic
        ? await handlerContext.store.installAgentTemplateAtomic(installInput)
        : handlerContext.store.installAgentTemplate(installInput);
      return jsonResponse(result);
    }
  );

registerTool(
  "hub_template_status",
    "Return the actor-visible install lifecycle status for a portable agent template.",
    {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      actorId: z.string().optional(),
      ...templateRefSchema,
      ...authInputSchema
    },
    async (input, handlerContext) => {
      const auth = authenticatedTemplateActor(input);
      const snapshot = handlerContext.store.snapshot();
      const template = resolveAgentTemplate(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        ...templateRef(input)
      });
      if (!template) throw new Error("Agent template not found in this workspace/project scope.");
      const install = scopedInstall(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: auth.projectId,
        templateId: template.id
      });
      return jsonResponse({
        status: install?.status ?? "not_installed",
        install: install
          ? projectAgentTemplateInstallForActor(snapshot, install, {
              workspaceId: auth.workspaceId,
              projectId: auth.projectId,
              actorId: auth.actorId,
              surface: "mcp"
            })
          : undefined
      });
    }
  );

}
