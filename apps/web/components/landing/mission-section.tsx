import { Reveal } from "./reveal";
import { VideoFrame } from "./video-frame";
import { MaskReveal } from "./mask-reveal";
import { ScrollIgniteText } from "./scroll-ignite-text";

export function MissionSection() {
  return (
    <section id="mission" className="relative isolate overflow-hidden border-t border-parchment/10">
      {/* Warm bookend — the register returns to firelight for the origin story. */}
      <div className="absolute inset-0 -z-10">
        <VideoFrame
          fill
          rounded={false}
          still="/landing/mission.jpg"
          label="Mission · The road at night"
          caption="Seedance — the Silk Road at dusk, a lone caravanserai glowing on the horizon, the only light for miles."
        />
        {/* Lighter scrim than the other sections — the lone caravanserai on the horizon
            IS the section; the copy floats over it instead of burying it in black. */}
        <div className="absolute inset-0 bg-night/55" />
        <div className="absolute inset-0 bg-gradient-to-b from-night via-night/25 to-night" />
      </div>

      <div className="mx-auto flex max-w-3xl flex-col items-center px-6 py-24 text-center lg:py-32">
        <MaskReveal
          as="h2"
          className="font-serif text-4xl leading-[1.05] tracking-tight text-parchment sm:text-5xl"
          lines={["Serai is a caravanserai."]}
        />
        <Reveal delay={0.08}>
          <p className="mx-auto mt-5 max-w-lg leading-relaxed text-sand text-pretty">
            The Silk Road waystation where caravans rested, restocked, and traded under a
            keeper&rsquo;s watch — the reason the crossing was possible at all.
          </p>
        </Reveal>
        <ScrollIgniteText
          glow
          className="mx-auto mt-8 max-w-2xl font-serif text-2xl italic leading-snug text-balance lg:text-[1.65rem]"
        >
          Today the road is AI. The caravans are your agents. Serai is the gate they pass through.
        </ScrollIgniteText>
      </div>
    </section>
  );
}
