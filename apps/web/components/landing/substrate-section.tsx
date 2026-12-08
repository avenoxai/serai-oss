import { Reveal } from "./reveal";
import { SectionLabel } from "./section-label";
import { MaskReveal } from "./mask-reveal";
import { ScrollIgniteText } from "./scroll-ignite-text";
import { SpotlightCard } from "./spotlight-card";

const CONTRAST = [
  {
    state: "On the mission",
    tone: "ember" as const,
    points: ["Persistent memory", "Live telemetry", "A clear mandate", "Every action logged"],
    line: "Plans a planetary rover traverse."
  },
  {
    state: "In your stack",
    tone: "ash" as const,
    points: ["Wakes up blind", "No shared context", "No record of intent", "Repeats old mistakes"],
    line: "Fumbles centering a div in your repo."
  }
];

export function SubstrateSection() {
  return (
    <section id="substrate" className="relative border-t border-parchment/10 bg-night py-24 lg:py-32">
      <div className="mx-auto max-w-7xl px-6 lg:px-10">
        <Reveal>
          <SectionLabel index="01">The Problem</SectionLabel>
        </Reveal>

        <div className="mt-10 grid gap-16 lg:grid-cols-[1.1fr_0.9fr] lg:gap-20">
          <div>
            <MaskReveal
              as="h2"
              className="font-serif text-4xl leading-[1.08] tracking-tight text-parchment sm:text-5xl lg:text-6xl"
              lines={["Your agent isn’t dumb.", "It’s flying blind."]}
            />
            <Reveal delay={0.08}>
              <p className="mt-8 max-w-xl text-lg leading-relaxed text-sand">
                The same model that can reason through a planetary rover mission will fumble
                centering a div in your repo. Not because it got dumber — on the mission it had
                memory, telemetry, and a mandate. In your stack it has none of that. It wakes up
                blind, every time.
              </p>
            </Reveal>
            <ScrollIgniteText
              as="p"
              glow
              className="mt-10 border-l-2 border-ember pl-5 font-serif text-2xl italic leading-snug lg:text-3xl"
            >
              Same model. The substrate decides what it becomes.
            </ScrollIgniteText>
          </div>

          <div className="grid gap-4 self-center sm:grid-cols-2 lg:grid-cols-1 lg:gap-5">
            {CONTRAST.map((card, i) => (
              <Reveal key={card.state} delay={0.1 + i * 0.1}>
                <SpotlightCard className="rounded-2xl border border-parchment/10 bg-night-raised/60 p-6">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[11px] uppercase tracking-[0.25em] text-sand">
                      {card.state}
                    </span>
                    <span
                      className={
                        card.tone === "ember"
                          ? "h-2 w-2 rounded-full bg-ember shadow-[0_0_10px_2px_rgba(214,133,47,0.6)]"
                          : "h-2 w-2 rounded-full bg-ash"
                      }
                    />
                  </div>
                  <ul className="mt-5 space-y-2.5">
                    {card.points.map((p) => (
                      <li key={p} className="flex items-center gap-2.5 text-sm text-parchment/80">
                        <span
                          className={
                            card.tone === "ember"
                              ? "h-1 w-1 rounded-full bg-ember"
                              : "h-1 w-1 rounded-full bg-ash"
                          }
                        />
                        {p}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-6 border-t border-parchment/10 pt-4 text-sm leading-relaxed text-sand">
                    {card.line}
                  </p>
                </SpotlightCard>
              </Reveal>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
