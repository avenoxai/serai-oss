import Link from "next/link";
import { HUB_HOME_URL } from "@/lib/nav";
import { InstallCta } from "./install-cta";
import { Reveal } from "./reveal";
import { MaskReveal } from "./mask-reveal";
import { Magnetic } from "./magnetic";
import { EmberField } from "./ember-field";

export function ClosingCta() {
  return (
    <section className="relative isolate overflow-hidden border-t border-parchment/10 bg-night-deep">
      <div className="ember-radial pointer-events-none absolute inset-0 animate-ember-flicker" />
      <EmberField className="absolute inset-0 opacity-80" />
      <div className="relative mx-auto max-w-4xl px-6 py-36 text-center lg:py-48">
        <MaskReveal
          as="h2"
          className="font-serif text-5xl leading-[1.05] tracking-tight text-parchment sm:text-6xl lg:text-7xl"
          lines={["Take the gate."]}
        />
        <Reveal delay={0.08}>
          <p className="mx-auto mt-7 max-w-xl text-lg leading-relaxed text-sand">
            Give your agents memory, receipts, and a keeper. Same models — many times the agent.
          </p>
        </Reveal>
        <Reveal delay={0.16}>
          <div className="mt-10 flex flex-wrap items-center justify-center gap-4">
            <Magnetic>
              <Link
                href={HUB_HOME_URL}
                className="group inline-flex items-center gap-2 rounded-full bg-ember px-7 py-3.5 text-sm font-medium text-night transition-all hover:bg-ember-soft"
              >
                Enter the Hub
                <span className="transition-transform duration-300 group-hover:translate-x-1">→</span>
              </Link>
            </Magnetic>
            <Magnetic>
              <a
                href="#substrate"
                className="inline-flex items-center gap-2 rounded-full border border-parchment/20 px-7 py-3.5 text-sm text-parchment transition-colors hover:border-parchment/50"
              >
                Read the case
              </a>
            </Magnetic>
          </div>
        </Reveal>
        <Reveal delay={0.24} className="mt-12">
          <InstallCta id="install-cta-closing" className="mx-auto max-w-xl text-left" />
        </Reveal>
      </div>
    </section>
  );
}
