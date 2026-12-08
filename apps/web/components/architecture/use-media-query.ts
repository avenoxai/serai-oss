"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * Five-column canvas (scaled to fit) from 1100px; stacked layer-by-layer list below. Mirrors
 * CANVAS_MIN_VIEWPORT in lib/architecture/fit.ts and the `min-[1100px]:` classes.
 */
export const DESKTOP_QUERY = "(min-width: 1100px)";
/** Side detail drawer (with the canvas making room) from 1360px; a bottom sheet below. */
export const SIDE_DRAWER_QUERY = "(min-width: 1360px)";
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Subscribe to a media query. `serverValue` is what the server render (and the hydration pass)
 * assumes; the real value takes over right after hydration. Layout itself is pure CSS, so this
 * only steers behaviour (wire measuring, focus trapping, motion), never the SSR markup.
 */
export function useMediaQuery(query: string, serverValue: boolean): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query]
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(query).matches
        : serverValue,
    () => serverValue
  );
}
