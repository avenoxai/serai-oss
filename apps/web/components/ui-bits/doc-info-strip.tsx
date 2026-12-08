"use client";

import { Clock, FileText, Hash, Link2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type DocInfoStats = {
  words: number;
  characters: number;
  readingMinutes: number;
};

export type DocInfoStripProps = {
  stats: DocInfoStats;
  headingCount?: number;
  linkCount?: number;
};

/**
 * One muted icon+value pill. Inlined (not a nested component) so the icon and
 * its label are direct children of the strip's element tree — that keeps the
 * whole thing pure, hookless, and element-tree testable under node-env vitest.
 */
function infoPill(key: string, Icon: LucideIcon, label: string) {
  return (
    <span key={key} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
}

/**
 * Compact, muted inline row of icon+value pills summarizing a document's reach:
 * word count, reading time, and (when present) heading and link counts. Matches
 * the muted reader-header idiom in documents-browser.tsx. Pure + hookless so it
 * stays element-tree testable under the node-env vitest setup.
 */
export function DocInfoStrip({ stats, headingCount, linkCount }: DocInfoStripProps) {
  const words = stats.words;
  // For an empty document there is nothing to read; show an em dash rather than
  // "0 words" / "0 min read" so the strip reads as an empty-state, not a metric.
  const isEmpty = words <= 0;

  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1")}>
      {infoPill("words", FileText, isEmpty ? "—" : `${words.toLocaleString("en-US")} words`)}
      {infoPill("reading", Clock, isEmpty ? "<1 min" : `${stats.readingMinutes} min read`)}
      {typeof headingCount === "number" &&
        headingCount > 0 &&
        infoPill("headings", Hash, `${headingCount} ${headingCount === 1 ? "heading" : "headings"}`)}
      {typeof linkCount === "number" &&
        linkCount > 0 &&
        infoPill("links", Link2, `${linkCount} ${linkCount === 1 ? "link" : "links"}`)}
    </div>
  );
}
