"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { scrollToDocumentHeading } from "@/lib/document-heading-navigation";
import { cn } from "@/lib/utils";

// One entry in the table-of-contents. `depth` is the markdown heading level (1 = h1,
// 2 = h2, …); `slug` is the DOM id the reader assigns to that heading (the scroll target);
// `text` is the rendered heading label.
export type OutlineHeading = {
  depth: number;
  text: string;
  slug: string;
};

// Pixels of left padding per nesting level. Depth 1 sits flush; each deeper level adds
// one step. Clamped at depth 1 so a stray depth 0 (or negative) heading never produces a
// negative indent. Exported so the test can pin the exact indentation contract.
export const OUTLINE_INDENT_STEP_PX = 12;

export function outlineIndentPx(depth: number): number {
  return Math.max(0, depth - 1) * OUTLINE_INDENT_STEP_PX;
}

// PURE, hookless list. Safe to call as a plain function (element-tree testable): renders one
// button per heading, indented by depth, wired to onJump(slug). The active item gets a
// foreground/medium treatment plus a left accent border; the rest stay muted.
export function OutlineList({
  headings,
  activeSlug,
  onJump
}: {
  headings: OutlineHeading[];
  activeSlug?: string;
  onJump: (slug: string) => void;
}) {
  if (headings.length === 0) {
    return <p className="px-1.5 py-1 text-xs text-muted-foreground">No headings.</p>;
  }

  return (
    <ul className="space-y-0.5">
      {headings.map((heading, index) => {
        const isActive = heading.slug === activeSlug;
        return (
          <li key={`${heading.slug}-${index}`}>
            <button
              type="button"
              onClick={() => onJump(heading.slug)}
              style={{ paddingLeft: outlineIndentPx(heading.depth) }}
              aria-current={isActive ? "true" : undefined}
              className={cn(
                "flex w-full items-center gap-1.5 rounded border-l-2 py-1 pr-1.5 text-left text-xs transition-colors hover:bg-muted",
                isActive
                  ? "border-primary font-medium text-foreground"
                  : "border-transparent text-muted-foreground"
              )}
            >
              <span className="truncate">{heading.text}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// THIN hook wrapper. Owns scroll-spy state via an IntersectionObserver over each heading's
// DOM node; the most-recently-intersecting heading wins. onJump smooth-scrolls to the target
// and optimistically marks it active. All DOM access is SSR-guarded. All rendering lives in
// OutlineList.
export function DocumentOutline({ headings }: { headings: OutlineHeading[] }) {
  const [activeSlug, setActiveSlug] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (typeof document === "undefined" || typeof IntersectionObserver === "undefined") return;
    if (headings.length === 0) return;

    const elements = headings
      .map((heading) => document.getElementById(heading.slug))
      .filter((element): element is HTMLElement => element !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        // Most-recently-intersecting heading wins: scan visible entries and keep the last.
        let next: string | undefined;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.target.id) next = entry.target.id;
        }
        if (next) setActiveSlug(next);
      },
      { rootMargin: "0px 0px -70% 0px", threshold: 0 }
    );

    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [headings]);

  const onJump = (slug: string) => {
    if (typeof document === "undefined") return;
    const target = document.getElementById(slug);
    if (target) scrollToDocumentHeading(target);
    setActiveSlug(slug);
  };

  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Outline
        </CardTitle>
      </CardHeader>
      <CardContent className="p-2">
        <OutlineList headings={headings} activeSlug={activeSlug} onJump={onJump} />
      </CardContent>
    </Card>
  );
}
