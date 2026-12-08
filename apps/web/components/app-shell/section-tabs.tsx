"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { resolveActiveNav } from "@/lib/nav";
import { cn } from "@/lib/utils";
import { NavPendingBadge } from "./nav-pending-badge";
import { useIntentPrefetch } from "./use-intent-prefetch";

/**
 * Secondary navigation: the facets of the active area, rendered as a horizontal
 * tab strip beneath the topbar. This is the other half of the IA consolidation —
 * the sidebar answers "which job?" (6 areas) and this answers "which facet of
 * that job?" without the operator ever leaving the area. Each tab is a real link
 * to an existing hub route, so deep links and browser history keep working.
 *
 * Renders nothing for paths outside the hub nav. Even single-facet areas show an
 * Overview tab plus the facet so the canonical area route stays visibly distinct
 * from the leaf route.
 */
export function SectionTabs() {
  const pathname = usePathname();
  const active = resolveActiveNav(pathname);
  const prefetch = useIntentPrefetch();
  if (!active) return null;

  const { area } = active;
  const tabs = [
    {
      label: "Overview",
      href: area.href,
      icon: area.icon,
      description: area.tagline,
      isLanding: true
    },
    ...area.children
      .filter((child) => child.href !== area.href)
      .map((child) => ({ ...child, isLanding: false }))
  ];
  if (tabs.length < 2) return null;

  return (
    <div className="sticky top-14 z-20 border-b border-border bg-background/85 backdrop-blur-md">
      <div className="mx-auto w-full max-w-7xl px-5 md:px-7 lg:px-8">
        <nav aria-label={`${area.label} sections`} className="-mb-px flex gap-1 overflow-x-auto">
          {tabs.map((child) => {
            const Icon = child.icon;
            const isActive = child.isLanding ? active.isAreaLanding : child.href === active.leaf?.href;
            const badge = "badge" in child ? child.badge : undefined;
            return (
              <Link
                key={child.href}
                href={child.href}
                aria-current={isActive ? "page" : undefined}
                onMouseEnter={() => prefetch(child.href)}
                onFocus={() => prefetch(child.href)}
                className={cn(
                  "flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                  isActive
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                {child.label}
                {badge ? <NavPendingBadge kind={badge} /> : null}
              </Link>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
