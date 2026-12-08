"use client";

import { useEffect, useState } from "react";
import { BrandLogo } from "@/components/app-shell/brand-logo";
import { LOCALES, type Locale } from "@/lib/architecture/types";
import { cn } from "@/lib/utils";
import { useArchCopy } from "./copy-context";

/**
 * The architecture page's top bar: the landing nav's shape (fixed, clear until scrolled, then
 * night glass) with in-page links and the EN / TR switch. Plain anchors, not next/link: every
 * target is either an in-page hash or the apex root, which is a full document either way.
 */
export function ArchNav({ onLocaleChange }: { onLocaleChange: (locale: Locale) => void }) {
  const { locale, s } = useArchCopy();
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const languageName = (code: Locale) => (code === "tr" ? s.languageTurkish : s.languageEnglish);

  return (
    <header
      className={cn(
        "fixed inset-x-0 top-0 z-50 transition-colors duration-500",
        scrolled
          ? "border-b border-parchment/10 bg-night/80 backdrop-blur-xl"
          : "border-b border-transparent bg-transparent"
      )}
    >
      <nav aria-label={s.navLabel} className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-6 lg:px-10">
        <a href="/" className="group flex shrink-0 items-center" aria-label={s.navHomeAria}>
          <BrandLogo
            variant="lockup"
            decorative
            className="h-[2.1rem] w-auto text-parchment transition-opacity group-hover:opacity-80"
          />
        </a>

        <div className="hidden items-center gap-8 md:flex">
          <a href="#map" className="text-sm text-sand transition-colors hover:text-parchment">
            {s.navMap}
          </a>
          <a href="#flows" className="text-sm text-sand transition-colors hover:text-parchment">
            {s.navFlows}
          </a>
        </div>

        <div className="flex items-center gap-3">
          <div
            role="group"
            aria-label={s.languageLabel}
            className="flex items-center rounded-full border border-parchment/15 bg-night/60 p-0.5"
          >
            {LOCALES.map((code) => (
              <button
                key={code}
                type="button"
                aria-pressed={locale === code}
                title={languageName(code)}
                onClick={() => onLocaleChange(code)}
                className={cn(
                  "rounded-full px-3 py-1 font-mono text-[11px] font-medium uppercase tracking-[0.18em] transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70",
                  locale === code ? "bg-parchment text-night" : "text-sand hover:text-parchment"
                )}
              >
                {code}
                {/* Keeps the visible code inside the accessible name ("TR, Turkish"). */}
                <span className="sr-only">, {languageName(code)}</span>
              </button>
            ))}
          </div>
          <a
            href="/"
            className="group hidden items-center gap-2 rounded-full border border-transparent bg-parchment px-4 py-2 text-sm font-medium text-night transition-all hover:border-parchment/30 hover:bg-night hover:text-parchment sm:inline-flex"
          >
            {s.navBack}
            <span aria-hidden className="transition-transform duration-300 group-hover:translate-x-0.5">
              →
            </span>
          </a>
        </div>
      </nav>
    </header>
  );
}
