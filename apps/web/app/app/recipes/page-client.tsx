"use client";

import { FileCheck2, GitBranch, Play, ScrollText, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { RecipesDashboard } from "@/lib/dao/recipes";
import { useDashboardQuery } from "@/lib/query/hooks";
import RecipesLoading from "./loading";

function readinessTone(status?: string): StatusPillTone {
  if (status === "ready") return "healthy";
  if (status === "needs_approval") return "pending";
  return "destructive";
}

export function RecipesPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<RecipesDashboard>("recipes", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  if (!scope.workspaceId) return <PageHeader title="Recipes" subtitle="Workspace scope is required." />;
  if (query.isPending) return <RecipesLoading />;
  if (query.isError) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Recipes"
          subtitle="Versioned capability contracts that package repeatable work without letting the hub execute hidden steps."
        />
        <DataStatePanel state={dataStateFromErrorMessage(query.error.message)} />
      </div>
    );
  }

  const dashboard = query.data.data;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Recipes"
        subtitle="Versioned capability contracts that package repeatable work without letting the hub execute hidden steps."
      />

      <SurfaceHero
        title="Reusable, governed workflows"
        subtitle="Recipes validate parameters, check connectors and skills, then create a run plan for the connected agent to execute through normal approvals and receipts."
        status={{ tone: dashboard.stats.blocked > 0 ? "pending" : "live", label: `${dashboard.stats.recipes} recipes` }}
        tiles={[
          { icon: ScrollText, title: "Typed", subtitle: "Params, outputs, steps, and target surfaces are explicit." },
          { icon: ShieldCheck, title: "Gated", subtitle: "Missing connectors and approval gates are visible before run start." },
          { icon: GitBranch, title: "Versioned", subtitle: "Published recipe versions stay immutable." }
        ]}
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
        <StatTile icon={ScrollText} label="Recipes" value={String(dashboard.stats.recipes)} caption={dashboard.source} />
        <StatTile icon={FileCheck2} label="Published" value={String(dashboard.stats.published)} caption="Immutable current versions" />
        <StatTile icon={ShieldCheck} label="Approval gates" value={String(dashboard.stats.approvals)} caption="Human-in-loop before execution" />
        <StatTile icon={Play} label="Blocked" value={String(dashboard.stats.blocked)} caption="Missing readiness prerequisites" />
      </section>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <CardTitle className="text-base">Capability Recipes</CardTitle>
          <Badge variant="outline" className="text-[10px]">plan-only</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Recipe</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>Readiness</TableHead>
                <TableHead>Requirements</TableHead>
                <TableHead>Run Plans</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dashboard.rows.length ? dashboard.rows.map(({ recipe, version, readiness, recentPlans }) => (
                <TableRow key={recipe.id}>
                  <TableCell>
                    <div className="flex max-w-[320px] flex-col gap-1">
                      <span className="font-medium">{recipe.title}</span>
                      <span className="text-xs text-muted-foreground">{recipe.purpose}</span>
                      <code className="text-[11px] text-muted-foreground">{recipe.slug}</code>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col gap-1">
                      <StatusPill tone={recipe.status === "published" ? "healthy" : "pending"}>{recipe.status}</StatusPill>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        v{version?.versionNumber ?? "-"} {version?.manifestHash.slice(0, 8) ?? ""}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={readinessTone(readiness?.status)} withDot>{readiness?.status ?? "blocked"}</StatusPill>
                  </TableCell>
                  <TableCell>
                    <dl className="grid min-w-[260px] grid-cols-[88px_1fr] gap-x-2 gap-y-1 text-[11px]">
                      <dt className="text-muted-foreground">tools</dt>
                      <dd>{version?.manifest.requiredTools?.map((tool) => tool.name).join(", ") || "none"}</dd>
                      <dt className="text-muted-foreground">connectors</dt>
                      <dd>{version?.manifest.requiredConnectors?.map((connector) => connector.appSlug ?? connector.provider).join(", ") || "none"}</dd>
                      <dt className="text-muted-foreground">skills</dt>
                      <dd>{version?.manifest.requiredSkills?.join(", ") || "none"}</dd>
                      <dt className="text-muted-foreground">signals</dt>
                      <dd>{readiness?.checks.slice(0, 3).map((check) => `${check.ref}: ${check.status}`).join("; ") || "none"}</dd>
                    </dl>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-[220px] flex-col gap-1 text-xs">
                      {recentPlans.length ? recentPlans.map((plan) => (
                        <span key={plan.id} className="font-mono text-muted-foreground">
                          {plan.status} / {plan.runId.slice(0, 8)}
                        </span>
                      )) : (
                        <span className="text-muted-foreground">No run plans yet</span>
                      )}
                      <code className="mt-1 block break-all text-[11px] text-muted-foreground">
                        hub recipes plan-run --slug {recipe.slug} --input {'{"branch":"main"}'}
                      </code>
                    </div>
                  </TableCell>
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={5} className="text-sm text-muted-foreground">
                    No recipes are published in this workspace yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
