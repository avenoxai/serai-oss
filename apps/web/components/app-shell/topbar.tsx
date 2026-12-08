"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { Bell, BookOpen, ChevronRight, Menu } from "lucide-react";
import type { EnvironmentScope } from "@/lib/scope-cookies";
import { DeferredTopbarEnvPicker, DeferredTopbarProjectPicker } from "./deferred-scope-pickers";
import { TopbarCommandPalette } from "./topbar-command-palette";
import { BrandLogo } from "./brand-logo";
import type { ShellProject } from "./shell-projects-context";
import type { AccountMenuIdentity } from "./account-menu";

const AccountMenu = dynamic(() => import("./account-menu").then((mod) => mod.AccountMenu), {
  ssr: false,
  loading: () => <div className="h-10 w-10 md:h-8 md:w-8" aria-hidden />
});

const ThemeToggle = dynamic(() => import("./theme-toggle").then((mod) => mod.ThemeToggle), {
  ssr: false,
  loading: () => (
    <button
      type="button"
      aria-label="Toggle theme"
      className="inline-flex h-10 w-10 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 md:h-9 md:w-9 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0"
    >
      <span className="h-4 w-4 opacity-0" aria-hidden />
    </button>
  )
});

const iconButtonClass =
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground";

export function Topbar({
  onMobileMenuClick,
  defaultProjectId = null,
  defaultEnv,
  projects,
  initialIdentity = null
}: {
  onMobileMenuClick?: () => void;
  defaultProjectId?: string | null;
  defaultEnv?: EnvironmentScope;
  projects: ShellProject[];
  initialIdentity?: AccountMenuIdentity | null;
}) {
  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-border bg-background/85 px-3 backdrop-blur-md md:px-4">
      <button
        type="button"
        className={`${iconButtonClass} h-10 w-10 md:hidden`}
        onClick={onMobileMenuClick}
        aria-label="Open menu"
      >
        <Menu className="h-5 w-5" />
      </button>
      <BrandLogo variant="mark" className="mr-1 h-7 w-7 md:hidden" />
      <div className="flex items-center gap-0.5">
        <DeferredTopbarProjectPicker defaultProjectId={defaultProjectId} projects={projects} />
        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60" aria-hidden />
        <DeferredTopbarEnvPicker defaultEnv={defaultEnv} />
      </div>
      <div className="flex flex-1 justify-center">
        {/* The flex-1 wrapper stays as the spacer that pushes the trailing controls right; only
            the visible search box is hidden on phones. ⌘K still works — the shortcut is a
            document-level keydown listener in topbar-command-palette.tsx. */}
        <div className="hidden md:block">
          <TopbarCommandPalette />
        </div>
      </div>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          aria-label="Notifications unavailable"
          title="Notifications are not available yet."
          disabled
          className={`${iconButtonClass} h-10 w-10 text-muted-foreground hover:text-foreground md:h-8 md:w-8`}
        >
          <Bell className="h-4 w-4" />
        </button>
        <Link
          href="/documents"
          aria-label="Open documents"
          title="Open documents"
          className={`${iconButtonClass} h-10 w-10 text-muted-foreground hover:text-foreground md:h-8 md:w-8`}
        >
          <BookOpen className="h-4 w-4" />
        </Link>
        <ThemeToggle />
        <AccountMenu initialIdentity={initialIdentity} />
      </div>
    </header>
  );
}
