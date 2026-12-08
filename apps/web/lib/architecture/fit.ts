// Scale-to-fit for the five-column canvas. The canvas lays out at a comfortable design width
// and, when the room is narrower, is scaled down as a whole (CSS transform) instead of scrolling
// sideways or clipping. Wires are measured in the canvas's own (unscaled) coordinates, so they
// stay exact at any scale. Pure, so the arithmetic is tested without a DOM.

/** Narrowest width the canvas is laid out at; below it the whole canvas scales down. */
export const CANVAS_DESIGN_WIDTH = 1300;
/** Widest the canvas grows. */
export const CANVAS_MAX_WIDTH = 1640;
/** Width of the desktop detail drawer, and the gutter kept clear beside it. */
export const DRAWER_WIDTH = 384;
export const DRAWER_GUTTER = 12;

/**
 * Viewport width from which the five-column canvas is used at all (below it: the stacked,
 * layer-by-layer layout). At this width the canvas is scaled to about 0.85, the smallest scale
 * that still reads comfortably. Mirrored by the `min-[1100px]:` / `max-[1099px]:` classes.
 */
export const CANVAS_MIN_VIEWPORT = 1100;
/**
 * Viewport width from which the detail panel is a side drawer that the canvas makes room for;
 * narrower screens get a bottom sheet instead, because making room there would shrink the map
 * past legibility.
 */
export const SIDE_DRAWER_MIN_VIEWPORT = 1360;

export interface CanvasFit {
  /** Width the grid is laid out at (px, before scaling). */
  layoutWidth: number;
  /** Uniform scale applied to the laid-out canvas (≤ 1). */
  scale: number;
  /** Left offset that centres the scaled canvas in the room left for it. */
  offsetLeft: number;
}

/**
 * Fit the canvas into `available` pixels, of which `reserved` (the open side drawer and its
 * gutter) sits on the right and must stay clear.
 */
export function fitCanvas(input: {
  available: number;
  reserved?: number;
  min?: number;
  max?: number;
}): CanvasFit {
  const min = input.min ?? CANVAS_DESIGN_WIDTH;
  const max = Math.max(input.max ?? CANVAS_MAX_WIDTH, min);
  const available = Number.isFinite(input.available) ? Math.max(0, input.available) : 0;
  const reserved = Number.isFinite(input.reserved ?? 0) ? Math.max(0, input.reserved ?? 0) : 0;
  const room = Math.max(0, available - reserved);
  const layoutWidth = Math.min(Math.max(room, min), max);
  const scale = room >= min ? 1 : room / min;
  const offsetLeft = Math.max(0, (room - layoutWidth * scale) / 2);
  return { layoutWidth, scale, offsetLeft };
}
