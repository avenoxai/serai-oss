"use client";

import { Copy, Hash, History, UserCheck } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { NumberedSteps, SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";
import type { ReceiptDashboard } from "@/lib/dao/dashboard";
import { dataStateFromThrown } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";

type ReceiptStatus = ReceiptDashboard["receipts"][number]["status"];

function receiptStatusTone(status: ReceiptStatus): StatusPillTone {
  if (status === "executed") return "committed";
  if (status === "planned") return "pending";
  return "destructive";
}

function receiptStatusLabel(status: ReceiptStatus): string {
  if (status === "executed") return "Recorded";
  if (status === "planned") return "Planned";
  if (status === "blocked") return "Blocked";
  return "Failed";
}

function copyReceiptHash(hash: string) {
  if (typeof navigator === "undefined" || !navigator.clipboard) return;
  void navigator.clipboard.writeText(hash);
}

function ReceiptsPendingState() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Receipts" subtitle="Append-only ledger of every tool call the hub witnessed." />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}

export function ReceiptsErrorState({ error }: { error: unknown }) {
  const state = dataStateFromThrown(error);
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader title="Receipts" subtitle="Append-only ledger of every tool call the hub witnessed." />
      <DataStatePanel state={state} title="Receipts unavailable" />
    </div>
  );
}

export function ReceiptsPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<ReceiptDashboard>("receipts", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) {
    return <PageHeader title="Receipts" subtitle="Workspace scope is required." />;
  }

  if (query.isPending) {
    return <ReceiptsPendingState />;
  }

  if (query.isError) {
    return <ReceiptsErrorState error={query.error} />;
  }

  const { receipts } = query.data.data;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Receipts"
        subtitle="Hash-linked audit trail for hub-routed and observed tool calls."
      />

      <SurfaceHero
        title="Hub-routed actions leave hashes"
        subtitle="Receipts record what the hub observed: actor, tool, scope, payload hashes, and outcomes. They support audit and rollback planning when paired with the relevant version or checkpoint records."
        status={{ tone: "pending", label: "Bounded window" }}
        tiles={[
          {
            icon: Hash,
            title: "Hash-linked",
            subtitle: "Each record carries hash fields for audit checks."
          },
          {
            icon: UserCheck,
            title: "Attributed",
            subtitle: "Actor, surface, scope, and tool are captured with the record."
          },
          {
            icon: History,
            title: "Version-aware",
            subtitle: "Rollback depends on version or checkpoint support for the resource."
          }
        ]}
      />

      <NumberedSteps
        steps={[
          {
            title: "Route through the hub",
            description: "Hub-routed calls use planned and attempt receipt records before the executor, then final or error receipts afterward."
          },
          {
            title: "Audit the outcome",
            description: "The hub records outcome metadata and dashboards derive status from those receipt records.",
            lang: "bash",
            code: "hub receipts --limit 10 --json"
          },
          {
            title: "Plan supported rollbacks",
            description: "Use receipts with version and checkpoint records to build rollback plans for resources that support restore."
          }
        ]}
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">Latest 50 receipts</CardTitle>
            <p className="text-xs text-muted-foreground">
              This page shows a bounded window of up to 50 newest receipts. Use the CLI command above to query the ledger directly.
            </p>
          </div>
          <Badge variant="outline" className="text-[10px]">{receipts.length} shown</Badge>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Hash</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Age</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {receipts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                    No receipts recorded in this workspace yet.
                  </TableCell>
                </TableRow>
              ) : (
                receipts.map((receipt) => (
                  <TableRow key={receipt.id}>
                    <TableCell className="font-mono text-xs">
                      <span className="inline-flex max-w-[220px] items-center gap-2">
                        <span className="truncate" title={receipt.hash}>{receipt.hash}</span>
                        <button
                          type="button"
                          aria-label={`Copy receipt hash ${receipt.hash}`}
                          title={receipt.hash}
                          data-receipt-hash={receipt.hash}
                          onClick={() => copyReceiptHash(receipt.hash)}
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:text-foreground"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="flex items-center gap-2">
                        <AgentIcon surface={receipt.actorSurface} size="sm" />
                        <span>{receipt.actorDisplayName}</span>
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{receipt.toolName}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{receipt.scope}</TableCell>
                    <TableCell>
                      <StatusPill tone={receiptStatusTone(receipt.status)}>
                        {receiptStatusLabel(receipt.status)}
                      </StatusPill>
                    </TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">
                      {receipt.ageMinAgo}m ago
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
