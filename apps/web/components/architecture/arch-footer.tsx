"use client";

import { BrandLogo } from "@/components/app-shell/brand-logo";
import { EmberField } from "@/components/landing/ember-field";
import { formatUi } from "@/lib/architecture/ui-strings";
import { useArchCopy } from "./copy-context";

/** Slim, localized take on the landing footer: brand, one line of positioning, the sign-off. */
export function ArchFooter() {
  const { s } = useArchCopy();
  return (
    <footer className="relative isolate overflow-hidden border-t border-parchment/10 bg-night">
      <EmberField className="absolute inset-x-0 bottom-0 -z-10 h-64 opacity-50" />
      <div className="relative mx-auto flex max-w-7xl flex-col gap-10 px-6 py-16 md:flex-row md:items-end md:justify-between lg:px-10">
        <div>
          <a href="/" className="inline-flex items-center" aria-label={s.navHomeAria}>
            <BrandLogo variant="lockup" decorative className="h-7 w-auto text-parchment" />
          </a>
          <p className="mt-5 max-w-sm text-sm leading-relaxed text-sand">{s.footerTagline}</p>
        </div>
        <div className="flex flex-col gap-2 font-mono text-xs tracking-wider text-ash md:items-end">
          {/* Prerendered at build time, hydrated whenever visited: the year may legitimately differ. */}
          <p suppressHydrationWarning>{formatUi(s.footerCopyright, { year: new Date().getFullYear() })}</p>
          <p>{s.footerNeutral}</p>
        </div>
      </div>
    </footer>
  );
}
