"use client";

import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";
import {
  flowsThroughNode,
  incomingEdges,
  outgoingEdges,
  type ArchGraphIndex,
  type EdgeRef
} from "@/lib/architecture/graph";
import type { ArchitectureMap, ArchLayer, ArchNode } from "@/lib/architecture/types";
import { edgeKindLabel, formatUi } from "@/lib/architecture/ui-strings";
import { EDGE_KINDS } from "@/lib/architecture/wires";
import { cn } from "@/lib/utils";
import { useArchCopy } from "./copy-context";
import { KindSwatch } from "./kind-swatch";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Detail panel for one piece: a right-hand drawer on wide screens (non-modal, and the canvas
 * shrinks to make room so the drawer never covers what it describes) and a modal bottom sheet
 * everywhere else (backdrop, focus trapped, page scroll locked). Focus lands on the title whenever the piece changes; the page closes it on
 * Escape and hands focus back to the piece's card.
 */
export function NodeDrawer(props: {
  dialogId: string;
  node: ArchNode;
  map: ArchitectureMap;
  index: ArchGraphIndex;
  layers: readonly ArchLayer[];
  mode: "side" | "sheet";
  onClose: () => void;
  onJump: (id: string) => void;
  onPlayFlow: (flowId: string) => void;
}) {
  const { s, t } = useArchCopy();
  const { node, index } = props;
  const modal = props.mode === "sheet";
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = `${props.dialogId}-title`;

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [node.id]);

  useEffect(() => {
    if (!modal) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [modal]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!modal || event.key !== "Tab" || !dialogRef.current) return;
    const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === headingRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const layer = props.layers.find((candidate) => candidate.id === node.layer);
  const cluster = node.cluster ? props.map.clusters.find((candidate) => candidate.id === node.cluster) : undefined;
  const flows = useMemo(() => flowsThroughNode(props.map, node.id), [props.map, node.id]);
  const does = node.does.map((item) => t(item)).filter((item) => item.trim().length > 0);

  return (
    <>
      {modal ? (
        <div
          aria-hidden
          onClick={props.onClose}
          className="fixed inset-0 z-[60] bg-night/70 backdrop-blur-sm motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200"
        />
      ) : null}
      <div
        ref={dialogRef}
        id={props.dialogId}
        role="dialog"
        aria-modal={modal ? true : undefined}
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        className={cn(
          "fixed z-[61] flex flex-col bg-[#0c0b0a]/[0.97] backdrop-blur-xl",
          "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300",
          modal
            ? "inset-x-0 bottom-0 max-h-[85vh] rounded-t-2xl border-t border-parchment/15 shadow-[0_-30px_80px_-30px_rgba(0,0,0,0.95)] motion-safe:slide-in-from-bottom-8 sm:mx-auto sm:w-[min(40rem,calc(100vw-2rem))] sm:border-x"
            : "bottom-0 right-0 top-16 w-96 border-l border-parchment/15 shadow-[-30px_0_80px_-30px_rgba(0,0,0,0.95)] motion-safe:slide-in-from-right-8"
        )}
      >
        {modal ? <div aria-hidden className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-parchment/20" /> : null}
        <header className={cn("flex shrink-0 items-start gap-3 border-b border-parchment/10 px-5 pb-4", modal ? "pt-3" : "pt-5")}>
          <div className="min-w-0 flex-1">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.24em] text-ember-soft">
              {layer ? t(layer.name) : node.layer}
              {cluster ? <span className="text-sand"> · {t(cluster.name)}</span> : null}
            </p>
            <h2
              id={titleId}
              ref={headingRef}
              tabIndex={-1}
              className="mt-2 break-words font-serif text-[1.65rem] leading-tight text-parchment focus:outline-none"
            >
              {t(node.label)}
            </h2>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-parchment/15 text-lg text-parchment transition-colors hover:border-ember/60 hover:text-ember-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
          >
            <span aria-hidden>×</span>
            <span className="sr-only">{s.drawerClose}</span>
          </button>
        </header>

        <div className="flex-1 space-y-7 overflow-y-auto overscroll-contain px-5 py-5">
          <p className="break-words text-[14.5px] leading-relaxed text-parchment/90">{t(node.purpose)}</p>

          {does.length > 0 ? (
            <section aria-labelledby={`${props.dialogId}-does`}>
              <DrawerHeading id={`${props.dialogId}-does`}>{s.drawerWhatItDoes}</DrawerHeading>
              <ul className="mt-3 space-y-2">
                {does.map((item, position) => (
                  <li key={position} className="flex gap-3 text-[13.5px] leading-relaxed text-sand">
                    <span aria-hidden className="mt-[0.6rem] h-1 w-1 shrink-0 rounded-full bg-ember" />
                    <span className="min-w-0 break-words">{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <ConnectionList
            headingId={`${props.dialogId}-out`}
            title={s.drawerOutgoing}
            empty={s.drawerNoOutgoing}
            refs={outgoingEdges(index, node.id)}
            direction="out"
            index={index}
            onJump={props.onJump}
          />
          <ConnectionList
            headingId={`${props.dialogId}-in`}
            title={s.drawerIncoming}
            empty={s.drawerNoIncoming}
            refs={incomingEdges(index, node.id)}
            direction="in"
            index={index}
            onJump={props.onJump}
          />

          {flows.length > 0 ? (
            <section aria-labelledby={`${props.dialogId}-flows`}>
              <DrawerHeading id={`${props.dialogId}-flows`}>{s.drawerFlows}</DrawerHeading>
              <ul className="mt-3 flex flex-wrap gap-2">
                {flows.map((flow) => (
                  <li key={flow.id}>
                    <button
                      type="button"
                      onClick={() => props.onPlayFlow(flow.id)}
                      aria-label={formatUi(s.flowChipAria, { id: flow.id, name: t(flow.name) })}
                      className="group flex items-center gap-2 rounded-full border border-parchment/15 py-1 pl-1 pr-3 text-[12.5px] text-parchment transition-colors hover:border-ember/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
                    >
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-ember/15 font-serif text-[13px] text-ember-soft">
                        {flow.id}
                      </span>
                      {t(flow.name)}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </div>
    </>
  );
}

function DrawerHeading({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h3 id={id} className="flex items-center gap-2 font-mono text-[10.5px] uppercase tracking-[0.24em] text-sand">
      <span aria-hidden className="h-px w-4 bg-ember/70" />
      {children}
    </h3>
  );
}

function ConnectionList(props: {
  headingId: string;
  title: string;
  empty: string;
  refs: readonly EdgeRef[];
  direction: "out" | "in";
  index: ArchGraphIndex;
  onJump: (id: string) => void;
}) {
  const { s, t } = useArchCopy();
  const sorted = [...props.refs].sort(
    (a, b) => EDGE_KINDS.indexOf(a.edge.kind) - EDGE_KINDS.indexOf(b.edge.kind) || a.index - b.index
  );
  return (
    <section aria-labelledby={props.headingId}>
      <DrawerHeading id={props.headingId}>
        {props.title}
        <span className="text-ash">({sorted.length})</span>
      </DrawerHeading>
      {sorted.length === 0 ? (
        <p className="mt-3 text-[13px] text-ash">{props.empty}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {sorted.map((ref) => {
            const otherId = props.direction === "out" ? ref.edge.to : ref.edge.from;
            const other = props.index.nodes.get(otherId);
            if (!other) return null;
            const describedBy = `${props.headingId}-${ref.index}`;
            return (
              <li key={ref.index}>
                <button
                  type="button"
                  onClick={() => props.onJump(otherId)}
                  aria-label={formatUi(s.drawerJump, { label: t(other.label) })}
                  aria-describedby={describedBy}
                  className="group flex w-full items-start gap-3 rounded-xl border border-parchment/10 bg-night/50 px-3 py-2.5 text-left transition-colors hover:border-ember/50 hover:bg-[#15100b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/70"
                >
                  <KindSwatch kind={ref.edge.kind} className="mt-[0.45rem]" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[13px] font-medium leading-snug text-parchment">
                      <span aria-hidden className="text-ash">
                        {props.direction === "out" ? "→" : "←"}
                      </span>
                      <span className="min-w-0 break-words">{t(other.label)}</span>
                    </span>
                    <span id={describedBy} className="mt-0.5 block break-words text-[12px] leading-snug text-sand">
                      {t(ref.edge.purpose)}
                      <span className="mt-1 block font-mono text-[9.5px] uppercase tracking-[0.2em] text-ash">
                        {edgeKindLabel(s, ref.edge.kind)}
                      </span>
                    </span>
                  </span>
                  <span aria-hidden className="mt-0.5 text-sand transition-transform group-hover:translate-x-0.5">
                    ›
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
