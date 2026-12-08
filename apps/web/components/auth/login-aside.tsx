// Right-hand visual panel of the login split: the Codex-rendered dithered caravanserai gate
// (public/login/aside.png) under a dark scrim that keeps the quote legible. The gradient base
// stays beneath the image as a graceful fallback if the asset is ever missing.

export function LoginAside() {
  return (
    <aside className="relative hidden overflow-hidden bg-night lg:block">
      {/* Fallback gradient (shows only if the image is absent) */}
      <div className="absolute inset-0 bg-gradient-to-br from-oxblood via-night to-night" />

      {/* The artwork — AVIF (~57KB) → WebP (~89KB) → PNG fallback, down from the 652KB png.
          Gradient above shows if every source 404s. */}
      <picture className="absolute inset-0">
        <source srcSet="/login/aside.avif" type="image/avif" />
        <source srcSet="/login/aside.webp" type="image/webp" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/login/aside.png"
          alt=""
          className="h-full w-full object-cover object-center"
          loading="lazy"
          decoding="async"
        />
      </picture>

      {/* Premium dark scrim — darkens lower-left for text, lets the ember focal breathe top-right */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-tr from-night via-night/40 to-transparent" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-night/90 via-transparent to-transparent" />
      <div className="grain absolute inset-0 opacity-50" />

      {/* Content — quote + signals anchored bottom-left */}
      <div className="relative z-10 flex h-full flex-col justify-end gap-10 p-12 xl:p-16">
        <figure className="max-w-md">
          <blockquote className="font-serif text-3xl leading-snug tracking-tight text-parchment text-balance xl:text-4xl [text-shadow:0_2px_24px_rgba(0,0,0,0.6)]">
            “The caravan never feared the desert. It feared a gate left unkept.”
          </blockquote>
          <figcaption className="mt-6 text-sm text-sand">
            Serai — the neutral control plane where every agent plugs in for memory, receipts,
            and approvals.
          </figcaption>
        </figure>

        <div className="flex items-center gap-6 text-xs uppercase tracking-[0.18em] text-sand/60">
          <span>Shared memory</span>
          <span className="h-3 w-px bg-parchment/15" />
          <span>Receipts</span>
          <span className="h-3 w-px bg-parchment/15" />
          <span>Approvals</span>
        </div>
      </div>
    </aside>
  );
}
