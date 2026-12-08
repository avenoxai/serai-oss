import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { hasSupabaseRuntimeEnv } from "../../src/supabase-store.js";

export interface LiveSupabaseScope {
  workspaceId: string;
  projectId: string;
  actorId: string;
  ownerId: string;
  cleanup: () => Promise<void>;
}

export function hasDisposableSupabaseEnv() {
  if (!hasSupabaseRuntimeEnv()) return false;
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const local = url.includes("127.0.0.1") || url.includes("localhost");
  return local || process.env.SERAI_ALLOW_SHARED_SUPABASE_SMOKE === "1";
}

export function createSupabaseTestClient(): SupabaseClient {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase integration test env disappeared.");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

export async function expectSupabaseOk(label: string, result: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await result;
  if (error) throw new Error(`${label}: ${error.message}`);
}

export async function createAuthUser(client: SupabaseClient, prefix: string): Promise<string> {
  const { data, error } = await client.auth.admin.createUser({
    email: `${prefix}-${randomUUID()}@example.invalid`,
    password: "FAKE_TEST_PASSWORD_1234567890!",
    email_confirm: true,
    user_metadata: { name: "Serai live backstop test user", seeded: true }
  });
  if (error) throw new Error(`auth user create: ${error.message}`);
  if (!data.user?.id) throw new Error("auth user create: missing user id");
  return data.user.id;
}

export async function createIsolatedLiveScope(client = createSupabaseTestClient()): Promise<LiveSupabaseScope> {
  const runId = randomUUID();
  const ownerId = await createAuthUser(client, "live-backstop");
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const actorId = randomUUID();

  await expectSupabaseOk("live workspace insert", client.from("workspaces").insert({
    id: workspaceId,
    owner_id: ownerId,
    slug: `live-${runId}`,
    name: "Live Supabase backstop workspace"
  }));
  await expectSupabaseOk("live project insert", client.from("projects").insert({
    id: projectId,
    workspace_id: workspaceId,
    owner_id: ownerId,
    slug: `project-${runId}`,
    name: "Live Supabase backstop project"
  }));
  await expectSupabaseOk("live actor insert", client.from("agent_identities").insert({
    id: actorId,
    workspace_id: workspaceId,
    project_id: projectId,
    owner_id: ownerId,
    scope: "project",
    surface: "codex",
    label: `live-backstop-${runId}`,
    runtime_family: "coding-agent",
    connection_mode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write", "approval-request"],
    display_name: "Live Supabase Backstop Agent",
    external_subject: `live-backstop-${runId}`,
    metadata: { runId }
  }));

  return {
    workspaceId,
    projectId,
    actorId,
    ownerId,
    cleanup: async () => {
      await client.from("workspaces").delete().eq("id", workspaceId).then(() => undefined, () => undefined);
      await client.auth.admin.deleteUser(ownerId).then(() => undefined, () => undefined);
    }
  };
}
