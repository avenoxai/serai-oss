"use client";

import { useEffect, useId, useRef, useState, type MutableRefObject } from "react";
import type { DockFocusTarget } from "@/lib/architecture/dock-focus";
import type { ResolvedFlowStep } from "@/lib/architecture/flows";
import type { ArchEdge, ArchFlow } from "@/lib/architecture/types";
import { edgeKindLabel, formatCount, formatUi } from "@/lib/architecture/ui-strings";
import { cn } from "@/lib/utils";
import { useArchCopy } from "./copy-context";
import { KindSwatch } from "./kind-swatch";

const ROUND_BUTTON =
  "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-parchment/15 text-parchment transition-colors hover:border-ember/60 hover:text-ember-soft aria-disabled:cursor-default aria-disabled:opacity-30 aria-disabled:hover:border-parchment/15 aria-disabled:hover:text-parchment focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70";

const CHIP =
  "group flex shrink-0 items-center gap-2 rounded-full border border-parchment/15 py-1 pl-1 pr-3 text-[12.5px] text-parchment transition-colors hover:border-ember/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70";

export interface DockFocusRequest {
  target: DockFocusTarget;
  /** Changes on every request, so asking for the same target twice still moves focus. */
  nonce: number;
}

interface DockRefs {
  play: MutableRefObject<HTMLButtonElement | null>;
  prev: MutableRefObject<HTMLButtonElement | null>;
  next: MutableRefObject<HTMLButtonElement | null>;
  chips: MutableRefObject<Map<string, HTMLButtonElement>>;
}

export interface FlowDockProps {
  flows: readonly ArchFlow[];
  edges: readonly ArchEdge[];
  activeFlow: ArchFlow | null;
  steps: readonly ResolvedFlowStep[];
  stepIndex: number;
  playing: boolean;
  onSelectFlow: (id: string) => void;
  onStep: (stepIndex: number, via: "prev" | "next" | "dot") => void;
  onTogglePlay: () => void;
  onClose: () => void;
  onOpenNode: (id: string) => void;
  /** The side detail drawer is open: centre the dock in the room left of it. */
  drawerOpen?: boolean;
  /** Where keyboard focus should go after the last action (see lib/architecture/dock-focus). */
  focusRequest: DockFocusRequest | null;
}

/**
 * The spine-flow player, docked to the bottom of the viewport while the canvas is on screen. Idle
 * it is the flow picker; with a flow loaded it narrates the current step, says how the step was
 * reached (along a wire, or an indirect hop), and carries prev / play-pause / next.
 *
 * Focus never drops to <body>: the page decides where it goes after each action and this applies
 * it; step bounds use aria-disabled (still focusable) rather than `disabled`. A polite live region
 * is mounted from the first render, so even step 1 is announced.
 */
export function FlowDock(props: FlowDockProps) {
  const { s, t } = useArchCopy();
  const { activeFlow, steps, stepIndex, focusRequest } = props;
  const step = steps[stepIndex];
  const refs: DockRefs = {
    play: useRef<HTMLButtonElement | null>(null),
    prev: useRef<HTMLButtonElement | null>(null),
    next: useRef<HTMLButtonElement | null>(null),
    chips: useRef(new Map<string, HTMLButtonElement>())
  };
  const { play, prev, next, chips } = refs;

  useEffect(() => {
    if (!focusRequest) return;
    const { target } = focusRequest;
    const element =
      target.kind === "play"
        ? play.current
        : target.kind === "prev"
          ? prev.current
          : target.kind === "next"
            ? next.current
            : (chips.current.get(target.flowId) ?? chips.current.values().next().value ?? null);
    if (!element) return;
    element.focus({ preventScroll: true });
    if (target.kind === "chip") element.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [focusRequest, play, prev, next, chips]);

  if (props.flows.length === 0) return null;

  const announcement =
    activeFlow && step
      ? `${formatUi(s.flowLabel, { id: activeFlow.id })}: ${t(activeFlow.name)}. ${formatUi(s.flowStep, {
          current: stepIndex + 1,
          total: steps.length
        })}: ${t(step.node.label)}. ${t(step.note)}`
      : "";

  return (
    <div
      className={cn(
        "pointer-events-none sticky bottom-3 z-30 mt-8 px-3 sm:bottom-5",
        props.drawerOpen && "pr-[408px]"
      )}
    >
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      <div
        role="region"
        aria-label={s.dockLabel}
        className={cn(
          "pointer-events-auto mx-auto w-full rounded-2xl border border-parchment/15 bg-[#0b0a09]/90 shadow-[0_30px_80px_-30px_rgba(0,0,0,0.95)] backdrop-blur-xl",
          activeFlow && step ? "max-w-[780px]" : "max-w-[1180px]"
        )}
      >
        {!activeFlow || !step ? (
          <div className="flex flex-col gap-3 p-3 sm:p-4 min-[1100px]:flex-row min-[1100px]:items-center min-[1100px]:gap-5">
            <div className="shrink-0 min-[1100px]:w-48">
              <p className="font-mono text-[10.5px] uppercase tracking-[0.24em] text-ember-soft">
                {s.dockLabel}
                <span className="text-ash"> · {formatCount(props.flows.length, s.dockCountOne, s.dockCountMany)}</span>
              </p>
              <p className="mt-1 text-[12px] leading-snug text-sand">{s.dockHint}</p>
            </div>
            <ChipRow flows={props.flows} onSelect={props.onSelectFlow} chips={chips} />
          </div>
        ) : (
          <ActivePlayer {...props} activeFlow={activeFlow} step={step} refs={refs} />
        )}
      </div>
    </div>
  );
}

/**
 * Every flow as a chip. On the canvas layout the chips wrap, so all of them are on screen at
 * once; on narrower layouts they sit in one scrollable row with edge fades and scroll buttons,
 * so the ones past the edge are visibly there rather than hidden.
 */
function ChipRow({
  flows,
  onSelect,
  chips
}: {
  flows: readonly ArchFlow[];
  onSelect: (id: string) => void;
  chips: MutableRefObject<Map<string, HTMLButtonElement>>;
}) {
  const { s, t } = useArchCopy();
  const rowId = useId();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ before: false, after: false });

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const update = () => {
      const max = scroller.scrollWidth - scroller.clientWidth;
      const next = { before: scroller.scrollLeft > 2, after: scroller.scrollLeft < max - 2 };
      setOverflow((current) => (current.before === next.before && current.after === next.after ? current : next));
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);

  const scrollRow = (direction: -1 | 1) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    scroller.scrollBy({ left: direction * scroller.clientWidth * 0.7, behavior: reduce ? "auto" : "smooth" });
  };

  const scrolls = overflow.before || overflow.after;
  const fade = `linear-gradient(to right, ${overflow.before ? "transparent 0, #000 28px" : "#000 0"}, ${
    overflow.after ? "#000 calc(100% - 28px), transparent 100%" : "#000 100%"
  })`;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {scrolls ? (
        <button
          type="button"
          aria-controls={rowId}
          aria-disabled={!overflow.before}
          onClick={() => overflow.before && scrollRow(-1)}
          className={cn(ROUND_BUTTON, "h-8 w-8 min-[1100px]:hidden")}
        >
          <span aria-hidden>‹</span>
          <span className="sr-only">{s.dockScrollPrev}</span>
        </button>
      ) : null}
      <div
        id={rowId}
        ref={scrollerRef}
        className="flex min-w-0 flex-1 gap-2 overflow-x-auto py-0.5 [scrollbar-width:none] min-[1100px]:flex-wrap min-[1100px]:overflow-visible [&::-webkit-scrollbar]:hidden"
        style={scrolls ? { maskImage: fade, WebkitMaskImage: fade } : undefined}
      >
        {flows.map((flow) => (
          <button
            key={flow.id}
            ref={(element) => {
              if (element) chips.current.set(flow.id, element);
              else chips.current.delete(flow.id);
            }}
            type="button"
            onClick={() => onSelect(flow.id)}
            aria-label={formatUi(s.flowChipAria, { id: flow.id, name: t(flow.name) })}
            className={CHIP}
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-ember/15 font-serif text-[13px] text-ember-soft transition-colors group-hover:bg-ember group-hover:text-night">
              {flow.id}
            </span>
            <span className="whitespace-nowrap">{t(flow.name)}</span>
          </button>
        ))}
      </div>
      {scrolls ? (
        <button
          type="button"
          aria-controls={rowId}
          aria-disabled={!overflow.after}
          onClick={() => overflow.after && scrollRow(1)}
          className={cn(ROUND_BUTTON, "h-8 w-8 min-[1100px]:hidden")}
        >
          <span aria-hidden>›</span>
          <span className="sr-only">{s.dockScrollNext}</span>
        </button>
      ) : null}
    </div>
  );
}

function ActivePlayer(props: FlowDockProps & { activeFlow: ArchFlow; step: ResolvedFlowStep; refs: DockRefs }) {
  const { s, t } = useArchCopy();
  const { activeFlow, step, steps, stepIndex, playing, refs } = props;
  const first = stepIndex <= 0;
  const last = stepIndex >= steps.length - 1;
  const atEndStopped = last && !playing;
  const fromNode = step.fromNodeId ? steps[stepIndex - 1]?.node : undefined;
  const hopEdge = step.hop.kind === "direct" ? props.edges[step.hop.edgeIndex] : undefined;

  let hopLine: React.ReactNode;
  if (step.hop.kind === "start") {
    hopLine = <span>{s.flowHopStart}</span>;
  } else if (step.hop.kind === "same") {
    hopLine = <span>{s.flowHopSame}</span>;
  } else if (step.hop.kind === "direct" && hopEdge) {
    hopLine = (
      <>
        <KindSwatch kind={hopEdge.kind} width={22} />
        <span className="sr-only">{edgeKindLabel(s, hopEdge.kind)}:</span>
        <span>{formatUi(s.flowHopDirect, { purpose: t(hopEdge.purpose) })}</span>
      </>
    );
  } else {
    hopLine = (
      <>
        <svg aria-hidden width={22} height={8} viewBox="0 0 22 8" className="shrink-0">
          <line x1={2} y1={4} x2={20} y2={4} stroke="#EDE6D6" strokeOpacity={0.7} strokeWidth={1.6} strokeDasharray="2 4" strokeLinecap="round" />
        </svg>
        <span>{s.flowHopIndirect}</span>
      </>
    );
  }

  return (
    <div className="p-3 sm:p-4">
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-ember/50 bg-ember/10 font-serif text-lg text-ember-soft"
        >
          {activeFlow.id}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-medium leading-tight text-parchment">
            <span className="sr-only">{formatUi(s.flowLabel, { id: activeFlow.id })}: </span>
            {t(activeFlow.name)}
          </p>
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-sand sm:line-clamp-1">{t(activeFlow.summary)}</p>
        </div>
        <p className="hidden shrink-0 pt-0.5 font-mono text-[10.5px] uppercase tracking-[0.2em] text-ash sm:block">
          {formatUi(s.flowStep, { current: stepIndex + 1, total: steps.length })}
        </p>
        <button type="button" onClick={props.onClose} className={cn(ROUND_BUTTON, "h-8 w-8")}>
          <span aria-hidden>×</span>
          <span className="sr-only">{s.flowClose}</span>
        </button>
      </div>

      <div className="mt-3 rounded-xl border border-parchment/10 bg-night/60 px-3.5 py-3">
        <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-ash sm:hidden">
          {formatUi(s.flowStep, { current: stepIndex + 1, total: steps.length })}
        </p>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="min-w-0 text-[14px] font-medium leading-snug text-parchment">
            {fromNode ? <span className="font-normal text-ash">{t(fromNode.label)} → </span> : null}
            <span className="inline-flex items-center gap-2">
              <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-ember shadow-[0_0_10px_2px_rgba(214,133,47,0.6)]" />
              {t(step.node.label)}
            </span>
          </p>
          <button
            type="button"
            onClick={() => props.onOpenNode(step.nodeId)}
            className="shrink-0 rounded text-[11.5px] text-sand underline decoration-parchment/30 underline-offset-4 transition-colors hover:text-parchment focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
          >
            {s.flowOpenNode}
          </button>
        </div>
        <p className="mt-1.5 text-[13px] leading-relaxed text-sand">{t(step.note)}</p>
        <p className="mt-2 flex items-center gap-2 text-[11.5px] leading-snug text-ash">{hopLine}</p>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <button
          ref={refs.prev}
          type="button"
          aria-disabled={first}
          onClick={() => !first && props.onStep(stepIndex - 1, "prev")}
          className={ROUND_BUTTON}
        >
          <span aria-hidden>‹</span>
          <span className="sr-only">{s.flowPrev}</span>
        </button>
        <button
          ref={refs.play}
          type="button"
          onClick={props.onTogglePlay}
          className="inline-flex h-9 items-center gap-2 rounded-full bg-parchment px-4 text-[13px] font-medium text-night transition-colors hover:bg-ember-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-night"
        >
          <span aria-hidden className="w-3 text-center">{playing ? "❚❚" : atEndStopped ? "↺" : "▶"}</span>
          {playing ? s.flowPause : atEndStopped ? s.flowReplay : s.flowPlay}
        </button>
        <button
          ref={refs.next}
          type="button"
          aria-disabled={last}
          onClick={() => !last && props.onStep(stepIndex + 1, "next")}
          className={ROUND_BUTTON}
        >
          <span aria-hidden>›</span>
          <span className="sr-only">{s.flowNext}</span>
        </button>
        <ol aria-label={s.flowProgress} className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {steps.map((item, position) => (
            <li key={`${item.nodeId}-${position}`} className="flex">
              <button
                type="button"
                onClick={() => props.onStep(position, "dot")}
                aria-current={position === stepIndex ? "step" : undefined}
                aria-label={`${formatUi(s.flowStep, { current: position + 1, total: steps.length })}: ${t(item.node.label)}`}
                className={cn(
                  "h-2.5 rounded-full transition-all duration-300 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70 focus-visible:ring-offset-2 focus-visible:ring-offset-night",
                  position === stepIndex
                    ? "w-6 bg-ember"
                    : position < stepIndex
                      ? "w-2.5 bg-ember/50 hover:bg-ember/80"
                      : "w-2.5 bg-parchment/20 hover:bg-parchment/40"
                )}
              />
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
