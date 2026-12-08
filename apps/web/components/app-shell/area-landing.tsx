import Link from "next/link";
import type { ReactNode } from "react";
import { navAreas, type NavAreaId } from "@/lib/nav";
import { Card, CardContent } from "@/components/ui/card";
import { AreaHero } from "@/components/ui-bits/area-hero";

const areaIllustrations: Record<NavAreaId, string> = {
  "command-center": "/illustrations/command-center.png",
  knowledge: "/illustrations/knowledge.png",
  capabilities: "/illustrations/capabilities.png",
  automations: "/illustrations/automations.png",
  governance: "/illustrations/governance.png",
  workspace: "/illustrations/workspace.png"
};

export function AreaLandingPage({ areaId, children }: { areaId: NavAreaId; children?: ReactNode }) {
  const area = navAreas.find((candidate) => candidate.id === areaId);
  if (!area) {
    throw new Error(`Unknown nav area: ${areaId}`);
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <AreaHero
        title={area.label}
        tagline={area.tagline}
        illustration={areaIllustrations[areaId]}
        eyebrow="Serai hub"
      />

      {children}

      <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label={`${area.label} facets`}>
        {area.children.map((facet) => {
          const Icon = facet.icon;
          return (
            <Card key={facet.href} className="transition-shadow hover:shadow-md">
              <CardContent className="p-0">
                <Link
                  href={facet.href}
                  className="group flex h-full min-h-32 flex-col justify-between gap-4 p-4 transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-foreground">{facet.label}</span>
                      {facet.description ? (
                        <span className="mt-1 block text-sm leading-5 text-muted-foreground">
                          {facet.description}
                        </span>
                      ) : null}
                    </span>
                    <Icon className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">{facet.href}</span>
                </Link>
              </CardContent>
            </Card>
          );
        })}
      </section>
    </div>
  );
}
