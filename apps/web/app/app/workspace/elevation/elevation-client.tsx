"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { networkErrorNotice } from "@/lib/mutation-notice";
import type { OwnerElevationDashboard } from "@/lib/dao/owner-elevation";
import { useDashboardQuery } from "@/lib/query/hooks";
import { hubKeys } from "@/lib/query/keys";
import { scopeKeyOf } from "@/lib/scope-key";

// Human blurb for each tier so the owner understands what they are handing over.
const TIER_BLURB: Record<string, string> = {
  build: "Create & rename projects/workspaces.",
  admin: "Build + manage members and seats.",
  root: "Full sudo — everything the owner can do (delete & mint still need per-action approval)."
};

function ElevationSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Owner Elevation" subtitle="Temporary owner elevation grants for governed work." />
      <CardGridSkeleton count={3} />
    </SurfacePageSkeleton>
  );
}

type ScopedElevationData = { scopeKey: string; data: OwnerElevationDashboard };

export function ElevationClient({ initialData }: { initialData?: OwnerElevationDashboard }) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);
  const query = useDashboardQuery<OwnerElevationDashboard>(
    "elevation",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );
  const [data, setData] = useState<ScopedElevationData | null>(
    initialData ? { scopeKey, data: initialData } : null
  );
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();

  // Clear the local shadow on scope change so the cross-scope transition shows the skeleton
  // instead of the previous workspace's owner-elevation (sudo) grants until the query resolves.
  useEffect(() => {
    setData(null);
  }, [scope.workspaceId, scope.projectId]);

  useEffect(() => {
    if (!query.data?.data) return;
    setData({ scopeKey, data: query.data.data });
    // Do NOT clear the notice here — a mutation's invalidate() refetch resolves into this effect
    // and would wipe the success notice the mutation just set (the timer below dismisses it).
  }, [query.data, scopeKey]);

  // Auto-dismiss the status notice after 5s; mutations clear it on start.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  function invalidateElevation() {
    const queryScope = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "elevation") });
  }

  async function send(method: "POST" | "DELETE", payload: Record<string, unknown>, busyKey: string, ok: string) {
    setNotice(undefined);
    setBusy(busyKey);
    try {
      const response = await fetch("/api/owner-elevation", {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      const result = (await response.json()) as { data?: OwnerElevationDashboard; error?: string };
      if (!response.ok || !result.data) {
        setNotice(result.error ?? "Owner-elevation update failed.");
        return;
      }
      setData({ scopeKey, data: result.data });
      invalidateElevation();
      setNotice(ok);
    } catch (error) {
      // A thrown fetch (offline/DNS/abort) on a sudo grant/revoke must not be silent.
      setNotice(networkErrorNotice(error, "Owner-elevation update failed — please retry."));
    } finally {
      setBusy(undefined);
    }
  }

  function grant(actorId: string, tier: string) {
    void send("POST", { targetActorId: actorId, tier }, `${actorId}:${tier}`, `Sudo mode set to ${tier}.`);
  }

  function revoke(grantId: string, actorId: string) {
    void send("DELETE", { grantId, reason: "disabled from owner-elevation page" }, `${actorId}:revoke`, "Sudo mode disabled.");
  }

  const currentData = data?.scopeKey === scopeKey ? data.data : (query.data?.data ?? null);

  if (!scope.workspaceId) {
    return <PageHeader title="Owner Elevation" subtitle="Workspace scope is required." />;
  }
  if (!currentData && query.isPending) return <ElevationSkeleton />;
  if (!currentData && query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Owner Elevation" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Owner elevation data could not be loaded"
        />
      </div>
    );
  }
  if (!currentData) return <ElevationSkeleton />;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Owner Elevation"
        subtitle="Hand a connected agent account-owner-level powers ('sudo mode'). Persistent until revoked; destructive and identity actions still require a per-action approval."
        actions={<Badge variant="outline" className="text-[10px]">{currentData.agents.length} agents</Badge>}
      />

      {!currentData.canManage && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <ShieldAlert className="h-4 w-4" />
          Only the workspace owner can grant or revoke elevation. You can view the current posture below.
        </p>
      )}
      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}

      <section className="rounded-xl border border-border bg-card shadow">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Agents</h2>
          <Badge variant="outline" className="text-[10px]">
            {currentData.agents.filter((agent) => agent.enabled).length} elevated
          </Badge>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead>Sudo mode</TableHead>
              <TableHead>Capabilities</TableHead>
              <TableHead>Manage</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {currentData.agents.map((agent) => (
              <TableRow key={agent.actorId}>
                <TableCell>
                  <p className="text-xs font-medium text-foreground">{agent.label}</p>
                  <p className="font-mono text-[10px] text-muted-foreground">
                    {agent.actorId} · {agent.surface}
                  </p>
                </TableCell>
                <TableCell>
                  <StatusPill tone={agent.enabled ? "live" : "neutral"}>
                    {agent.enabled ? `on · ${agent.tier}` : "off"}
                  </StatusPill>
                </TableCell>
                <TableCell>
                  {agent.capabilities.length > 0 ? (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {agent.capabilities.length} capabilities
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8"
                          disabled={!currentData.canManage || busy?.startsWith(agent.actorId)}
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {agent.enabled ? "Change tier" : "Enable"}
                          <ChevronDown className="h-3.5 w-3.5" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="w-72">
                        {currentData.tiers.map((tier) => (
                          <DropdownMenuItem
                            key={tier}
                            disabled={tier === agent.tier}
                            onSelect={() => grant(agent.actorId, tier)}
                          >
                            <span className="flex flex-col">
                              <span className="font-medium">{tier}</span>
                              <span className="text-[10px] text-muted-foreground">{TIER_BLURB[tier]}</span>
                            </span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8"
                      disabled={!currentData.canManage || !agent.enabled || !agent.activeGrantId || busy?.startsWith(agent.actorId)}
                      onClick={() => agent.activeGrantId && revoke(agent.activeGrantId, agent.actorId)}
                    >
                      <ShieldOff className="h-3.5 w-3.5" />
                      Disable
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
    </div>
  );
}
