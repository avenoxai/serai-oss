import { OpsStatusBoard } from "@/components/board/ops-status-board";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { authorizeWebViewer } from "@/lib/actor-auth";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromServerCookies } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { buildLocalOpsStatus as buildOpsStatus } from "../../api/ops-status/adapter";

export const dynamic = "force-dynamic";

function observedCommit(): string | undefined {
  return process.env.SERAI_COMMIT?.trim() || process.env.GIT_SHA?.trim() || process.env.VERCEL_GIT_COMMIT_SHA?.trim() || undefined;
}

export default async function OpsPage() {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, await scopeFromServerCookies());
  const store = await loadRuntimeStoreSnapshot(scope, {
    sections: ["kernel", "execution", "receipts", "retrieval"]
  });
  await authorizeWebViewer(db, store.snapshot(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  });
  const now = new Date().toISOString();
  const rows = await buildOpsStatus(store, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    now,
    serving: { online: true, checkedAt: now, observedCommit: observedCommit() },
    readiness: db.kind === "supabase"
      ? { status: "ready", checkedAt: now, reason: "Authenticated store read succeeded." }
      : { status: "unknown", checkedAt: now, reason: "Demo mode does not probe Supabase readiness." }
  });

  const worst = rows.some((row) => row.status === "red") ? "red"
    : rows.some((row) => row.status === "amber") ? "amber"
      : rows.some((row) => row.status === "unknown") ? "unknown"
        : "green";
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Operations status"
        subtitle="Six bounded signals. Unknown is deliberately separate from unhealthy; each row carries one drill-down."
        actions={<StatusPill tone={worst === "green" ? "healthy" : worst === "red" ? "destructive" : worst === "amber" ? "pending" : "neutral"} withDot>{worst}</StatusPill>}
      />
      <OpsStatusBoard rows={rows} />
    </div>
  );
}
