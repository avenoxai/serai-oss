"use client";

import { useEffect, useRef } from "react";
import { useReducedMotion } from "framer-motion";
import { cn } from "@/lib/utils";

/**
 * How long the outgoing clip dissolves into the restarting clip. Long enough to
 * read as a deliberate settle, short enough that a viewer never sits through dead
 * air. Tuned against the 8s hero clip.
 */
const CROSSFADE_SECONDS = 0.9;
const CROSSFADE_DURATION = `${CROSSFADE_SECONDS * 1000}ms`;

type SeamlessVideoProps = {
  src: string;
  srcWebm?: string;
  poster?: string;
  /**
   * Retained for API compatibility (VideoFrame forwards it). No longer eager-fetches: both
   * layers now carry `preload="none"` and start only after idle, so the ~1.1MB clip never
   * competes with hydration — the preloaded poster covers first paint regardless.
   */
  priority?: boolean;
  className?: string;
};

type HandoffVideo = Pick<HTMLVideoElement, "currentTime" | "play">;

/**
 * Start the hidden layer before a crossfade can commit. `play()` resolves only once the browser
 * has actually begun playback, so a slow fetch/decode keeps the poster-backed outgoing layer
 * visible. If playback is rejected, restart the outgoing layer instead of fading to black.
 */
export async function startIncomingVideo(
  incoming: HandoffVideo,
  outgoing: HandoffVideo,
  shouldRestartOutgoing: () => boolean = () => true
): Promise<boolean> {
  incoming.currentTime = 0;
  try {
    await incoming.play();
    return true;
  } catch {
    if (shouldRestartOutgoing()) {
      outgoing.currentTime = 0;
      try {
        await outgoing.play();
      } catch {
        // The visible poster/first frame remains the honest fallback when playback is unavailable.
      }
    }
    return false;
  }
}

/**
 * A seamlessly-looping video. A native `loop` hard-cuts from the last frame back
 * to the first, which reads as a jump unless the footage was authored loop-matched.
 * Instead we stack two copies of the clip: while one plays, the other waits at
 * frame 0, and as the playing copy approaches its end we start the waiting copy and
 * crossfade opacity between them. The seam is dissolved, not cut, so the loop reads
 * as intentional craft and runs forever.
 *
 * Playback is entirely JS-driven and deferred: both layers use `preload="none"` with no
 * auto-play attribute, and the first play is scheduled after idle so the ~1.1MB clip never
 * competes with hydration. Until then — and if JS never runs — the poster holds first paint.
 * Reduced motion renders the poster as a static <img> and fetches no video at all.
 */
export function SeamlessVideo({ src, srcWebm, poster, className }: SeamlessVideoProps) {
  const reduce = useReducedMotion();
  const aRef = useRef<HTMLVideoElement>(null);
  const bRef = useRef<HTMLVideoElement>(null);
  // 0 or 1 — which layer is currently the visible, playing one.
  const activeRef = useRef<0 | 1>(0);
  // Guards against re-triggering the handoff on every timeupdate inside the window.
  const fadingRef = useRef(false);

  useEffect(() => {
    if (reduce) return;
    const a = aRef.current;
    const b = bRef.current;
    if (!a || !b) return;
    const layers = [a, b] as const;
    let disposed = false;

    // JS owns playback end to end: both <video>s carry preload="none" and no auto-play
    // attribute, so zero video bytes are fetched during the interactive-critical window —
    // the preloaded poster covers first paint. We start the loop ourselves after idle, and
    // drive the crossfade by hand (native `loop` would hard-cut mid-dissolve anyway).

    async function onTimeUpdate(event: Event) {
      const el = event.currentTarget as HTMLVideoElement;
      const idx: 0 | 1 = el === a ? 0 : 1;
      // Only the visible layer arms the handoff; the hidden one is just waiting.
      if (idx !== activeRef.current || fadingRef.current) return;
      const { duration, currentTime } = el;
      if (!Number.isFinite(duration) || duration === 0) return;
      if (currentTime < duration - CROSSFADE_SECONDS) return;

      fadingRef.current = true;
      const nextIdx: 0 | 1 = idx === 0 ? 1 : 0;
      const incoming = layers[nextIdx];
      const outgoing = el;

      const incomingStarted = await startIncomingVideo(
        incoming,
        outgoing,
        () => !disposed && activeRef.current === idx
      );
      if (!incomingStarted) {
        fadingRef.current = false;
        return;
      }
      // The play promise can settle after unmount or after another state reset. Never commit a
      // stale opacity swap; stop the no-longer-owned layer and leave the visible one untouched.
      if (disposed || activeRef.current !== idx) {
        incoming.pause();
        incoming.currentTime = 0;
        fadingRef.current = false;
        return;
      }
      // CSS transition on opacity tweens the dissolve for us.
      incoming.style.opacity = "1";
      outgoing.style.opacity = "0";
      activeRef.current = nextIdx;

      window.setTimeout(() => {
        outgoing.pause();
        outgoing.currentTime = 0;
        fadingRef.current = false;
      }, CROSSFADE_SECONDS * 1000);
    }

    a.addEventListener("timeupdate", onTimeUpdate);
    b.addEventListener("timeupdate", onTimeUpdate);

    // Defer the ~1.1MB fetch+decode out of the interactive-critical window. Calling play() on
    // a preload="none" element is what actually kicks off the network request, so gating that
    // first play behind requestIdleCallback keeps the video from competing with hydration; a
    // 1.2s setTimeout backstops browsers without rIC (Safari) and pages that never go idle.
    // The hero is above the fold at load, so idle fires long before it could scroll away.
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      a.play().catch(() => {});
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | undefined;
    let timeoutId: number | undefined;
    if (typeof w.requestIdleCallback === "function") {
      idleId = w.requestIdleCallback(start, { timeout: 1200 });
    } else {
      timeoutId = window.setTimeout(start, 1200);
    }

    return () => {
      disposed = true;
      a.removeEventListener("timeupdate", onTimeUpdate);
      b.removeEventListener("timeupdate", onTimeUpdate);
      a.pause();
      b.pause();
      if (idleId !== undefined && typeof w.cancelIdleCallback === "function") w.cancelIdleCallback(idleId);
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, [reduce]);

  // Reduced motion: no auto-playing, dissolving loop — hold on the poster still.
  if (reduce && poster) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={poster} alt="" className={cn("h-full w-full object-cover", className)} decoding="async" />
    );
  }

  const sources = (
    <>
      {srcWebm ? <source src={srcWebm} type="video/webm" /> : null}
      <source src={src} type="video/mp4" />
    </>
  );

  return (
    <>
      <video
        ref={aRef}
        className={cn("absolute inset-0 h-full w-full object-cover transition-opacity ease-in-out", className)}
        style={{ opacity: 1, transitionDuration: CROSSFADE_DURATION }}
        // No auto-play / no loop / preload="none": the effect above starts playback after idle,
        // so nothing is fetched during the critical window. The poster covers first paint.
        muted
        playsInline
        preload="none"
        poster={poster}
      >
        {sources}
      </video>
      <video
        ref={bRef}
        className={cn("absolute inset-0 h-full w-full object-cover transition-opacity ease-in-out", className)}
        style={{ opacity: 0, transitionDuration: CROSSFADE_DURATION }}
        // Second crossfade layer — must never preload eagerly; the effect plays it on handoff.
        muted
        playsInline
        preload="none"
        aria-hidden
      >
        {sources}
      </video>
    </>
  );
}
