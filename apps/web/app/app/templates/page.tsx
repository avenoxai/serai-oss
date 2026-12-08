import { Boxes, Database, FileText, PackageOpen, PlugZap, Workflow } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { listTemplatesForWeb } from "@/lib/dao/templates";
import { scopeFromServerCookies } from "@/lib/request-scope";
import { TemplateInstallSheet } from "./template-install-sheet";

export const dynamic = "force-dynamic";

function installTone(status: string): StatusPillTone {
  if (status === "installed") return "healthy";
  if (status === "failed") return "destructive";
  return "pending";
}

export default async function TemplatesPage() {
  const scope = await scopeFromServerCookies();
  const catalog = await listTemplatesForWeb(scope);

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Templates"
        subtitle="Portable agent capability packs. Inspect the exact pieces, satisfy credential prompts, and install through the governed lifecycle."
        actions={<StatusPill tone={catalog.source === "supabase" ? "healthy" : "neutral"}>{catalog.source}</StatusPill>}
      />

      {catalog.templates.length === 0 ? (
        <EmptyState
          icon={PackageOpen}
          title="No published templates"
          description="Publish a serai.template.v1 manifest through the CLI or MCP surface and it will appear here."
        />
      ) : (
        <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Published templates">
          {catalog.templates.map((template) => (
            <Card key={template.slug} className="flex h-full flex-col">
              <CardHeader className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="rounded-lg border border-border bg-muted/40 p-2 text-muted-foreground">
                    <PackageOpen className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <StatusPill tone={installTone(template.installStatus)} withDot>
                    {template.installStatus.replaceAll("_", " ")}
                  </StatusPill>
                </div>
                <div>
                  <CardTitle className="text-base">{template.displayName}</CardTitle>
                  <CardDescription className="mt-1 line-clamp-3">{template.description}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-4">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline">v{template.templateVersion}</Badge>
                  <Badge variant="outline">{template.scope}</Badge>
                  {template.targetSurfaces.map((surface) => (
                    <Badge key={surface} variant="secondary">{surface}</Badge>
                  ))}
                </div>
                <dl className="grid grid-cols-3 gap-2 text-xs text-muted-foreground">
                  <div className="rounded-md border border-border p-2">
                    <dt className="flex items-center gap-1"><PlugZap className="h-3.5 w-3.5" /> Connections</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.connections}</dd>
                  </div>
                  <div className="rounded-md border border-border p-2">
                    <dt className="flex items-center gap-1"><Boxes className="h-3.5 w-3.5" /> Recipes</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.recipes}</dd>
                  </div>
                  <div className="rounded-md border border-border p-2">
                    <dt className="flex items-center gap-1"><Database className="h-3.5 w-3.5" /> Datasets</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.datasets}</dd>
                  </div>
                  <div className="rounded-md border border-border p-2">
                    <dt className="flex items-center gap-1"><FileText className="h-3.5 w-3.5" /> Documents</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.documents}</dd>
                  </div>
                  <div className="rounded-md border border-border p-2">
                    <dt className="flex items-center gap-1"><Workflow className="h-3.5 w-3.5" /> Operations</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.operations}</dd>
                  </div>
                  <div className="rounded-md border border-border p-2">
                    <dt>Schedules</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground">{template.pieces.schedules}</dd>
                  </div>
                </dl>
                <div className="mt-auto">
                  <TemplateInstallSheet
                    template={template}
                    workspaceId={catalog.scope.workspaceId}
                    projectId={catalog.scope.projectId}
                  />
                </div>
              </CardContent>
            </Card>
          ))}
        </section>
      )}
    </div>
  );
}
