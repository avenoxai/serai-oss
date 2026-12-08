import {
  currentAgentTemplateVersion,
  exportAgentTemplateManifestProjection,
  listAgentTemplates,
  projectAgentTemplateInstallForActor,
  resolveAgentTemplate,
  validateAgentTemplateManifest,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertProjectionFormat, assertSurface, parseStringRecord, readAgentTemplateManifestFromFlags } from "../cli-validators.js";

export interface TemplatesCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleTemplatesCommand(input: TemplatesCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "templates" || command === "templates-list" || command === "templates:list") {
    const snapshot = runtimeStore.snapshot();
    return {
      templates: listAgentTemplates(snapshot, { workspaceId, projectId }).map((template) => {
        const version = currentAgentTemplateVersion(snapshot, template);
        return {
          id: template.id,
          slug: template.slug,
          displayName: template.displayName,
          status: template.status,
          currentVersionId: template.currentVersionId,
          version: version?.versionNumber,
          templateVersion: version?.manifest.templateVersion
        };
      })
    };
  }

  if (command === "templates-show" || command === "templates:show") {
    const snapshot = runtimeStore.snapshot();
    const template = resolveAgentTemplate(snapshot, {
      workspaceId,
      projectId,
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
    if (!template) throw new Error("templates show requires --resourceId or --slug for a template in scope.");
    const version = currentAgentTemplateVersion(snapshot, template, flags.parentVersion ? String(flags.parentVersion) : undefined);
    const install = snapshot.agentTemplateInstalls.find((item) =>
      item.workspaceId === workspaceId && item.projectId === projectId && item.templateId === template.id
    );
    return {
      template,
      version,
      install: install ? projectAgentTemplateInstallForActor(snapshot, install, {
        workspaceId,
        projectId,
        actorId,
        surface: "cli"
      }) : undefined
    };
  }

  if (command === "templates-validate" || command === "templates:validate") {
    const { manifest } = readAgentTemplateManifestFromFlags(flags);
    return validateAgentTemplateManifest(manifest);
  }

  if (command === "templates-import" || command === "templates:import") {
    const { manifest, sourceFormat } = readAgentTemplateManifestFromFlags(flags);
    return runtimeStore.importAgentTemplate({
      workspaceId,
      projectId,
      actorId,
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      manifest,
      sourceFormat,
      publish: flags.publish === true
    });
  }

  if (command === "templates-export" || command === "templates:export") {
    const snapshot = runtimeStore.snapshot();
    const template = resolveAgentTemplate(snapshot, {
      workspaceId,
      projectId,
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
    if (!template) throw new Error("templates export requires --resourceId or --slug for a template in scope.");
    const version = currentAgentTemplateVersion(snapshot, template, flags.parentVersion ? String(flags.parentVersion) : undefined);
    if (!version) throw new Error("Agent template has no version to export.");
    const format = assertProjectionFormat(String(flags.format ?? "json"));
    return { format, projection: exportAgentTemplateManifestProjection(version.manifest, format) };
  }

  if (command === "templates-plan-install" || command === "templates:plan-install") {
    return runtimeStore.planAgentTemplateInstall({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined,
      versionId: flags.parentVersion ? String(flags.parentVersion) : undefined,
      credentials: parseStringRecord(flags.credentials, "--credentials")
    });
  }

  if (command === "templates-install" || command === "templates:install" || command === "templates-upgrade" || command === "templates:upgrade") {
    const installInput = {
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined,
      versionId: flags.parentVersion ? String(flags.parentVersion) : undefined,
      credentials: parseStringRecord(flags.credentials, "--credentials"),
      ...(flags.email ? { seatInviteEmail: String(flags.email) } : {})
    };
    return runtimeStore.installAgentTemplateAtomic
      ? runtimeStore.installAgentTemplateAtomic(installInput)
      : runtimeStore.installAgentTemplate(installInput);
  }

  if (command === "templates-uninstall" || command === "templates:uninstall") {
    return runtimeStore.uninstallAgentTemplate({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
  }

  if (command === "templates-status" || command === "templates:status") {
    const snapshot = runtimeStore.snapshot();
    const template = resolveAgentTemplate(snapshot, {
      workspaceId,
      projectId,
      templateId: flags.resourceId ? String(flags.resourceId) : undefined,
      slug: flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined
    });
    if (!template) throw new Error("templates status requires --resourceId or --slug for a template in scope.");
    const install = snapshot.agentTemplateInstalls.find((item) =>
      item.workspaceId === workspaceId && item.projectId === projectId && item.templateId === template.id
    );
    return {
      install: install ? projectAgentTemplateInstallForActor(snapshot, install, {
        workspaceId,
        projectId,
        actorId,
        surface: "cli"
      }) : undefined,
      status: install?.status ?? "not_installed"
    };
  }

  throw new Error(`Unsupported templates command: ${command}`);
}
