import { cn } from "@/lib/utils";
import { SeamlessVideo } from "./seamless-video";

type VideoFrameProps = {
  /** Video path under /public once real footage is produced. When absent, falls back to `still`, then the placeholder. */
  src?: string;
  /** Optional WebM source, served first for smaller payload with the mp4 `src` as fallback. */
  srcWebm?: string;
  /** Still image (a generated scene placeholder, or a video poster). Shown when there's no video. */
  still?: string;
  poster?: string;
  /** Shot direction shown on the placeholder so production knows exactly what goes here. */
  label: string;
  caption?: string;
  className?: string;
  /** Tailwind aspect ratio utility, e.g. "aspect-video". Ignored when `fill` is set. */
  aspect?: string;
  fill?: boolean;
  rounded?: boolean;
  /**
   * Above-the-fold media (the hero) loads eagerly with high fetch priority so it
   * doesn't wait behind lazy assets. Everything below the fold defaults to lazy.
   */
  priority?: boolean;
};

/**
 * Map a raster source (/landing/foo.png|jpg) to its pre-generated modern siblings.
 * Variants are produced by `apps/web/scripts/optimize-images.mjs` — any new still
 * dropped into /public/landing must be re-run through it or the <source> 404s and
 * the browser silently falls back to the original <img src>.
 */
function modernVariants(path: string): { avif: string; webp: string } | null {
  const m = path.match(/^(.*)\.(png|jpe?g)$/i);
  if (!m) return null;
  return { avif: `${m[1]}.avif`, webp: `${m[1]}.webp` };
}

/**
 * Swappable media slot. Drop a Seedance/imagegen asset into `src` and the placeholder
 * disappears — every shot on the landing routes through this one component.
 */
export function VideoFrame({
  src,
  srcWebm,
  still,
  poster,
  label,
  caption,
  className,
  aspect = "aspect-video",
  fill = false,
  rounded = true,
  priority = false
}: VideoFrameProps) {
  const stillVariants = still ? modernVariants(still) : null;
  // A <video> poster takes a single URL (no <picture> fallback), so serve the
  // lightweight webp variant instead of the multi-MB original raster.
  const posterSrc = poster ?? (still ? (stillVariants?.webp ?? still) : undefined);

  return (
    <div
      className={cn(
        "relative overflow-hidden bg-night-deep",
        rounded && "rounded-[inherit]",
        fill ? "h-full w-full" : aspect,
        className
      )}
    >
      {src ? (
        // Seamless crossfade loop — dissolves the last frame back into the first
        // instead of the jarring hard-cut a native `loop` produces. The hero video
        // IS the LCP, so `priority` fetches both layers eagerly for first paint.
        <SeamlessVideo src={src} srcWebm={srcWebm} poster={posterSrc} priority={priority} />
      ) : still ? (
        <picture className="block h-full w-full">
          {stillVariants ? <source srcSet={stillVariants.avif} type="image/avif" /> : null}
          {stillVariants ? <source srcSet={stillVariants.webp} type="image/webp" /> : null}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={still}
            alt={label}
            className="h-full w-full object-cover"
            loading={priority ? "eager" : "lazy"}
            decoding="async"
            fetchPriority={priority ? "high" : "auto"}
          />
        </picture>
      ) : (
        <Placeholder label={label} caption={caption} />
      )}
    </div>
  );
}

function Placeholder({ label, caption }: { label: string; caption?: string }) {
  return (
    <div className="grain absolute inset-0">
      {/* Caravanserai firelight bloom on near-black. */}
      <div className="absolute inset-0 bg-[radial-gradient(120%_120%_at_50%_120%,#3A1B12_0%,#121110_45%,#070605_100%)]" />
      <div className="ember-radial absolute inset-0 animate-ember-flicker" />
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
        <span className="flex h-11 w-11 items-center justify-center rounded-full border border-ember/40 bg-ember/10">
          <span className="h-2.5 w-2.5 rounded-full bg-ember shadow-[0_0_18px_4px_rgba(214,133,47,0.6)]" />
        </span>
        <p className="font-mono text-[11px] uppercase tracking-[0.3em] text-ember/90">{label}</p>
        {caption ? (
          <p className="max-w-sm font-mono text-[10px] leading-relaxed tracking-wider text-sand/70">
            {caption}
          </p>
        ) : null}
      </div>
    </div>
  );
}
