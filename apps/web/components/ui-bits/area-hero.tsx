import Image from "next/image";
import { cn } from "@/lib/utils";

// Always-dark banner band. Illustrations are rendered on pure black and
// composited with `mix-blend-screen`, so they melt into the gradient in both
// themes without alpha masks.
export function AreaHero({
  title,
  tagline,
  illustration,
  eyebrow,
  actions,
  className
}: {
  title: string;
  tagline?: string;
  illustration: string;
  eyebrow?: string;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(
        "relative overflow-hidden rounded-xl border border-emerald-500/15 bg-gradient-to-br from-zinc-950 via-black to-emerald-950/80 shadow",
        className
      )}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute -right-16 -top-24 h-72 w-72 rounded-full bg-emerald-500/10 blur-3xl"
      />
      <div className="relative flex flex-col gap-4 px-6 py-6 sm:flex-row sm:items-center sm:justify-between sm:py-0">
        <div className="max-w-xl py-1 sm:py-8">
          {eyebrow && (
            <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.2em] text-emerald-400/80">
              {eyebrow}
            </p>
          )}
          <h1 className="font-serif text-3xl font-semibold tracking-tight text-zinc-50">
            {title}
          </h1>
          {tagline && <p className="mt-2 text-sm leading-6 text-zinc-400">{tagline}</p>}
          {actions && <div className="mt-4 flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
        <div className="relative hidden h-44 w-72 shrink-0 select-none sm:block md:h-52 md:w-80">
          <Image
            src={illustration}
            alt=""
            fill
            sizes="320px"
            className="object-contain mix-blend-screen"
            priority={false}
          />
        </div>
      </div>
    </section>
  );
}
