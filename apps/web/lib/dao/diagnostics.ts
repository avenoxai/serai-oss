import {
  type AgentSurface,
  type DiagnosticsBundle,
  type PolicyTimeline,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStore(scope);
}

export type DiagnosticsDaoInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  runId?: string;
  sessionId?: string;
  surface?: AgentSurface;
  limit?: number;
};

export async function diagnosticsRecord(
  input: DiagnosticsDaoInput
): Promise<{ source: "demo" | "supabase"; bundle: DiagnosticsBundle; receipt: ToolCallReceipt; timeline: PolicyTimeline }> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  // T1-17: creating a diagnostics bundle is a durable write (bundle row + receipt), so it
  // requires a write-capable role — membership alone (viewer/operator) only earns reads.
  const { actorId } = await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  const result = store.createDiagnosticsBundle({
    workspaceId,
    projectId,
    runId: input.runId,
    sessionId: input.sessionId,
    actorId,
    surface: input.surface,
    createdBy: actorId,
    redactionPolicy: "support_safe",
    limit: input.limit
  });
  await flushRuntimeStore(store);
  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    ...result
  };
}
