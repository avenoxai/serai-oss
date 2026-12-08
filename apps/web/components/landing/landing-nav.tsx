"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { HUB_HOME_URL } from "@/lib/nav";
import { BrandLogo } from "@/components/app-shell/brand-logo";

const LINKS = [
  { label: "Why Serai", href: "#substrate" },
  { label: "The Crossing", href: "#beats" },
  { label: "Agents", href: "#agents" },
  { label: "Mission", href: "#mission" }
];

export function LandingNav() {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header
      className={cn(
        "fixed inset-x-0 top-0 z-50 transition-all duration-500",
        scrolled
          ? "border-b border-parchment/10 bg-night/80 backdrop-blur-xl"
          : "border-b border-transparent bg-transparent"
      )}
    >
      <nav className="mx-auto flex h-16 max-w-7xl items-center justify-between px-6 lg:px-10">
        <Link href="/" className="group flex items-center" aria-label="Serai home">
          <BrandLogo
            variant="lockup"
            className="h-[2.1rem] w-auto text-parchment transition-opacity group-hover:opacity-80"
          />
        </Link>

        <div className="hidden items-center gap-8 md:flex">
          {LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="text-sm text-sand transition-colors hover:text-parchment"
            >
              {link.label}
            </a>
          ))}
        </div>

        <div className="flex items-center gap-3">
          <Link
            href={HUB_HOME_URL}
            className="group inline-flex items-center gap-2 rounded-full border border-transparent bg-parchment px-4 py-2 text-sm font-medium text-night transition-all hover:border-parchment/30 hover:bg-night hover:text-parchment"
          >
            Enter the Hub
            <span className="transition-transform duration-300 group-hover:translate-x-0.5">→</span>
          </Link>
        </div>
      </nav>
    </header>
  );
}
