"use client";

import { SectionLabel } from "@/components/landing/section-label";
import { SpotlightCard } from "@/components/landing/spotlight-card";
import type { ArchGraphIndex } from "@/lib/architecture/graph";
import type { ArchFlow } from "@/lib/architecture/types";
import { formatCount, formatUi } from "@/lib/architecture/ui-strings";
import { useArchCopy } from "./copy-context";

/**
 * Every spine flow as a readable card: name, summary, and the full ordered script in a native
 * disclosure (works without JavaScript, and is what search engines index). "Play on the map"
 * hands the flow to the docked player above.
 */
export function FlowsSection({
  flows,
  index,
  activeFlowId,
  onPlay
}: {
  flows: readonly ArchFlow[];
  index: ArchGraphIndex;
  activeFlowId: string | null;
  onPlay: (flowId: string) => void;
}) {
  const { s, t } = useArchCopy();
  if (flows.length === 0) return null;

  return (
    <section id="flows" aria-labelledby="flows-title" className="relative scroll-mt-20 border-t border-parchment/10">
      <div className="mx-auto max-w-7xl px-6 py-24 lg:px-10">
        <SectionLabel index="03">{s.flowsKicker}</SectionLabel>
        <h2 id="flows-title" className="mt-6 max-w-3xl text-balance font-serif text-4xl leading-[1.08] tracking-tight text-parchment sm:text-5xl">
          {s.flowsTitle}
        </h2>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-sand">{s.flowsIntro}</p>

        <ol className="mt-12 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {flows.map((flow) => {
            const steps = flow.steps.filter((step) => index.nodes.has(step.nodeId));
            const active = flow.id === activeFlowId;
            return (
              <li key={flow.id} className="flex">
                <SpotlightCard
                  className={
                    active
                      ? "w-full rounded-2xl border border-ember/50 bg-[#120e0a]"
                      : "w-full rounded-2xl border border-parchment/10 bg-night-raised"
                  }
                >
                  <article aria-labelledby={`flow-${flow.id}-name`} className="flex h-full flex-col p-6">
                    <div className="flex items-center justify-between gap-3">
                      <span
                        aria-hidden
                        className="flex h-10 w-10 items-center justify-center rounded-full border border-ember/40 bg-ember/10 font-serif text-xl text-ember-soft"
                      >
                        {flow.id}
                      </span>
                      <span className="font-mono text-[10.5px] uppercase tracking-[0.22em] text-ash">
                        {formatCount(steps.length, s.flowStepsOne, s.flowStepsMany)}
                      </span>
                    </div>
                    <h3 id={`flow-${flow.id}-name`} className="mt-5 font-serif text-2xl leading-tight text-parchment">
                      <span className="sr-only">{formatUi(s.flowLabel, { id: flow.id })}: </span>
                      {t(flow.name)}
                    </h3>
                    <p className="mt-3 flex-1 text-[14px] leading-relaxed text-sand">{t(flow.summary)}</p>

                    <details className="group/details mt-5 border-t border-parchment/10 pt-4">
                      <summary className="flex cursor-pointer list-none items-center justify-between rounded font-mono text-[11px] uppercase tracking-[0.2em] text-sand transition-colors hover:text-parchment focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70 [&::-webkit-details-marker]:hidden">
                        {s.flowShowSteps}
                        <span aria-hidden className="transition-transform group-open/details:rotate-90">
                          ›
                        </span>
                      </summary>
                      <ol className="mt-4 space-y-3">
                        {steps.map((step, position) => {
                          const node = index.nodes.get(step.nodeId);
                          return (
                            <li key={`${step.nodeId}-${position}`} className="flex gap-3">
                              <span className="mt-0.5 font-mono text-[10.5px] text-ember-soft">
                                {String(position + 1).padStart(2, "0")}
                              </span>
                              <span className="min-w-0">
                                <span className="block text-[13px] font-medium text-parchment">{node ? t(node.label) : step.nodeId}</span>
                                <span className="mt-0.5 block text-[12.5px] leading-snug text-sand">{t(step.note)}</span>
                              </span>
                            </li>
                          );
                        })}
                      </ol>
                    </details>

                    <button
                      type="button"
                      onClick={() => onPlay(flow.id)}
                      aria-describedby={`flow-${flow.id}-name`}
                      className="mt-5 inline-flex items-center gap-2 self-start rounded-full border border-parchment/20 px-4 py-2 text-[13px] text-parchment transition-colors hover:border-ember/70 hover:text-ember-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
                    >
                      <span aria-hidden className="text-ember">▶</span>
                      {s.flowPlayOnMap}
                    </button>
                  </article>
                </SpotlightCard>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
