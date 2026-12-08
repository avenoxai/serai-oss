"use client";

import { useId, type KeyboardEvent } from "react";
import type { ArchEdgeKind, ArchLayer } from "@/lib/architecture/types";
import { edgeKindHint, edgeKindLabel, formatCount, formatUi } from "@/lib/architecture/ui-strings";
import { EDGE_KINDS } from "@/lib/architecture/wires";
import { cn } from "@/lib/utils";
import { useArchCopy } from "./copy-context";
import { KindSwatch } from "./kind-swatch";

/**
 * Sticky control strip over the map: search on every size; the kind legend/filter on the canvas
 * layout (it filters wires, which only exist there); layer jump links on the stacked layout.
 */
export function MapToolbar(props: {
  layers: readonly ArchLayer[];
  query: string;
  onQueryChange: (query: string) => void;
  onSubmitSearch: () => void;
  matchCount: number | null;
  hiddenKinds: ReadonlySet<ArchEdgeKind>;
  onToggleKind: (kind: ArchEdgeKind) => void;
}) {
  const { s, t } = useArchCopy();
  const inputId = useId();
  const statusId = useId();
  const legendHintId = useId();
  const allHidden = EDGE_KINDS.every((kind) => props.hiddenKinds.has(kind));
  const trimmed = props.query.trim();

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && props.query) {
      // Consume Escape so the page-level handler does not also close an open detail panel.
      event.preventDefault();
      event.stopPropagation();
      props.onQueryChange("");
    } else if (event.key === "Enter") {
      event.preventDefault();
      props.onSubmitSearch();
    }
  };

  return (
    <div className="sticky top-16 z-30 border-y border-parchment/10 bg-night/85 backdrop-blur-xl">
      <div className="mx-auto flex max-w-[1640px] flex-wrap items-center gap-x-6 gap-y-2.5 px-5 py-3 sm:px-6 min-[1100px]:px-10">
        <div className="flex min-w-0 flex-1 items-center gap-3 min-[1100px]:flex-none">
          <label htmlFor={inputId} className="sr-only">
            {s.searchLabel}
          </label>
          <div className="relative w-full min-[1100px]:w-72">
            <svg
              aria-hidden
              viewBox="0 0 20 20"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ash"
            >
              <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
              <path d="M13 13l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <input
              id={inputId}
              type="search"
              value={props.query}
              onChange={(event) => props.onQueryChange(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={s.searchPlaceholder}
              aria-describedby={statusId}
              autoComplete="off"
              spellCheck={false}
              className="h-9 w-full rounded-full border border-parchment/15 bg-night/70 pl-9 pr-9 text-sm text-parchment placeholder:text-ash focus:border-ember/60 focus:outline-none focus:ring-2 focus:ring-ember/25 [&::-webkit-search-cancel-button]:hidden"
            />
            {props.query ? (
              <button
                type="button"
                onClick={() => props.onQueryChange("")}
                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-sand transition-colors hover:bg-parchment/10 hover:text-parchment focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
              >
                <span aria-hidden>×</span>
                <span className="sr-only">{s.searchClear}</span>
              </button>
            ) : null}
          </div>
          <p
            id={statusId}
            role="status"
            aria-live="polite"
            className={cn(
              "shrink-0 text-[12px]",
              props.matchCount === 0 ? "text-ember-soft" : "text-sand",
              trimmed ? "" : "sr-only"
            )}
          >
            {trimmed && props.matchCount !== null
              ? props.matchCount === 0
                ? formatUi(s.searchNone, { query: trimmed })
                : formatCount(props.matchCount, s.searchMatchesOne, s.searchMatchesMany)
              : ""}
          </p>
        </div>

        <div
          role="group"
          aria-label={s.legendLabel}
          aria-describedby={legendHintId}
          className="hidden flex-wrap items-center gap-2 min-[1100px]:ml-auto min-[1100px]:flex"
        >
          <span aria-hidden className="mr-1 font-mono text-[10.5px] uppercase tracking-[0.22em] text-ash">
            {s.legendLabel}
          </span>
          <span id={legendHintId} className="sr-only">
            {s.legendHint}
          </span>
          {EDGE_KINDS.map((kind) => {
            const visible = !props.hiddenKinds.has(kind);
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={visible}
                title={edgeKindHint(s, kind)}
                onClick={() => props.onToggleKind(kind)}
                className={cn(
                  "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12px] transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70",
                  visible
                    ? "border-parchment/20 bg-parchment/[0.04] text-parchment hover:border-parchment/40"
                    : "border-parchment/10 text-ash line-through decoration-ash/60 hover:text-sand"
                )}
              >
                <KindSwatch kind={kind} className={visible ? "" : "opacity-40"} />
                {edgeKindLabel(s, kind)}
              </button>
            );
          })}
        </div>

        {allHidden ? (
          <p role="status" className="hidden w-full text-[12px] text-ember-soft min-[1100px]:block">
            {s.allKindsHidden}
          </p>
        ) : null}

        <nav
          aria-label={s.mobileJump}
          className="-mx-5 flex w-[calc(100%+2.5rem)] gap-2 overflow-x-auto px-5 pb-0.5 [scrollbar-width:none] min-[1100px]:hidden"
        >
          {props.layers.map((layer) => (
            <a
              key={layer.id}
              href={`#layer-${layer.id}`}
              className="shrink-0 rounded-full border border-parchment/15 px-3 py-1 font-mono text-[10.5px] uppercase tracking-[0.18em] text-sand transition-colors hover:border-ember/50 hover:text-parchment"
            >
              {t(layer.name)}
            </a>
          ))}
        </nav>
      </div>
    </div>
  );
}
