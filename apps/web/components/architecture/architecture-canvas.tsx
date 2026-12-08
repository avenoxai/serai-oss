"use client";

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { MapEmphasis } from "@/lib/architecture/emphasis";
import type { ResolvedFlowStep } from "@/lib/architecture/flows";
import {
  groupCoreByCluster,
  nodeDegree,
  nodesInLayer,
  type ArchGraphIndex
} from "@/lib/architecture/graph";
import type { ArchEdgeKind, ArchitectureMap, ArchLayer, ArchNode } from "@/lib/architecture/types";
import { fitCanvas, type CanvasFit } from "@/lib/architecture/fit";
import { formatCount } from "@/lib/architecture/ui-strings";
import {
  computeLoopSides,
  connectorPath,
  layoutWires,
  type Rect,
  type Side,
  type WirePath
} from "@/lib/architecture/wires";
import { cn } from "@/lib/utils";
import { useArchCopy } from "./copy-context";
import { NodeCard } from "./node-card";
import { WireLayer, type FlowOverlay } from "./wire-layer";

interface Geometry {
  width: number;
  height: number;
  /** Laid-out (unscaled) height of the canvas, for sizing the frame around a scaled canvas. */
  naturalHeight: number;
  rects: Map<string, Rect>;
  loopSides: Map<string, Side>;
  wires: WirePath[];
  wireByIndex: Map<number, WirePath>;
}

export interface ArchitectureCanvasProps {
  map: ArchitectureMap;
  layers: readonly ArchLayer[];
  index: ArchGraphIndex;
  emphasis: MapEmphasis;
  hiddenKinds: ReadonlySet<ArchEdgeKind>;
  selectedId: string | null;
  searchMatches: ReadonlySet<string> | null;
  flowStep: ResolvedFlowStep | null;
  flowKey: string;
  isDesktop: boolean;
  reducedMotion: boolean;
  /** Pixels on the right kept clear for the open side drawer (0 when closed). */
  reservedRight: number;
  cardRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  drawerId: string;
  register: (id: string, element: HTMLButtonElement | null) => void;
  onPointer: (id: string | null) => void;
  onFocusNode: (id: string | null) => void;
  onOpen: (id: string) => void;
}

// Column index → explicit grid column, so a layer always lands in its slot even if content order
// ever drifts. Literal class strings keep Tailwind's scanner happy.
const COLUMN_START = [
  "min-[1100px]:col-start-1",
  "min-[1100px]:col-start-2",
  "min-[1100px]:col-start-3",
  "min-[1100px]:col-start-4",
  "min-[1100px]:col-start-5"
];

export function ArchitectureCanvas(props: ArchitectureCanvasProps) {
  const { map, layers, index, emphasis, isDesktop, cardRefs, flowStep, flowKey } = props;
  const { locale, s, t } = useArchCopy();
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const [fit, setFit] = useState<CanvasFit | null>(null);
  const { reservedRight } = props;

  // Scale to fit: lay the canvas out at a readable design width and scale the whole thing down
  // when the room is narrower (never a sideways scroll or a silent clip). Re-fit when the frame
  // resizes or the side drawer takes or gives back its room.
  useEffect(() => {
    if (!isDesktop) {
      setFit(null);
      return;
    }
    const frame = frameRef.current;
    if (!frame || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = fitCanvas({ available: frame.clientWidth, reserved: reservedRight });
      setFit((previous) =>
        previous &&
        previous.layoutWidth === next.layoutWidth &&
        Math.abs(previous.scale - next.scale) < 0.001 &&
        Math.abs(previous.offsetLeft - next.offsetLeft) < 0.5
          ? previous
          : next
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [isDesktop, reservedRight]);

  const loopGroups = useMemo(
    () =>
      layers.map((layer, position) => ({
        ids: nodesInLayer(map, layer.id).map((node) => node.id),
        // Single-column layers loop outward on the side facing the neighbouring gap.
        fallback: (position === layers.length - 1 ? "left" : "right") as Side
      })),
    [layers, map]
  );

  // Measure every card in one read pass and lay out all wires in one compute pass, batched into a
  // single animation frame. ResizeObserver watches the canvas and every card, so font loading,
  // a language switch (text reflows) or a viewport resize all re-measure; nothing else does.
  useEffect(() => {
    if (!isDesktop) {
      setGeometry(null);
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    let disposed = false;

    const measure = () => {
      frame = 0;
      if (disposed) return;
      const base = canvas.getBoundingClientRect();
      // Measured boxes are visual (post-transform); wires live in the canvas's own coordinates,
      // so divide by the scale actually on screen right now (also correct mid-transition).
      const scale = canvas.offsetWidth > 0 && base.width > 0 ? base.width / canvas.offsetWidth : 1;
      const rects = new Map<string, Rect>();
      for (const [id, element] of cardRefs.current) {
        if (!canvas.contains(element)) continue;
        const box = element.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        rects.set(id, {
          x: (box.left - base.left) / scale,
          y: (box.top - base.top) / scale,
          w: box.width / scale,
          h: box.height / scale
        });
      }
      const loopSides = computeLoopSides(loopGroups, rects);
      const wires = layoutWires(rects, index.validEdges, loopSides);
      setGeometry({
        width: canvas.scrollWidth,
        height: canvas.scrollHeight,
        naturalHeight: canvas.offsetHeight,
        rects,
        loopSides,
        wires,
        wireByIndex: new Map(wires.map((wire) => [wire.index, wire]))
      });
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(measure);
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    for (const element of cardRefs.current.values()) {
      if (canvas.contains(element)) observer.observe(element);
    }
    schedule();
    document.fonts?.ready.then(schedule).catch(() => undefined);

    return () => {
      disposed = true;
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [isDesktop, index, loopGroups, cardRefs, locale]);

  const overlay = useMemo<FlowOverlay | null>(() => {
    if (!geometry || !flowStep?.fromNodeId) return null;
    const { hop } = flowStep;
    if (hop.kind === "direct") {
      const wire = geometry.wireByIndex.get(hop.edgeIndex);
      return wire ? { key: flowKey, d: wire.d, reverse: hop.direction === "reverse", ghost: false } : null;
    }
    if (hop.kind === "indirect") {
      const from = geometry.rects.get(flowStep.fromNodeId);
      const to = geometry.rects.get(flowStep.nodeId);
      if (!from || !to) return null;
      const side = geometry.loopSides.get(flowStep.fromNodeId) ?? "right";
      return { key: flowKey, d: connectorPath(from, to, side), reverse: false, ghost: true };
    }
    return null;
  }, [geometry, flowStep, flowKey]);

  const pulseId = flowStep && emphasis.reason === "flow" ? flowStep.nodeId : null;

  const renderCard = (node: ArchNode) => {
    const tone = emphasis.nodes.get(node.id);
    const degree = nodeDegree(index, node.id);
    return (
      <NodeCard
        key={node.id}
        id={node.id}
        label={t(node.label)}
        purpose={t(node.purpose)}
        linksLabel={formatCount(degree, s.nodeLinksOne, s.nodeLinksMany)}
        tone={tone}
        dimmed={emphasis.active && tone === undefined}
        selected={props.selectedId === node.id}
        hiddenWhenStacked={props.searchMatches !== null && !props.searchMatches.has(node.id)}
        pulse={pulseId === node.id}
        drawerId={props.drawerId}
        register={props.register}
        onPointer={props.onPointer}
        onFocusNode={props.onFocusNode}
        onOpen={props.onOpen}
      />
    );
  };

  const scaled = Boolean(fit && fit.scale < 1);

  return (
    <div
      ref={frameRef}
      className="relative min-[1100px]:overflow-clip min-[1100px]:transition-[height] min-[1100px]:duration-300 motion-reduce:transition-none"
      style={scaled && fit && geometry ? { height: Math.ceil(geometry.naturalHeight * fit.scale) } : undefined}
    >
      <div
        ref={canvasRef}
        data-canvas-scale={fit ? fit.scale.toFixed(3) : undefined}
        className={cn(
          "relative mx-auto w-full max-w-[1640px] px-5 pb-4 sm:px-6",
          "min-[1100px]:grid min-[1100px]:gap-x-14 min-[1100px]:px-10 min-[1100px]:pt-2",
          "min-[1100px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2.15fr)_minmax(0,2fr)_minmax(0,1fr)]",
          "min-[1100px]:origin-top-left min-[1100px]:transition-[transform,margin-left] min-[1100px]:duration-300 min-[1100px]:ease-out motion-reduce:transition-none"
        )}
        style={
          fit
            ? {
                width: fit.layoutWidth,
                maxWidth: "none",
                marginLeft: fit.offsetLeft,
                marginRight: 0,
                transform: scaled ? `scale(${fit.scale})` : undefined
              }
            : undefined
        }
      >
        {isDesktop && geometry ? (
          <WireLayer
            width={geometry.width}
            height={geometry.height}
            wires={geometry.wires}
            emphasis={emphasis}
            hiddenKinds={props.hiddenKinds}
            overlay={overlay}
            reducedMotion={props.reducedMotion}
          />
        ) : null}

        {layers.map((layer, position) => {
          const nodes = nodesInLayer(map, layer.id);
          const hiddenByLayer =
            props.searchMatches !== null && !nodes.some((node) => props.searchMatches?.has(node.id));
          return (
            <section
              key={layer.id}
              id={`layer-${layer.id}`}
              aria-labelledby={`arch-layer-${layer.id}`}
              className={cn(
                "relative z-10 flex scroll-mt-44 flex-col pt-10 first:pt-2 min-[1100px]:row-start-1 min-[1100px]:scroll-mt-36 min-[1100px]:pt-0",
                COLUMN_START[position],
                hiddenByLayer && "max-[1099px]:hidden"
              )}
            >
              <header className="mb-5 max-[1099px]:border-b max-[1099px]:border-parchment/10 max-[1099px]:pb-4">
                <div className="flex items-center gap-2.5">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ember shadow-[0_0_12px_2px_rgba(214,133,47,0.55)]" />
                  <span className="font-mono text-[10.5px] tracking-[0.3em] text-ash">
                    {String(position + 1).padStart(2, "0")}
                  </span>
                  <h3
                    id={`arch-layer-${layer.id}`}
                    className="font-mono text-[11px] uppercase tracking-[0.26em] text-parchment"
                  >
                    {t(layer.name)}
                  </h3>
                </div>
                <p className="mt-2 text-[12.5px] leading-snug text-sand/90 min-[1100px]:line-clamp-3">{t(layer.blurb)}</p>
                <p className="mt-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-ash">
                  {formatCount(nodes.length, s.layerPiecesOne, s.layerPiecesMany)}
                </p>
              </header>

              <div className="min-[1100px]:my-auto">
                {layer.id === "core" ? (
                  <div className="space-y-6">
                    {groupCoreByCluster(map).map((group) => {
                      const clusterKey = group.cluster?.id ?? "__other";
                      const name = group.cluster ? t(group.cluster.name) : s.clusterOther;
                      const blurb = group.cluster ? t(group.cluster.blurb) : "";
                      const hiddenGroup =
                        props.searchMatches !== null &&
                        !group.nodes.some((node) => props.searchMatches?.has(node.id));
                      return (
                        <div
                          key={clusterKey}
                          role="group"
                          aria-labelledby={`arch-cluster-${clusterKey}`}
                          className={cn(hiddenGroup && "max-[1099px]:hidden")}
                        >
                          <h4
                            id={`arch-cluster-${clusterKey}`}
                            className="flex items-center gap-2 font-serif text-[15px] leading-tight text-parchment/90"
                          >
                            <span aria-hidden className="h-px w-4 shrink-0 bg-ember/70" />
                            {name}
                          </h4>
                          {blurb && blurb !== name ? (
                            <p className="mb-2.5 mt-1 pl-6 text-[11px] leading-snug text-ash">{blurb}</p>
                          ) : (
                            <div className="mb-2.5" />
                          )}
                          <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 max-[1099px]:lg:grid-cols-3">
                            {group.nodes.map(renderCard)}
                          </ul>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <ul
                    className={cn(
                      "grid grid-cols-1 gap-2.5 sm:grid-cols-2 max-[1099px]:lg:grid-cols-3",
                      layer.id === "data" ? "" : "min-[1100px]:grid-cols-1"
                    )}
                  >
                    {nodes.map(renderCard)}
                  </ul>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
