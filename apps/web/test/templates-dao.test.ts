import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type AgentTemplateManifest } from "@serai/core";
import type { DbClient } from "../lib/db";
import { getTemplateForWeb, listTemplatesForWeb, TemplateNotFoundError } from "../lib/dao/templates";
import type { ResolvedWebScope } from "../lib/scope-resolver";

const SCOPE: ResolvedWebScope = { source: "demo", workspaceId: "ws_demo", projectId: "proj_serai" };

function manifest(id: string, prompt = false): AgentTemplateManifest {
  return {
    version: "serai.template.v1",
    id,
    templateVersion: "1.0.0",
    displayName: id.split("-").map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" "),
    description: `Template ${id}`,
    targetSurfaces: ["web"],
    ...(prompt
      ? { connections: [{
          catalogEntrySlug: "github-composio",
          credentials: {
            provider: { prompt: true, key: "provider", label: "GitHub token" },
            configured: { credentialRef: "vault://workspace-secret/EXISTING_GITHUB" }
          }
        }] }
      : {}),
    datasets: [{
      name: "Campaigns",
      slug: "campaigns",
      rowSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"]
      }
    }]
  };
}

function demoDb(): DbClient {
  return { kind: "demo", reason: "explicit-demo" };
}

function deps(store: InMemoryHubStore, db: DbClient = demoDb()) {
  return {
    getDb: async () => db,
    requireScope: async () => SCOPE,
    loadStore: async () => store
  };
}

function importTemplate(
  store: InMemoryHubStore,
  id: string,
  options: { projectId?: string; publish?: boolean; prompt?: boolean } = {}
) {
  return store.importAgentTemplate({
    workspaceId: SCOPE.workspaceId,
    projectId: options.projectId,
    actorId: "agent_codex",
    manifest: manifest(id, options.prompt),
    publish: options.publish ?? true
  });
}

describe("templates web DAO", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists only published global/current-project templates with compact piece counts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, "global-pack");
    importTemplate(store, "project-pack", { projectId: SCOPE.projectId, prompt: true });
    importTemplate(store, "foreign-pack", { projectId: "proj_avenoxos" });
    importTemplate(store, "draft-pack", { projectId: SCOPE.projectId, publish: false });

    const result = await listTemplatesForWeb(SCOPE, deps(store));
    expect(result.templates.map((template) => template.slug)).toEqual(["global-pack", "project-pack"]);
    expect(result.templates[1]).toMatchObject({
      installStatus: "not_installed",
      targetSurfaces: ["web"],
      pieces: { connections: 1, datasets: 1, documents: 0, operations: 0, recipes: 0, schedules: 0 }
    });
    expect(JSON.stringify(result)).not.toContain("createdBy");
    expect(JSON.stringify(result)).not.toContain("vault://");
  });

  it("returns a sanitized detail projection and canonical pending-activation plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, "prompt-pack", { projectId: SCOPE.projectId, prompt: true });

    const result = await getTemplateForWeb({ ...SCOPE, slug: "prompt-pack" }, deps(store));
    expect(result.credentialPrompts).toEqual([{
      slot: "github-composio.provider",
      connectionSlug: "github-composio",
      key: "provider",
      label: "GitHub token"
    }]);
    expect(result.plan.status).toBe("pending_activation");
    expect(result.canInstall).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("EXISTING_GITHUB");
    expect(serialized).not.toContain("vault://");
    expect(serialized).not.toContain("resolvedResources");
  });

  it("returns the last published version when a draft revision is current", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, "revision-pack", { projectId: SCOPE.projectId });
    store.importAgentTemplate({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      manifest: { ...manifest("revision-pack"), templateVersion: "2.0.0", description: "Unpublished revision" },
      publish: false
    });
    const result = await getTemplateForWeb({ ...SCOPE, slug: "revision-pack" }, deps(store));
    expect(result.template.templateVersion).toBe("1.0.0");
    expect(result.manifest.description).toBe("Template revision-pack");
  });

  it("makes draft, foreign, and unknown templates indistinguishable", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, "draft-pack", { projectId: SCOPE.projectId, publish: false });
    importTemplate(store, "foreign-pack", { projectId: "proj_avenoxos" });
    for (const slug of ["draft-pack", "foreign-pack", "missing-pack"]) {
      await expect(getTemplateForWeb({ ...SCOPE, slug }, deps(store))).rejects.toBeInstanceOf(TemplateNotFoundError);
    }
  });

  it("authorizes the verified viewer before projecting store data", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    importTemplate(store, "private-pack", { projectId: SCOPE.projectId });
    const client = {
      auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) }
    };
    const db = { kind: "supabase", url: "https://example.supabase.co", client } as unknown as DbClient;
    await expect(listTemplatesForWeb(SCOPE, deps(store, db))).rejects.toMatchObject({ status: 401 });
  });
});
