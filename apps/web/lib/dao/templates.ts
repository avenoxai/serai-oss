import {
  currentAgentTemplateVersion,
  listAgentTemplates,
  resolveAgentTemplate,
  type AgentTemplate,
  type AgentTemplateInstallPlan,
  type AgentTemplateInstallStatus,
  type AgentTemplateManifest,
  type AgentTemplateVersion,
  type AgentSurface,
  type HubStoreHydrationFacetName
} from "@serai/core";
import { authorizeWebViewer, type AuthorizedWebActor } from "../actor-auth";
import type { DbClient } from "../db";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope, type ResolvedWebScope, type ScopeInput } from "../scope-resolver";

type TemplateStore = Awaited<ReturnType<typeof loadRuntimeStoreSnapshot>>;

export class TemplateNotFoundError extends Error {
  constructor() {
    super("Template not found.");
    this.name = "TemplateNotFoundError";
  }
}

export type TemplateInstallStatus = AgentTemplateInstallStatus | "not_installed";

export type TemplatePieceCounts = {
  connections: number;
  recipes: number;
  datasets: number;
  documents: number;
  operations: number;
  schedules: number;
};

export type TemplateCard = {
  slug: string;
  displayName: string;
  description: string;
  scope: "global" | "project";
  status: "published";
  templateVersion: string;
  versionNumber: number;
  targetSurfaces: AgentSurface[];
  installStatus: TemplateInstallStatus;
  pieces: TemplatePieceCounts;
};

export type TemplateCredentialPrompt = {
  slot: string;
  connectionSlug: string;
  key: string;
  label: string;
};

export type SafeTemplateManifest = Omit<AgentTemplateManifest, "connections"> & {
  connections?: Array<{
    catalogEntrySlug: string;
    credentialSlots: Array<{ key: string; prompt: boolean; label?: string }>;
    config?: Record<string, unknown>;
    bindToProjectTools?: boolean;
  }>;
};

export type TemplatesCatalog = {
  source: "demo" | "supabase";
  scope: { workspaceId: string; projectId?: string };
  templates: TemplateCard[];
};

export type TemplateDetail = {
  source: "demo" | "supabase";
  scope: { workspaceId: string; projectId?: string };
  template: TemplateCard;
  manifestHash: string;
  manifest: SafeTemplateManifest;
  credentialPrompts: TemplateCredentialPrompt[];
  plan: Pick<AgentTemplateInstallPlan, "status" | "steps" | "recipeReadiness" | "blockedRefs">;
  canInstall: boolean;
};

export type TemplateReadDeps = {
  getDb?: () => Promise<DbClient>;
  requireScope?: (db: DbClient, input: ScopeInput) => Promise<ResolvedWebScope>;
  loadStore?: (
    scope: ResolvedWebScope,
    options?: { sections?: HubStoreHydrationFacetName[] }
  ) => Promise<TemplateStore>;
};

export function publishedAgentTemplateVersion(
  dataset: ReturnType<TemplateStore["snapshot"]>,
  template: AgentTemplate
): AgentTemplateVersion | undefined {
  const current = currentAgentTemplateVersion(dataset, template);
  if (current?.status === "published") return current;
  return dataset.agentTemplateVersions
    .filter((version) => version.templateId === template.id && version.status === "published")
    .sort((left, right) => right.versionNumber - left.versionNumber)[0];
}

function installStatus(
  dataset: ReturnType<TemplateStore["snapshot"]>,
  scope: ResolvedWebScope,
  templateId: string
): TemplateInstallStatus {
  const scoped = dataset.agentTemplateInstalls.filter((install) =>
    install.workspaceId === scope.workspaceId &&
    install.projectId === scope.projectId &&
    install.templateId === templateId
  );
  return scoped.find((install) => install.status !== "uninstalled")?.status ?? scoped.at(-1)?.status ?? "not_installed";
}

function pieceCounts(manifest: AgentTemplateManifest): TemplatePieceCounts {
  return {
    connections: manifest.connections?.length ?? 0,
    recipes: manifest.recipes?.length ?? 0,
    datasets: manifest.datasets?.length ?? 0,
    documents: manifest.documents?.length ?? 0,
    operations: manifest.operations?.length ?? 0,
    schedules: manifest.schedules?.length ?? 0
  };
}

function cardFor(
  dataset: ReturnType<TemplateStore["snapshot"]>,
  scope: ResolvedWebScope,
  template: AgentTemplate,
  version: AgentTemplateVersion
): TemplateCard {
  return {
    slug: template.slug,
    displayName: template.displayName,
    description: template.description,
    scope: template.scope,
    status: "published",
    templateVersion: version.manifest.templateVersion,
    versionNumber: version.versionNumber,
    targetSurfaces: version.manifest.targetSurfaces ?? [],
    installStatus: installStatus(dataset, scope, template.id),
    pieces: pieceCounts(version.manifest)
  };
}

function publicScope(scope: ResolvedWebScope): TemplatesCatalog["scope"] {
  return {
    workspaceId: scope.workspaceId,
    ...(scope.projectId ? { projectId: scope.projectId } : {})
  };
}

export function templateCredentialPrompts(manifest: AgentTemplateManifest): TemplateCredentialPrompt[] {
  const prompts: TemplateCredentialPrompt[] = [];
  for (const connection of manifest.connections ?? []) {
    for (const spec of Object.values(connection.credentials ?? {})) {
      if (!("prompt" in spec) || spec.prompt !== true) continue;
      prompts.push({
        slot: `${connection.catalogEntrySlug}.${spec.key}`,
        connectionSlug: connection.catalogEntrySlug,
        key: spec.key,
        label: spec.label?.trim() || spec.key
      });
    }
  }
  return prompts.sort((left, right) => left.slot.localeCompare(right.slot));
}

function safeManifest(manifest: AgentTemplateManifest): SafeTemplateManifest {
  const { connections, ...rest } = manifest;
  return {
    ...rest,
    ...(connections
      ? {
          connections: connections.map((connection) => ({
            catalogEntrySlug: connection.catalogEntrySlug,
            credentialSlots: Object.entries(connection.credentials ?? {}).map(([key, spec]) =>
              "prompt" in spec
                ? { key: spec.key, prompt: true, ...(spec.label ? { label: spec.label } : {}) }
                : { key, prompt: false }
            ),
            ...(connection.config ? { config: connection.config } : {}),
            ...(connection.bindToProjectTools !== undefined
              ? { bindToProjectTools: connection.bindToProjectTools }
              : {})
          }))
        }
      : {})
  };
}

async function readContext(
  input: ScopeInput & { actorId?: string },
  options: { full: boolean },
  deps: TemplateReadDeps
): Promise<{
  db: DbClient;
  scope: ResolvedWebScope;
  store: TemplateStore;
  dataset: ReturnType<TemplateStore["snapshot"]>;
  auth: AuthorizedWebActor;
}> {
  const db = await (deps.getDb ?? getRequestDbClient)();
  const scope = await (deps.requireScope ?? requireWebScope)(db, input);
  const loader = deps.loadStore ?? ((resolved, loadOptions) => loadRuntimeStoreSnapshot(resolved, loadOptions));
  const store = await loader(scope, options.full ? undefined : { sections: ["capabilities"] });
  const dataset = store.snapshot();
  const auth = await authorizeWebViewer(db, dataset, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    requestedActorId: input.actorId
  });
  return { db, scope, store, dataset, auth };
}

export async function listTemplatesForWeb(
  input: ScopeInput & { actorId?: string } = {},
  deps: TemplateReadDeps = {}
): Promise<TemplatesCatalog> {
  const { db, scope, dataset } = await readContext(input, { full: false }, deps);
  const templates = listAgentTemplates(dataset, scope).flatMap((template) => {
    if (template.status !== "published") return [];
    const version = publishedAgentTemplateVersion(dataset, template);
    return version ? [cardFor(dataset, scope, template, version)] : [];
  });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    scope: publicScope(scope),
    templates
  };
}

export async function getTemplateForWeb(
  input: ScopeInput & { actorId?: string; slug: string },
  deps: TemplateReadDeps = {}
): Promise<TemplateDetail> {
  const { db, scope, store, dataset, auth } = await readContext(input, { full: true }, deps);
  const template = resolveAgentTemplate(dataset, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    slug: input.slug
  });
  if (!template || template.status !== "published") throw new TemplateNotFoundError();
  const version = publishedAgentTemplateVersion(dataset, template);
  if (!version) throw new TemplateNotFoundError();
  const plan = store.planAgentTemplateInstall({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: auth.actorId,
    surface: "web",
    templateId: template.id,
    versionId: version.id
  });
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    scope: publicScope(scope),
    template: cardFor(dataset, scope, template, version),
    manifestHash: version.manifestHash,
    manifest: safeManifest(version.manifest),
    credentialPrompts: templateCredentialPrompts(version.manifest),
    plan: {
      status: plan.status,
      steps: plan.steps,
      recipeReadiness: plan.recipeReadiness,
      blockedRefs: plan.blockedRefs
    },
    canInstall: auth.viewer.role === "owner"
  };
}
