"use client";

import { memo } from "react";
import type { MapEmphasis } from "@/lib/architecture/emphasis";
import type { ArchEdgeKind } from "@/lib/architecture/types";
import { EDGE_KINDS, EDGE_KIND_STYLE, type WirePath } from "@/lib/architecture/wires";

export interface FlowOverlay {
  /** Changes per step so the overlay remounts and its motion restarts. */
  key: string;
  d: string;
  /** Travel from the path's end back to its start (a reverse wire). */
  reverse: boolean;
  /** No direct wire: draw a ghost connector instead of a lit one. */
  ghost: boolean;
}

/**
 * The resting web of wires. Its props only change when the canvas re-measures, a kind is toggled,
 * or the map switches between resting and emphasised — never on a plain hover — so the 181-path
 * group is not re-rendered as the pointer moves.
 */
const BaseWires = memo(function BaseWires({
  wires,
  hiddenKinds,
  quiet
}: {
  wires: readonly WirePath[];
  hiddenKinds: ReadonlySet<ArchEdgeKind>;
  quiet: boolean;
}) {
  return (
    <g
      fill="none"
      opacity={quiet ? 0.07 : 0.34}
      className="transition-opacity duration-300 motion-reduce:transition-none"
    >
      {wires.map((wire) => {
        if (hiddenKinds.has(wire.kind)) return null;
        const style = EDGE_KIND_STYLE[wire.kind];
        return (
          <path
            key={wire.index}
            d={wire.d}
            stroke={style.color}
            strokeWidth={1.1}
            strokeDasharray={style.dasharray}
            strokeLinecap={style.linecap}
          />
        );
      })}
    </g>
  );
});

function ToneWires({ wires, emphasis }: { wires: readonly WirePath[]; emphasis: MapEmphasis }) {
  if (emphasis.edges.size === 0) return null;
  const lit = wires.filter((wire) => emphasis.edges.has(wire.index));
  return (
    <g fill="none">
      {lit.map((wire) => {
        const tone = emphasis.edges.get(wire.index);
        const style = EDGE_KIND_STYLE[wire.kind];
        return (
          <path
            key={wire.index}
            d={wire.d}
            stroke={style.color}
            strokeWidth={tone === "current" ? 2.4 : tone === "trail" ? 1.5 : 1.8}
            strokeDasharray={style.dasharray}
            strokeLinecap={style.linecap}
            opacity={tone === "trail" ? 0.6 : 1}
            markerEnd={`url(#arch-arrow-${wire.kind})`}
            className="motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200"
          />
        );
      })}
    </g>
  );
}

function OverlayWire({ overlay, reducedMotion }: { overlay: FlowOverlay; reducedMotion: boolean }) {
  const stroke = overlay.ghost ? "#EDE6D6" : "#F0B566";
  return (
    <g fill="none" strokeLinecap="round">
      <path d={overlay.d} stroke="#E6A14E" strokeWidth={7} opacity={overlay.ghost ? 0.08 : 0.16} />
      <path
        d={overlay.d}
        stroke={stroke}
        strokeWidth={overlay.ghost ? 1.6 : 2.2}
        strokeDasharray={overlay.ghost ? "2 6" : "6 10"}
        opacity={overlay.ghost ? 0.75 : 0.95}
        className={
          overlay.reverse ? "motion-safe:animate-wire-flow [animation-direction:reverse]" : "motion-safe:animate-wire-flow"
        }
      />
      {reducedMotion ? null : (
        <g>
          <circle r={7} fill="#E6A14E" opacity={0.22}>
            <animateMotion
              dur="1.8s"
              repeatCount="indefinite"
              path={overlay.d}
              keyPoints={overlay.reverse ? "1;0" : "0;1"}
              keyTimes="0;1"
              calcMode="linear"
            />
          </circle>
          <circle r={3.4} fill="#F7D29B">
            <animateMotion
              dur="1.8s"
              repeatCount="indefinite"
              path={overlay.d}
              keyPoints={overlay.reverse ? "1;0" : "0;1"}
              keyTimes="0;1"
              calcMode="linear"
            />
          </circle>
        </g>
      )}
    </g>
  );
}

export function WireLayer({
  width,
  height,
  wires,
  emphasis,
  hiddenKinds,
  overlay,
  reducedMotion
}: {
  width: number;
  height: number;
  wires: readonly WirePath[];
  emphasis: MapEmphasis;
  hiddenKinds: ReadonlySet<ArchEdgeKind>;
  overlay: FlowOverlay | null;
  reducedMotion: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={width}
      height={height}
      className="pointer-events-none absolute left-0 top-0 z-0 overflow-visible"
    >
      <defs>
        {EDGE_KINDS.map((kind) => (
          <marker
            key={kind}
            id={`arch-arrow-${kind}`}
            viewBox="0 0 10 10"
            refX={9}
            refY={5}
            markerWidth={7}
            markerHeight={7}
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path d="M0 1 L10 5 L0 9 z" fill={EDGE_KIND_STYLE[kind].color} />
          </marker>
        ))}
      </defs>
      <BaseWires wires={wires} hiddenKinds={hiddenKinds} quiet={emphasis.active} />
      <ToneWires wires={wires} emphasis={emphasis} />
      {overlay ? <OverlayWire key={overlay.key} overlay={overlay} reducedMotion={reducedMotion} /> : null}
    </svg>
  );
}
