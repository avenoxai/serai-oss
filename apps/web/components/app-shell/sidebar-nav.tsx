"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { navAreas, resolveActiveNav, type NavArea } from "@/lib/nav";
import { cn } from "@/lib/utils";
import { LazyTooltip } from "./lazy-tooltip";
import { useIntentPrefetch } from "./use-intent-prefetch";

export function SidebarNav({ collapsed }: { collapsed: boolean }) {
  const pathname = usePathname();
  const activeAreaId = resolveActiveNav(pathname)?.area.id;
  const prefetch = useIntentPrefetch();

  return (
    <nav className="flex-1 overflow-y-auto px-3 py-4">
      <ul className={cn("flex flex-col", collapsed ? "gap-1.5" : "gap-0.5")}>
        {navAreas.map((area) => (
          <li key={area.id}>{renderLink(area, area.id === activeAreaId, collapsed, prefetch)}</li>
        ))}
      </ul>
    </nav>
  );
}

function renderLink(area: NavArea, isActive: boolean, collapsed: boolean, prefetch: (href: string) => void) {
  const Icon = area.icon;
  // Warm the area landing AND its first few facet routes (+ their data) so opening a tab inside the
  // area is instant, not just the landing. Capped + deduped by the hook to bound prefetch load.
  const warm = () => {
    prefetch(area.href);
    for (const child of area.children.slice(0, 3)) prefetch(child.href);
  };
  const link = (
    <Link
      href={area.href}
      aria-label={area.label}
      aria-current={isActive ? "page" : undefined}
      onMouseEnter={warm}
      onFocus={warm}
      className={cn(
        "flex items-center gap-2.5 rounded-md px-2 py-2 text-sm font-medium transition-colors",
        isActive
          ? "bg-secondary text-secondary-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
        collapsed && "justify-center px-0"
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!collapsed && <span className="truncate">{area.label}</span>}
    </Link>
  );
  if (!collapsed) return link;
  return (
    <LazyTooltip content={area.label} side="right">
      {link}
    </LazyTooltip>
  );
}
