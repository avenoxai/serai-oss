"use client";

import { SectionLabel } from "@/components/landing/section-label";
import type { MapStats } from "@/lib/architecture/graph";
import { useArchCopy } from "./copy-context";

/** Title, intro and the live counts. Every number comes from the map data. */
export function ArchHero({ stats, onPlay, canPlay }: { stats: MapStats; onPlay: () => void; canPlay: boolean }) {
  const { s } = useArchCopy();
  const tiles = [
    { key: "layers", value: stats.layers, label: s.statLayers },
    { key: "core", value: stats.coreSubsystems, label: s.statCore },
    { key: "connections", value: stats.connections, label: s.statConnections },
    { key: "flows", value: stats.flows, label: s.statFlows }
  ];

  return (
    <section aria-labelledby="architecture-title" className="relative isolate overflow-hidden pb-14 pt-32 sm:pt-40">
      {/* Firelight behind the headline plus a faint blueprint grid that fades out: the page is a
          drawing of the building, so the hero sits on drafting paper. */}
      <div aria-hidden className="ember-radial pointer-events-none absolute inset-x-0 -top-24 -z-10 h-[720px] opacity-80" />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10 opacity-[0.35] [mask-image:radial-gradient(70%_60%_at_50%_30%,#000_20%,transparent_75%)]"
        style={{
          backgroundImage:
            "linear-gradient(rgba(237,230,214,0.06) 1px, transparent 1px), linear-gradient(90deg, rgba(237,230,214,0.06) 1px, transparent 1px)",
          backgroundSize: "48px 48px"
        }}
      />

      <div className="mx-auto max-w-7xl px-6 lg:px-10">
        <SectionLabel index="01">{s.heroKicker}</SectionLabel>
        <h1
          id="architecture-title"
          className="hero-rise-fade mt-7 max-w-4xl text-balance font-serif text-[2.55rem] leading-[1.04] tracking-tight text-parchment sm:text-6xl lg:text-7xl"
        >
          {s.heroTitle}
        </h1>
        <p
          className="hero-rise-fade mt-7 max-w-2xl text-lg leading-relaxed text-sand"
          style={{ animationDelay: "0.08s" }}
        >
          {s.heroIntro}
        </p>
        <p className="hero-rise-fade mt-4 max-w-2xl text-sm leading-relaxed text-ash" style={{ animationDelay: "0.14s" }}>
          {s.heroHint}
        </p>

        <div className="hero-rise-fade mt-9 flex flex-wrap items-center gap-3" style={{ animationDelay: "0.2s" }}>
          <a
            href="#map"
            className="group inline-flex items-center gap-2 rounded-full bg-parchment px-5 py-2.5 text-sm font-medium text-night transition-colors hover:bg-ember-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-night"
          >
            {s.heroExplore}
            <span aria-hidden className="transition-transform duration-300 group-hover:translate-y-0.5">
              ↓
            </span>
          </a>
          {canPlay ? (
            <button
              type="button"
              onClick={onPlay}
              className="group inline-flex items-center gap-2 rounded-full border border-parchment/25 px-5 py-2.5 text-sm font-medium text-parchment transition-colors hover:border-ember/70 hover:text-ember-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-night"
            >
              <span aria-hidden className="text-ember">▶</span>
              {s.heroPlay}
            </button>
          ) : null}
        </div>

        <dl
          aria-label={s.statsLabel}
          className="mt-16 grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-parchment/10 bg-parchment/10 sm:grid-cols-4"
        >
          {tiles.map((tile) => (
            <div key={tile.key} className="flex flex-col-reverse gap-2 bg-night/95 px-5 py-6 sm:px-7">
              <dt className="font-mono text-[10.5px] uppercase tracking-[0.24em] text-sand">{tile.label}</dt>
              <dd className="font-serif text-5xl leading-none text-parchment sm:text-6xl">{tile.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
