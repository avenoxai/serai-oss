import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIsolatedLiveScope,
  createSupabaseTestClient,
  expectSupabaseOk,
  hasDisposableSupabaseEnv,
  type LiveSupabaseScope
} from "./helpers/live-supabase.js";

const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const hasBehavioralSupabaseEnv = hasDisposableSupabaseEnv() && Boolean(anonKey);
const describeSupabase = hasBehavioralSupabaseEnv ? describe : describe.skip;

interface TileSummaryRow {
  tile_id: string;
  total: number;
  soul_name: string | null;
  latest_at: string | null;
}

interface IntegrationSummaryRow {
  id: string;
  display_name: string;
  app_slug: string;
  status: string;
  provider: string;
  updated_at: string;
  imported_tool_count: number;
}

const scopes: LiveSupabaseScope[] = [];

it("requires a disposable Supabase environment for durable release evidence", () => {
  if (process.env.SERAI_REQUIRE_DISPOSABLE_SUPABASE !== "1") return;
  expect(hasBehavioralSupabaseEnv).toBe(true);
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await scope.cleanup();
  }
});

async function makeScope(): Promise<LiveSupabaseScope> {
  const scope = await createIsolatedLiveScope();
  scopes.push(scope);
  return scope;
}

async function addProject(client: SupabaseClient, scope: LiveSupabaseScope): Promise<string> {
  const projectId = randomUUID();
  await expectSupabaseOk("sibling project insert", client.from("projects").insert({
    id: projectId,
    workspace_id: scope.workspaceId,
    owner_id: scope.ownerId,
    slug: `schema-behavior-${projectId}`,
    name: "Schema behavior sibling project"
  }));
  return projectId;
}

async function tileSummary(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | null
): Promise<TileSummaryRow[]> {
  const { data, error } = await client.rpc("context_bundle_tile_summary", {
    p_workspace_id: workspaceId,
    p_project_id: projectId
  });
  if (error) throw new Error(`context_bundle_tile_summary: ${error.message}`);
  return (data ?? []) as TileSummaryRow[];
}

function tileMap(rows: TileSummaryRow[]): Map<string, TileSummaryRow> {
  return new Map(rows.map((row) => [row.tile_id, row]));
}

async function integrationSummary(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | null,
  limit: number
): Promise<IntegrationSummaryRow[]> {
  const { data, error } = await client.rpc("integration_router_summary", {
    p_workspace_id: workspaceId,
    p_project_id: projectId,
    p_limit: limit
  });
  if (error) throw new Error(`integration_router_summary: ${error.message}`);
  return (data ?? []) as IntegrationSummaryRow[];
}

function scopedResource(
  scope: LiveSupabaseScope,
  projectId: string | null,
  id = randomUUID()
): { id: string; workspace_id: string; project_id: string | null; owner_id: string; scope: "global" | "project" } {
  return {
    id,
    workspace_id: scope.workspaceId,
    project_id: projectId,
    owner_id: scope.ownerId,
    scope: projectId === null ? "global" : "project"
  };
}

async function seedContextResourceSet(
  client: SupabaseClient,
  scope: LiveSupabaseScope,
  projectId: string | null,
  label: string
): Promise<void> {
  const memory = scopedResource(scope, projectId);
  const document = scopedResource(scope, projectId);
  const skill = scopedResource(scope, projectId);
  const tool = scopedResource(scope, projectId);

  await expectSupabaseOk(`${label} memory insert`, client.from("memories").insert({
    ...memory,
    namespace: "schema.behavioral",
    subject: `${label} memory`,
    content: `${label} memory content`,
    source: "schema-behavioral-disposable"
  }));
  await expectSupabaseOk(`${label} document insert`, client.from("documents").insert({
    ...document,
    source_uri: `local://schema-behavioral/${document.id}`,
    title: `${label} document`,
    content_hash: document.id.replaceAll("-", ""),
    path: `schema-behavioral/${document.id}.md`
  }));
  await expectSupabaseOk(`${label} skill insert`, client.from("skill_packages").insert({
    ...skill,
    name: `${label}-${skill.id}`,
    version: "1.0.0",
    source_uri: `local://schema-behavioral/${skill.id}`,
    source_hash: skill.id.replaceAll("-", ""),
    manifest: { name: `${label}-${skill.id}` }
  }));
  await expectSupabaseOk(`${label} tool insert`, client.from("tool_catalog_entries").insert({
    ...tool,
    namespace: `schema_behavioral_${label}`,
    name: tool.id,
    description: `${label} tool`
  }));
}

describeSupabase("overview rollup RPC behavior on disposable Supabase", () => {
  it("reads real memory-backed rows with workspace, project, and workspace-global scope semantics", async () => {
    const client = createSupabaseTestClient();
    const primary = await makeScope();
    const foreign = await makeScope();
    const siblingProjectId = await addProject(client, primary);

    const baselinePrimary = tileMap(await tileSummary(client, primary.workspaceId, primary.projectId));
    const baselineWorkspace = tileMap(await tileSummary(client, primary.workspaceId, null));

    await seedContextResourceSet(client, primary, primary.projectId, "primary");
    await seedContextResourceSet(client, primary, null, "workspace");
    await seedContextResourceSet(client, primary, siblingProjectId, "sibling");
    await seedContextResourceSet(client, foreign, foreign.projectId, "foreign");

    const olderSoulId = randomUUID();
    const newerSoulId = randomUUID();
    await expectSupabaseOk("older active soul insert", client.from("soul_profiles").insert({
      ...scopedResource(primary, primary.projectId, olderSoulId),
      name: `Primary soul ${olderSoulId}`,
      status: "active",
      updated_at: "2026-08-20T10:00:00.000Z"
    }));
    await expectSupabaseOk("newer active soul insert", client.from("soul_profiles").insert({
      ...scopedResource(primary, siblingProjectId, newerSoulId),
      name: `Workspace soul ${newerSoulId}`,
      status: "active",
      updated_at: "2026-08-20T11:00:00.000Z"
    }));

    const primaryRows = tileMap(await tileSummary(client, primary.workspaceId, primary.projectId));
    const workspaceRows = tileMap(await tileSummary(client, primary.workspaceId, null));
    const siblingRows = tileMap(await tileSummary(client, primary.workspaceId, siblingProjectId));

    for (const tileId of ["memory", "docs", "skills", "tools"]) {
      expect(primaryRows.get(tileId)?.total).toBe((baselinePrimary.get(tileId)?.total ?? 0) + 2);
      expect(workspaceRows.get(tileId)?.total).toBe((baselineWorkspace.get(tileId)?.total ?? 0) + 3);
      expect(siblingRows.get(tileId)?.total).toBe(2);
    }
    expect(primaryRows.get("soul")).toMatchObject({
      total: 1,
      soul_name: `Workspace soul ${newerSoulId}`,
      latest_at: "2026-08-20T11:00:00+00:00"
    });
    expect([...primaryRows.keys()].sort()).toEqual(["docs", "memory", "skills", "soul", "tools"]);
  }, 30_000);

  it("enforces memory RLS and denies both overview RPCs to the anonymous PostgREST role", async () => {
    const client = createSupabaseTestClient();
    const scope = await makeScope();
    const memory = scopedResource(scope, scope.projectId);
    await expectSupabaseOk("RLS probe memory insert", client.from("memories").insert({
      ...memory,
      namespace: "schema.behavioral",
      subject: "anonymous RLS probe",
      content: "must remain hidden from anonymous callers",
      source: "schema-behavioral-disposable"
    }));
    const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!url || !anonKey) throw new Error("Disposable Supabase env disappeared.");
    const anonymous = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const memoryResult = await anonymous.from("memories").select("id").eq("id", memory.id);

    const contextResult = await anonymous.rpc("context_bundle_tile_summary", {
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId
    });
    const integrationResult = await anonymous.rpc("integration_router_summary", {
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_limit: 6
    });

    expect(memoryResult.data).toBeNull();
    expect(memoryResult.error).toMatchObject({ code: "42501" });
    expect(memoryResult.error?.message).toContain("permission denied for function can_read_resource");
    expect(contextResult.data).toBeNull();
    expect(contextResult.error).toMatchObject({ code: "42501" });
    expect(contextResult.error?.message).toContain("permission denied for function context_bundle_tile_summary");
    expect(integrationResult.data).toBeNull();
    expect(integrationResult.error).toMatchObject({ code: "42501" });
    expect(integrationResult.error?.message).toContain("permission denied for function integration_router_summary");
  }, 30_000);

  it("scopes integration rows and tool counts while enforcing the requested page limit", async () => {
    const client = createSupabaseTestClient();
    const primary = await makeScope();
    const foreign = await makeScope();
    const siblingProjectId = await addProject(client, primary);

    const connections = [
      {
        ...scopedResource(primary, null),
        provider: "composio",
        app_slug: `global-${randomUUID()}`,
        display_name: "Global connection",
        updated_at: "2026-08-20T09:00:00.000Z"
      },
      {
        ...scopedResource(primary, primary.projectId),
        provider: "composio",
        app_slug: `primary-old-${randomUUID()}`,
        display_name: "Primary older connection",
        updated_at: "2026-08-20T10:00:00.000Z"
      },
      {
        ...scopedResource(primary, primary.projectId),
        provider: "composio",
        app_slug: `primary-new-${randomUUID()}`,
        display_name: "Primary newer connection",
        updated_at: "2026-08-20T11:00:00.000Z"
      },
      {
        ...scopedResource(primary, siblingProjectId),
        provider: "composio",
        app_slug: `sibling-${randomUUID()}`,
        display_name: "Sibling connection",
        updated_at: "2026-08-20T12:00:00.000Z"
      },
      {
        ...scopedResource(foreign, foreign.projectId),
        provider: "composio",
        app_slug: `foreign-${randomUUID()}`,
        display_name: "Foreign connection",
        updated_at: "2026-08-20T13:00:00.000Z"
      }
    ];
    await expectSupabaseOk("integration connection inserts", client.from("integration_connections").insert(connections));

    const primaryConnectionId = connections[2]!.id;
    const tools = [
      {
        ...scopedResource(primary, primary.projectId),
        integration_connection_id: primaryConnectionId,
        provider: "composio",
        namespace: `primary_${randomUUID()}`,
        name: "primary-one"
      },
      {
        ...scopedResource(primary, primary.projectId),
        integration_connection_id: primaryConnectionId,
        provider: "composio",
        namespace: `primary_${randomUUID()}`,
        name: "primary-two"
      },
      {
        ...scopedResource(primary, null),
        integration_connection_id: primaryConnectionId,
        provider: "composio",
        namespace: `global_${randomUUID()}`,
        name: "workspace-global"
      },
      {
        ...scopedResource(primary, siblingProjectId),
        integration_connection_id: primaryConnectionId,
        provider: "composio",
        namespace: `sibling_${randomUUID()}`,
        name: "sibling"
      },
      {
        ...scopedResource(foreign, foreign.projectId),
        integration_connection_id: primaryConnectionId,
        provider: "composio",
        namespace: `foreign_${randomUUID()}`,
        name: "foreign"
      }
    ];
    await expectSupabaseOk("integration tool inserts", client.from("tool_catalog_entries").insert(tools));

    const firstPage = await integrationSummary(client, primary.workspaceId, primary.projectId, 2);
    expect(firstPage.map((row) => row.display_name)).toEqual([
      "Primary newer connection",
      "Primary older connection"
    ]);
    expect(firstPage[0]?.imported_tool_count).toBe(3);

    const allPrimary = await integrationSummary(client, primary.workspaceId, primary.projectId, 100);
    expect(allPrimary.map((row) => row.display_name)).toEqual([
      "Primary newer connection",
      "Primary older connection",
      "Global connection"
    ]);
    expect(allPrimary[0]?.imported_tool_count).toBe(3);

    const allWorkspace = await integrationSummary(client, primary.workspaceId, null, 100);
    expect(allWorkspace.map((row) => row.display_name)).toEqual([
      "Sibling connection",
      "Primary newer connection",
      "Primary older connection",
      "Global connection"
    ]);
    expect(allWorkspace.find((row) => row.id === primaryConnectionId)?.imported_tool_count).toBe(4);

    const clampedPage = await integrationSummary(client, primary.workspaceId, primary.projectId, 0);
    expect(clampedPage.map((row) => row.display_name)).toEqual(["Primary newer connection"]);
  }, 30_000);
});
