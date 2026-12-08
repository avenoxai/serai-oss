// Keyboard focus for the spine-flow player. The dock swaps between two different UIs (the flow
// picker and the player), so every action that swaps it or disables the control under the
// keyboard must say where focus goes next — otherwise it drops to <body>. One pure decision,
// tested on its own; the dock just applies it.

export type DockFocusTarget =
  | { kind: "play" }
  | { kind: "prev" }
  | { kind: "next" }
  | { kind: "chip"; flowId: string };

export type DockAction =
  /** A flow was loaded — from a picker chip, the hero, the flows list or the detail panel. */
  | { type: "open" }
  /** The player was closed; the picker comes back. */
  | { type: "close"; flowId: string }
  /** A step control moved the flow to `stepIndex` (0-based) of `total`. */
  | { type: "step"; via: "prev" | "next" | "dot"; stepIndex: number; total: number }
  /** Autoplay advanced or finished on its own: never steal focus for that. */
  | { type: "autoplay" };

/**
 * Where keyboard focus should land after an action, or `null` to leave it where it is.
 *
 * - opening a flow focuses Play, the player's primary control;
 * - closing it focuses the chip of the flow just closed, so the visitor is back where they were;
 * - Prev reaching the first step moves to Next (Prev has nothing left to do), and Next reaching
 *   the last step moves to Play (which now reads Replay); a one-step flow lands on Play;
 * - progress dots and autoplay never move focus.
 */
export function dockFocusAfter(action: DockAction): DockFocusTarget | null {
  switch (action.type) {
    case "open":
      return { kind: "play" };
    case "close":
      return { kind: "chip", flowId: action.flowId };
    case "step": {
      if (action.via === "dot") return null;
      if (action.total <= 1) return { kind: "play" };
      if (action.via === "prev" && action.stepIndex <= 0) return { kind: "next" };
      if (action.via === "next" && action.stepIndex >= action.total - 1) return { kind: "play" };
      return null;
    }
    case "autoplay":
      return null;
  }
}
