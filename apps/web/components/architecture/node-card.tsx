"use client";

import { memo, useCallback, type FocusEvent, type PointerEvent } from "react";
import type { NodeTone } from "@/lib/architecture/emphasis";
import { cn } from "@/lib/utils";

export interface NodeCardProps {
  id: string;
  label: string;
  purpose: string;
  /** "12 connections" — shown on the stacked (phone) layout, where there are no wires to read. */
  linksLabel: string;
  tone: NodeTone | undefined;
  dimmed: boolean;
  selected: boolean;
  /** Hide on the stacked layout (search filters there instead of dimming). */
  hiddenWhenStacked: boolean;
  /** Pulse the focus ring: the current step of a playing flow. */
  pulse: boolean;
  drawerId: string;
  register: (id: string, element: HTMLButtonElement | null) => void;
  onPointer: (id: string | null) => void;
  onFocusNode: (id: string | null) => void;
  onOpen: (id: string) => void;
}

/**
 * One piece of the system. A real button: its accessible name is the label and its description
 * the purpose, it opens the detail dialog, and hover/focus light up its wires. Deliberately no
 * transforms — the wire layer measures these rectangles, so a card never moves under a hover.
 */
export const NodeCard = memo(function NodeCard(props: NodeCardProps) {
  const { id, register, onPointer, onFocusNode, onOpen } = props;
  const ref = useCallback((element: HTMLButtonElement | null) => register(id, element), [register, id]);
  const labelId = `arch-node-${id}-label`;
  const purposeId = `arch-node-${id}-purpose`;

  const onPointerEnter = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse") onPointer(id);
    },
    [id, onPointer]
  );
  const onPointerLeave = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse") onPointer(null);
    },
    [onPointer]
  );
  // Keyboard focus spotlights the piece like a hover does. A mouse click also focuses the button;
  // `:focus-visible` tells the two apart so a click does not leave a sticky spotlight behind.
  const onFocus = useCallback(
    (event: FocusEvent<HTMLButtonElement>) => {
      let visible = true;
      try {
        visible = event.currentTarget.matches(":focus-visible");
      } catch {
        visible = true;
      }
      if (visible) onFocusNode(id);
    },
    [id, onFocusNode]
  );
  const onBlur = useCallback(() => onFocusNode(null), [onFocusNode]);
  const onClick = useCallback(() => onOpen(id), [id, onOpen]);

  const { tone, dimmed, selected, pulse } = props;

  return (
    <li className={cn("list-none", props.hiddenWhenStacked && "max-[1099px]:hidden")}>
      <button
        ref={ref}
        type="button"
        data-node-id={id}
        aria-labelledby={labelId}
        aria-describedby={purposeId}
        aria-haspopup="dialog"
        aria-expanded={selected}
        aria-controls={selected ? props.drawerId : undefined}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onFocus={onFocus}
        onBlur={onBlur}
        onClick={onClick}
        className={cn(
          "relative block w-full rounded-xl border px-3 py-2.5 text-left",
          "transition-[opacity,border-color,background-color,box-shadow] duration-300 motion-reduce:transition-none",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember/80 focus-visible:ring-offset-2 focus-visible:ring-offset-night",
          "border-parchment/[0.09] bg-[#0d0c0b] hover:border-parchment/30 hover:bg-[#12100e]",
          tone === "focus" &&
            "border-ember/80 bg-[#1b130b] shadow-[0_0_0_1px_rgba(214,133,47,0.35),0_0_30px_-6px_rgba(214,133,47,0.55)] hover:border-ember/80 hover:bg-[#1b130b]",
          tone === "lit" && "border-ember/45 bg-[#15100b]",
          tone === "trail" && "border-ember/35 bg-[#130f0b]",
          tone === "upcoming" && "border-parchment/25",
          dimmed && "opacity-[0.26]",
          selected && tone !== "focus" && "border-parchment/60"
        )}
      >
        {pulse ? (
          <span
            aria-hidden
            className="pointer-events-none absolute -inset-1 rounded-[14px] border border-ember/70 motion-safe:animate-ping motion-reduce:hidden [animation-duration:1.8s]"
          />
        ) : null}
        <span id={labelId} className="block text-[13px] font-medium leading-snug text-parchment">
          {props.label}
        </span>
        <span id={purposeId} className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-sand">
          {props.purpose}
        </span>
        <span
          aria-hidden
          className="mt-2 flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.18em] text-ash min-[1100px]:hidden"
        >
          {props.linksLabel}
          <span className="text-sand">→</span>
        </span>
      </button>
    </li>
  );
});
