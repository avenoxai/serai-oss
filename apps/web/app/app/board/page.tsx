import { notFound } from "next/navigation";
import { isBoardEnabled } from "../../api/board/availability";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { PageHeader } from "@/components/ui-bits/page-header";
import { SituationBoard } from "@/components/board/situation-board";
import { authorizeWebViewer } from "@/lib/actor-auth";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromServerCookies } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { buildLocalAttentionItems as buildAttentionItems, buildLocalBoardSnapshot } from "../../api/board/adapter";

export const dynamic = "force-dynamic";

export default async function BoardPage() {
  if (!isBoardEnabled()) notFound();
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, await scopeFromServerCookies());
  const store = await loadRuntimeStoreSnapshot(scope, {
    sections: ["kernel", "execution", "approvals", "capabilities", "skills", "worklog", "receipts", "retrieval"]
  });
  const auth = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  });
  const boardScope = { workspaceId: scope.workspaceId, projectId: scope.projectId };
  const attention = await buildAttentionItems(store, boardScope);
  const snapshot = buildLocalBoardSnapshot(store, boardScope, {
    source: db.kind === "supabase" ? "supabase" : "demo",
    attention
  });

  return (
    <div className="mx-auto w-full max-w-[1500px] space-y-6">
      <PageHeader
        title="Situation board"
        subtitle="One spatial view of what needs you, what is moving, what is stuck, what changed, and whether the system is trustworthy."
        actions={<StatusPill tone={snapshot.source === "supabase" ? "healthy" : "neutral"} withDot>{snapshot.source}</StatusPill>}
      />
      <SituationBoard snapshot={snapshot} actorId={auth.actorId} />
    </div>
  );
}
