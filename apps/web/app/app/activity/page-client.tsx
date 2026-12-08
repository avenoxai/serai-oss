"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { RedactedWarRoomSnapshot, RunTimeline } from "@serai/core";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";
import { cn } from "@/lib/utils";
import { WarRoomAuthNotice } from "./auth-notice";
import type { ActivityView } from "./page";
import { RunHistory } from "./run-history";
import { TaskComposer } from "./task-composer";
import { WarRoomLive } from "./war-room-live";

type ActivityDashboard = {
  source: "demo" | "supabase";
  timeline: RunTimeline;
};

type WarRoomSnapshotResponse =
  | { snapshot: RedactedWarRoomSnapshot; actorId: string; ownedSeatId: string | null }
  | { error: string };

export type ActivityPageClientProps = {
  actorId?: string;
  ownedSeatId?: string | null;
};

const SUBTITLE =
  "Live multi-seat workflow across every connected agent, and the durable run timeline behind it. Cross-seat inputs are redacted to the safe envelope.";

function resolveView(raw: string | null): ActivityView {
  return raw === "history" ? "history" : "live";
}

function ViewTabs({ view }: { view: ActivityView }) {
  const tabs: Array<{ id: ActivityView; label: string; href: string }> = [
    { id: "live", label: "Live", href: "/activity" },
    { id: "history", label: "History", href: "/activity?view=history" }
  ];
  return (
    <div
      className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/30 p-1"
      aria-label="Activity views"
    >
      {tabs.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.id === view ? "page" : undefined}
          className={cn(
            "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
            tab.id === view
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          {tab.label}
        </Link>
      ))}
    </div>
  );
}

// Mount the non-coder intake valve (Gap 1) above the view tabs so it is visible on both the Live
// and History tabs. Reads scope from the hub-scope context; renders only once a workspace+project
// scope is resolved (the composer needs both to POST a scoped mutation).
function ComposerSlot({ actorId, ownedSeatId }: ActivityPageClientProps) {
  const scope = useHubScope();
  if (!scope.workspaceId || !scope.projectId) return null;
  return (
    <TaskComposer
      workspaceId={scope.workspaceId}
      projectId={scope.projectId}
      actorId={actorId ?? ""}
      ownedSeatId={ownedSeatId ?? null}
    />
  );
}

function Frame({
  view,
  actorId,
  ownedSeatId,
  children
}: ActivityPageClientProps & { view: ActivityView; children: React.ReactNode }) {
  return (
    <div className="space-y-8">
      <PageHeader title="Activity" subtitle={SUBTITLE} />
      <ComposerSlot actorId={actorId} ownedSeatId={ownedSeatId} />
      <ViewTabs view={view} />
      {children}
    </div>
  );
}

function ActivitySkeleton() {
  return (
    <SurfacePageSkeleton>
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

function firstParam(searchParams: URLSearchParams, key: string): string | undefined {
  const value = searchParams.get(key);
  return value && value.trim() ? value : undefined;
}

function HistoryView() {
  const scope = useHubScope();
  const searchParams = useSearchParams();
  const queryParams = useMemo(
    () => ({
      runId: firstParam(searchParams, "runId") ?? firstParam(searchParams, "run"),
      sessionId: firstParam(searchParams, "sessionId"),
      surface: firstParam(searchParams, "surface"),
      sinceSequence: firstParam(searchParams, "sinceSequence") ?? null,
      limit: 100
    }),
    [searchParams]
  );
  const query = useDashboardQuery<ActivityDashboard>(
    "activity",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId },
    queryParams
  );

  if (!scope.workspaceId) {
    return (
      <DataStatePanel
        state={dataStateFromErrorMessage("Workspace scope is required.")}
        title="Activity data could not be loaded"
      />
    );
  }
  if (query.isPending) return <ActivitySkeleton />;
  if (query.isError) {
    return (
      <DataStatePanel
        state={dataStateFromErrorMessage(query.error.message)}
        title="Activity data could not be loaded"
      />
    );
  }
  return <RunHistory timeline={query.data.data.timeline} />;
}

type LiveSnapshotState = { selectionKey: string } & (
  | { status: "pending" }
  | { status: "ready"; snapshot: RedactedWarRoomSnapshot; actorId: string }
  | { status: "error"; error: { status: number; message: string } }
);

function LiveView() {
  const scope = useHubScope();
  const selectionKey = JSON.stringify([scope.workspaceId, scope.projectId || null]);
  const [loaded, setLoaded] = useState<LiveSnapshotState | null>(null);
  // Scope ownership applies during render, before passive effects can clear old data.
  // Keep the snapshot and its actor together so a late read cannot mix identities.
  const current = loaded?.selectionKey === selectionKey ? loaded : null;
  const snapshot = current?.status === "ready" ? current.snapshot : null;
  const actorId = current?.status === "ready" ? current.actorId : undefined;
  const error = !scope.workspaceId
    ? { status: 400, message: "Workspace scope is required." }
    : current?.status === "error" ? current.error : null;
  const pending = Boolean(scope.workspaceId) && (!current || current.status === "pending");

  useEffect(() => {
    if (!scope.workspaceId) {
      setLoaded(null);
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams({
      workspaceId: scope.workspaceId,
      maxEvents: "250"
    });
    if (scope.projectId) params.set("projectId", scope.projectId);

    setLoaded({ selectionKey, status: "pending" });
    fetch(`/api/war-room/snapshot?${params.toString()}`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => ({}))) as WarRoomSnapshotResponse;
        if (!response.ok || !("snapshot" in body)) {
          const message = "error" in body ? body.error : `Snapshot request failed with status ${response.status}`;
          throw Object.assign(new Error(message), { status: response.status });
        }
        // Cancellation can happen while response.json() is still settling.
        if (controller.signal.aborted) return;
        setLoaded({ selectionKey, status: "ready", snapshot: body.snapshot, actorId: body.actorId });
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        const status =
          typeof caught === "object" && caught !== null && "status" in caught && typeof caught.status === "number"
            ? caught.status
            : 400;
        setLoaded({
          selectionKey,
          status: "error",
          error: { status, message: caught instanceof Error ? caught.message : String(caught) }
        });
      });

    return () => controller.abort();
  }, [scope.projectId, scope.workspaceId, selectionKey]);

  if (pending) return <ActivitySkeleton />;
  if (error) {
    if (error.status === 401 || error.status === 403) {
      return <WarRoomAuthNotice status={error.status} />;
    }
    return (
      <DataStatePanel
        state={dataStateFromErrorMessage(error.message)}
        title="Live activity data could not be loaded"
      />
    );
  }
  if (!snapshot) {
    return (
      <DataStatePanel
        state={dataStateFromErrorMessage("Live activity snapshot is unavailable.")}
        title="Live activity data could not be loaded"
      />
    );
  }
  return <WarRoomLive initialSnapshot={snapshot} projectId={snapshot.projectId} actorId={actorId} />;
}

export function ActivityPageClient({ actorId, ownedSeatId }: ActivityPageClientProps = {}) {
  const searchParams = useSearchParams();
  const view = resolveView(searchParams.get("view"));

  return (
    <Frame view={view} actorId={actorId} ownedSeatId={ownedSeatId}>
      {view === "history" ? <HistoryView /> : <LiveView />}
    </Frame>
  );
}
