import { Reveal } from "./reveal";
import { SectionLabel } from "./section-label";
import { agentLogoLockups } from "@/lib/agent-logos";

/**
 * Slim proof strip directly under the hero. Renders each agent as a size-normalized
 * icon mark + the name in OUR typography (the raw lockup images carry inconsistent
 * weights and go soft when scaled — same reason the hero rotator uses icon + text).
 */
export function AgentsStrip() {
  return (
    <section
      id="agents"
      className="relative overflow-hidden border-t border-parchment/10 bg-night py-12 lg:py-14"
    >
      <div className="mx-auto max-w-7xl px-6 lg:px-10">
        <div className="flex flex-col items-center gap-3 text-center">
          <Reveal y={10}>
            <SectionLabel>The caravans</SectionLabel>
          </Reveal>
          <Reveal delay={0.06} y={10}>
            <p className="max-w-xl text-[15px] text-sand">
              Every agent worth running, on neutral ground — same hub, same gate, never
              one agent at the center.
            </p>
          </Reveal>
        </div>
      </div>

      <div className="group relative mt-9 flex w-full overflow-hidden mask-fade-x">
        <div className="flex shrink-0 animate-marquee items-center gap-16 pr-16 group-hover:[animation-play-state:paused]">
          {[...agentLogoLockups, ...agentLogoLockups].map((agent, i) => (
            <div
              key={`${agent.slug}-${i}`}
              className="flex shrink-0 items-center gap-2.5 opacity-60 transition-opacity duration-300 hover:opacity-100"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={agent.iconSmall}
                alt=""
                aria-hidden
                width={128}
                height={128}
                loading="lazy"
                decoding="async"
                className="h-6 w-6 shrink-0 object-contain"
              />
              <span className="whitespace-nowrap text-sm font-medium tracking-tight text-parchment">
                {agent.name}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
