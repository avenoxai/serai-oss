"use client";

import { Brain, CheckCircle2, KeyRound, ScanSearch, ShieldCheck, UserCheck } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { Mem0ConnectCard } from "@/components/ui-bits/mem0-connect-card";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useDashboardQuery } from "@/lib/query/hooks";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { relativeMinAgo } from "@/lib/format";
import type { MemoryDashboard } from "@/lib/dao/memory-page";

const SCAN_TARGETS = [
  "$HOME/.claude/CLAUDE.md",
  "$REPO/CLAUDE.md",
  "$REPO/docs/**",
  "$REPO/.serai/**"
];

const EXCLUDE_GLOBS = ["**/.env*", "**/.mcp.json", "**/secrets/**", "**/*.pem", "**/*.key"];

function MemoryPending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Memory Provider" subtitle="Durable, scoped memory the hub serves back to every agent." />
      <TableSkeleton rows={8} cols={5} />
    </SurfacePageSkeleton>
  );
}

export function MemoryPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<MemoryDashboard>("memory", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  // Zero-workspace accounts resolve scope.workspaceId to null, which disables the query (it stays
  // isPending forever); render an empty state instead of an infinite skeleton.
  if (!scope.workspaceId) return <PageHeader title="Memory Provider" subtitle="Workspace scope is required." />;
  if (query.isPending) return <MemoryPending />;
  if (query.isError || !query.data) {
    const message = query.error instanceof Error ? query.error.message : "Memory data unavailable.";
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Memory Provider" subtitle="Durable, scoped memory the hub serves back to every agent." />
        <DataStatePanel state={dataStateFromErrorMessage(message)} title="Memory unavailable" />
      </div>
    );
  }

  const { connection, candidates, stats, totalMemories, offloadPolicy } = query.data.data;

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
      <PageHeader
        title="Memory Provider"
        subtitle="Mem0 owns MVP memory quality while Serai owns account bootstrap, key custody, scope, receipts, and owner claim."
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {stats.map((stat) => (
          <StatTile
            key={stat.label}
            icon={stat.label === "Custody" ? KeyRound : stat.label === "Offloaded" ? UserCheck : Brain}
            label={stat.label}
            value={stat.value}
            caption={stat.detail}
          />
        ))}
      </section>

      <section className="grid grid-cols-1 gap-5 xl:grid-cols-[0.9fr_1.1fr]">
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Brain />
              Agent Account
            </CardTitle>
            <CardDescription>
              The agent signs up fast, Serai stores the key as a vault reference, and the human owner can claim the same account later.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {connection ? (
              <div className="rounded-lg border border-border bg-background p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Provider Connection
                    </p>
                    <h3 className="mt-1 text-sm font-semibold text-foreground">
                      {connection.agentDisplayName} via {connection.provider}
                    </h3>
                  </div>
                  <StatusPill tone={connection.status === "ready" ? "healthy" : "pending"} withDot>
                    {connection.status}
                  </StatusPill>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-3 text-xs md:grid-cols-2">
                  <div>
                    <p className="text-muted-foreground">Agent caller</p>
                    <code className="font-mono text-foreground">{connection.agentCaller}</code>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Key preview</p>
                    <code className="font-mono text-foreground">{connection.keyPreview}</code>
                  </div>
                  <div className="md:col-span-2">
                    <p className="text-muted-foreground">Credential ref</p>
                    <code className="break-all font-mono text-foreground">{connection.credentialRef}</code>
                  </div>
                  <div className="md:col-span-2">
                    <p className="text-muted-foreground">Provider ref</p>
                    <code className="break-all font-mono text-foreground">{connection.providerConnectionRef}</code>
                  </div>
                </div>
              </div>
            ) : (
              <EmptyState
                className="border-0 shadow-none"
                title="No memory provider connection yet"
                description={<>The first agent that runs <code className="font-mono">hub connect</code> claims a mem0 namespace and a vault-backed key.</>}
              />
            )}

            {connection ? (
              <div className="grid grid-cols-1 gap-3">
                <div className="rounded-lg border border-border bg-muted/30 p-4">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Agent Bootstrap
                  </p>
                  <code className="mt-2 block overflow-x-auto whitespace-nowrap rounded-md bg-background p-3 font-mono text-xs text-foreground">
                    {connection.bootstrapCommand}
                  </code>
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-4">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Owner Claim
                  </p>
                  <code className="mt-2 block overflow-x-auto whitespace-nowrap rounded-md bg-background p-3 font-mono text-xs text-foreground">
                    {connection.claimCommand}
                  </code>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ScanSearch />
              First-Run Offload
            </CardTitle>
            <CardDescription>
              Agents start by loading useful existing context into mem0 so the first real task does not begin from empty recall.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm leading-relaxed text-muted-foreground">
              Scan the user's local notes, project docs, and prior receipts. Anything with a receipt-grade source is a candidate for promotion to mem0; anything secret-shaped is excluded.
            </p>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="rounded-lg border border-border bg-background p-4">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Scan Targets
                </p>
                <div className="mt-3 flex flex-col gap-2">
                  {SCAN_TARGETS.map((target) => (
                    <code key={target} className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs text-foreground">
                      {target}
                    </code>
                  ))}
                </div>
              </div>
              <div className="rounded-lg border border-border bg-background p-4">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Exclusions
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {EXCLUDE_GLOBS.map((glob) => (
                    <Badge key={glob} variant="secondary">
                      {glob}
                    </Badge>
                  ))}
                </div>
              </div>
            </div>

            <Separator />

            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {offloadPolicy.map((item) => (
                <div
                  key={item}
                  className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                >
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground" />
                  <span>{item}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </section>

      <Mem0ConnectCard connected={Boolean(connection)} />

      <Card className="rounded-lg shadow-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CheckCircle2 />
            Seed Memories
          </CardTitle>
          <CardDescription>
            Receipt-backed candidates gathered from the current system and routed through the mem0 provider.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {candidates.length === 0 ? (
            <EmptyState
              className="border-0 shadow-none"
              title="No offload candidates recorded yet"
              description="They appear here once an agent runs the first-run offload scan and writes receipt-backed memory rows."
            />
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Namespace</TableHead>
                    <TableHead>Subject</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Confidence</TableHead>
                    <TableHead>Origin</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {candidates.map((candidate) => (
                    <TableRow key={candidate.id}>
                      <TableCell>
                        <code className="font-mono text-xs">{candidate.namespace}</code>
                      </TableCell>
                      <TableCell>
                        <div className="max-w-xl">
                          <p className="text-sm font-medium text-foreground">{candidate.subject}</p>
                          <p className="mt-1 text-xs text-muted-foreground">{candidate.content}</p>
                        </div>
                      </TableCell>
                      <TableCell>
                        <StatusPill tone={candidate.status === "promoted" ? "committed" : "pending"} withDot>
                          {candidate.status}
                        </StatusPill>
                      </TableCell>
                      <TableCell>{Math.round(candidate.confidence * 100)}%</TableCell>
                      <TableCell>
                        <code className="font-mono text-xs text-muted-foreground">{candidate.originPath}</code>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {connection ? (
                <p className="mt-4 text-xs text-muted-foreground">
                  {totalMemories} total memories ·{" "}
                  {connection.updatedMinAgo > 0 ? `Last synced ${relativeMinAgo(connection.updatedMinAgo)}` : "Never synced"}.
                </p>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
