"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, KeyRound, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger
} from "@/components/ui/sheet";
import type { TemplateCard, TemplateDetail } from "@/lib/dao/templates";

type DetailEnvelope = { data?: TemplateDetail; error?: string };

function scopeQuery(workspaceId: string, projectId?: string): string {
  const query = new URLSearchParams({ workspaceId });
  if (projectId) query.set("projectId", projectId);
  return query.toString();
}

export function TemplateInstallSheet({
  template,
  workspaceId,
  projectId
}: {
  template: TemplateCard;
  workspaceId: string;
  projectId?: string;
}) {
  const router = useRouter();
  const idPrefix = useId();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Closing or superseding a load makes every continuation from that request stale.
  const detailGeneration = useRef(0);
  useEffect(() => () => { detailGeneration.current += 1; }, []);

  const reset = () => {
    detailGeneration.current += 1;
    setDetail(null);
    setCredentials({});
    setLoading(false);
    setInstalling(false);
    setError(null);
    setSuccess(null);
  };

  const loadDetail = async () => {
    const generation = ++detailGeneration.current;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/templates/${encodeURIComponent(template.slug)}?${scopeQuery(workspaceId, projectId)}`);
      const payload = await response.json().catch(() => ({})) as DetailEnvelope;
      if (generation !== detailGeneration.current) return;
      if (!response.ok || !payload.data) throw new Error(payload.error ?? "Could not load template details.");
      setDetail(payload.data);
      setCredentials(Object.fromEntries(payload.data.credentialPrompts.map((prompt) => [prompt.slot, ""])));
    } catch (reason) {
      if (generation === detailGeneration.current) {
        setError(reason instanceof Error ? reason.message : "Could not load template details.");
      }
    } finally {
      if (generation === detailGeneration.current) setLoading(false);
    }
  };

  const install = async () => {
    if (!detail) return;
    setInstalling(true);
    setError(null);
    setSuccess(null);
    try {
      const response = await fetch(
        `/api/templates/${encodeURIComponent(template.slug)}/install?${scopeQuery(workspaceId, projectId)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ credentials })
        }
      );
      const payload = await response.json().catch(() => ({})) as {
        data?: { status?: string; alreadyInstalled?: boolean };
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error ?? "Template install failed.");
      setCredentials({});
      setSuccess(payload.data?.alreadyInstalled ? "Template was already current." : "Template installed successfully.");
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Template install failed.");
    } finally {
      setInstalling(false);
    }
  };

  const blocked = detail?.plan.status === "blocked";
  const credentialsReady = detail?.credentialPrompts.every(
    (prompt) => (credentials[prompt.slot] ?? "").trim().length > 0
  ) ?? false;
  const canSubmit = Boolean(detail?.canInstall && !blocked && credentialsReady && !installing && !success);

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && !detail && !loading) void loadDetail();
        if (!next) reset();
      }}
    >
      <SheetTrigger asChild>
        <Button className="w-full" variant={template.installStatus === "installed" ? "outline" : "default"}>
          {template.installStatus === "installed" ? "Inspect or upgrade" : "Inspect and install"}
        </Button>
      </SheetTrigger>
      <SheetContent
        side="right"
        className="flex h-full w-full flex-col overflow-y-auto sm:max-w-xl"
        aria-busy={loading || installing}
      >
        <SheetHeader className="pr-8">
          <SheetTitle>{template.displayName}</SheetTitle>
          <SheetDescription>{template.description}</SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-5 py-6">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading the canonical install plan…
            </div>
          ) : null}

          {detail ? (
            <>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">v{detail.template.templateVersion}</Badge>
                <Badge variant="outline">plan: {detail.plan.status.replaceAll("_", " ")}</Badge>
                <Badge variant="outline">{detail.plan.steps.length} steps</Badge>
              </div>

              <section className="space-y-2" aria-labelledby={`${idPrefix}-pieces`}>
                <h3 id={`${idPrefix}-pieces`} className="text-sm font-semibold">Install plan</h3>
                <div className="max-h-48 space-y-2 overflow-y-auto rounded-md border border-border p-3">
                  {detail.plan.steps.map((step) => (
                    <div key={`${step.kind}:${step.ref}`} className="flex items-start justify-between gap-3 text-xs">
                      <div>
                        <p className="font-medium text-foreground">{step.kind}: {step.ref}</p>
                        <p className="mt-0.5 text-muted-foreground">{step.reason}</p>
                      </div>
                      <Badge variant={step.action === "blocked" ? "destructive" : "secondary"}>{step.action}</Badge>
                    </div>
                  ))}
                </div>
              </section>

              {detail.credentialPrompts.length > 0 ? (
                <section className="space-y-3" aria-labelledby={`${idPrefix}-credentials`}>
                  <div>
                    <h3 id={`${idPrefix}-credentials`} className="flex items-center gap-2 text-sm font-semibold">
                      <KeyRound className="h-4 w-4" aria-hidden="true" /> Credential activation
                    </h3>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Values are sent once to the server, encrypted into the workspace vault, and never returned.
                    </p>
                  </div>
                  {detail.credentialPrompts.map((prompt, index) => {
                    const inputId = `${idPrefix}-credential-${index}`;
                    return (
                      <label key={prompt.slot} htmlFor={inputId} className="block space-y-1.5 text-xs font-medium">
                        {prompt.label}
                        <span className="ml-1 font-normal text-muted-foreground">({prompt.connectionSlug})</span>
                        <input
                          id={inputId}
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          required
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={credentials[prompt.slot] ?? ""}
                          onChange={(event) => setCredentials((current) => ({
                            ...current,
                            [prompt.slot]: event.target.value
                          }))}
                        />
                      </label>
                    );
                  })}
                </section>
              ) : (
                <p className="text-xs text-muted-foreground">This template has no interactive credential prompts.</p>
              )}

              {!detail.canInstall ? (
                <div className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  Installation is owner-only. You can inspect this plan, but an owned owner seat must apply it.
                </div>
              ) : null}
              {blocked ? (
                <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                  Resolve blocked references first: {detail.plan.blockedRefs.join(", ")}.
                </div>
              ) : null}
            </>
          ) : null}

          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          {success ? (
            <p role="status" className="flex items-center gap-2 text-sm text-emerald-600">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {success}
            </p>
          ) : null}
        </div>

        <SheetFooter className="border-t border-border pt-4">
          <SheetClose asChild>
            <Button variant="outline" disabled={installing}>Close</Button>
          </SheetClose>
          <Button onClick={() => void install()} disabled={!canSubmit}>
            {installing ? (
              <><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Installing…</>
            ) : template.installStatus === "installed" ? "Converge or upgrade" : "Install template"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
