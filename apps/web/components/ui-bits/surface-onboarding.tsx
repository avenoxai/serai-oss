// NOTE: This module must stay free of "use client" so SurfaceHero / NumberedSteps remain
// Server Components. Pages render <SurfaceHero tiles={[{ icon: <lucide icon> }]} />, and a
// lucide icon is a forwardRef object whose `render` is a function. If this were a Client
// Component, passing those icons across the server→client boundary throws "Functions cannot
// be passed directly to Client Components" and 500s the route (prod digest 1000000004). The
// only interactive piece — the snippet copy button — lives in its own client module.
// See test/surface-onboarding-rsc.test.ts.
import { type LucideIcon } from "lucide-react";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { SnippetCopyButton } from "@/components/ui-bits/snippet-copy-button";
import { cn } from "@/lib/utils";

export type SurfaceTile = {
  icon: LucideIcon;
  title: string;
  subtitle: string;
};

export type SurfaceStep = {
  title: string;
  description: string;
  lang?: string;
  code?: string;
  bullets?: string[];
};

export function SurfaceHero({
  title,
  subtitle,
  status,
  tiles,
  className
}: {
  title: string;
  subtitle: string;
  status?: { tone: StatusPillTone; label: string };
  tiles?: SurfaceTile[];
  className?: string;
}) {
  return (
    <section className={cn("rounded-xl border border-border bg-card", className)}>
      <div className="border-b border-border px-6 py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-xl font-semibold tracking-tight text-foreground">{title}</h2>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{subtitle}</p>
          </div>
          {status && (
            <StatusPill tone={status.tone} withDot>
              {status.label}
            </StatusPill>
          )}
        </div>
      </div>
      {tiles && tiles.length > 0 && (
        <div className="grid gap-2 px-6 py-5 md:grid-cols-3">
          {tiles.map((tile) => {
            const Icon = tile.icon;
            return (
              <div
                key={tile.title}
                className="flex items-start gap-3 rounded-lg border border-border bg-background px-4 py-3 text-left"
              >
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-foreground">{tile.title}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{tile.subtitle}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function NumberedSteps({ steps, className }: { steps: SurfaceStep[]; className?: string }) {
  return (
    <section className={cn("rounded-xl border border-border bg-card", className)}>
      <ol className="divide-y divide-border px-6">
        {steps.map((step, index) => (
          <StepRow key={`${step.title}-${index}`} index={index + 1} step={step} />
        ))}
      </ol>
    </section>
  );
}

function StepRow({ index, step }: { index: number; step: SurfaceStep }) {
  const hasCode = Boolean(step.code);

  return (
    <li
      className={cn(
        "grid gap-4 py-5 first:pt-6 last:pb-6",
        hasCode && "md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]"
      )}
    >
      <div className="flex gap-3">
        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-background text-[11px] font-semibold text-foreground">
          {index}
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{step.title}</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{step.description}</p>
          {step.bullets && step.bullets.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              {step.bullets.map((b) => (
                <li key={b} className="flex items-start gap-1.5">
                  <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />
                  <span>{b}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {hasCode && (
        <div className="overflow-hidden rounded-md border border-border bg-muted/30">
          <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
            <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              {step.lang ?? "bash"}
            </span>
            <SnippetCopyButton code={step.code ?? ""} />
          </div>
          <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[11px] leading-5 text-foreground">
            {step.code}
          </pre>
        </div>
      )}
    </li>
  );
}
