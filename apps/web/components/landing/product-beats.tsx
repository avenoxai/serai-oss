import { type ReactNode } from "react";
import { DoorOpen, ScrollText, Boxes, Radio, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Reveal } from "./reveal";
import { SectionLabel } from "./section-label";
import { MaskReveal } from "./mask-reveal";
import { ScrollIgniteText } from "./scroll-ignite-text";
import { BeatMedia } from "./beat-media";

type Beat = {
  index: string;
  kicker: string;
  title: string;
  line: string;
  copy: string;
  points: string[];
  icon: LucideIcon;
  still: string;
  shot: string;
  shotCaption: string;
  /** Floating glass chip layered over the media — the real hub surface for this beat. */
  callout: ReactNode;
};

/** Frosted-glass callout, layered over a beat's cinematic still. Reads like a live hub surface. */
function GlassChip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "pointer-events-none max-w-xs rounded-xl border border-parchment/15 bg-night/80 px-3.5 py-3 shadow-[0_24px_60px_-24px_rgba(0,0,0,0.95)] backdrop-blur-md",
        className
      )}
    >
      {children}
    </div>
  );
}

const BEATS: Beat[] = [
  {
    index: "02",
    kicker: "Approvals",
    title: "The Gate",
    line: "Nothing crosses without the keeper.",
    copy: "Risky tool calls stop at the threshold. Serai holds the action, surfaces the intent, and waits for your blessing — so the autonomous swarm never makes a move you can't undo.",
    points: ["Risk-tiered gates", "Approve from anywhere", "Destructive calls held by default"],
    icon: DoorOpen,
    still: "/landing/gate.jpg",
    shot: "The Gate — approval at the threshold",
    shotCaption: "imagegen/Seedance — a heavy gate, an ember seal glowing, the keeper's hand. Resolves on approval.",
    callout: (
      <GlassChip>
        <div className="flex items-center gap-2">
          <span className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-ember opacity-70" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-ember" />
          </span>
          <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-ember">
            Awaiting your approval
          </span>
        </div>
        <p className="mt-2 font-mono text-[12px] text-parchment">github.push_branch</p>
        <div className="mt-2.5 flex items-center gap-2">
          <span className="rounded-md border border-ember/40 bg-ember/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-ember-soft">
            external
          </span>
          <span className="font-mono text-[10px] text-sand">held at the gate</span>
        </div>
      </GlassChip>
    )
  },
  {
    index: "03",
    kicker: "Receipts",
    title: "The Ledger",
    line: "Every passage, recorded.",
    copy: "Each agent action writes an immutable receipt before it runs — who, what, why, and what it touched. The full audit trail of your crossing, written as it happens.",
    points: ["Receipt-first execution", "Immutable audit trail", "Replayable history"],
    icon: ScrollText,
    still: "/landing/ledger.jpg",
    shot: "The Ledger — the receipt writes itself",
    shotCaption: "Seedance — a ledger page filling line by line in lamplight, mono glyphs settling into the grain.",
    callout: (
      <GlassChip className="font-mono text-[11px] leading-relaxed">
        <span className="text-ash">receipt · rcp_4f2a</span>
        <div className="mt-1.5 space-y-0.5">
          <div>
            <span className="text-sand">actor</span>{" "}
            <span className="text-ember-soft">{'"claude-code"'}</span>
          </div>
          <div>
            <span className="text-sand">action</span>{" "}
            <span className="text-ember-soft">{'"memory.write"'}</span>
          </div>
          <div>
            <span className="text-sand">status</span>{" "}
            <span className="text-ember-soft">{'"recorded"'}</span>
          </div>
        </div>
      </GlassChip>
    )
  },
  {
    index: "04",
    kicker: "Shared memory",
    title: "The Stores",
    line: "What one agent learns, all of them carry.",
    copy: "Memory, context, and business truth live in the hub, not trapped in one tool. Every caravan that arrives restocks from the same shelves — and leaves what it learned behind.",
    points: ["Workspace + project scope", "Cited recall", "One source of truth"],
    icon: Boxes,
    still: "/landing/stores.jpg",
    shot: "The Stores — the caravan restocks",
    shotCaption: "Seedance — lamplit storerooms, sacks and vessels, a caravan loading supplies before the next leg.",
    callout: (
      <GlassChip>
        <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-ember">
          Recalled
        </span>
        <p className="mt-2 text-[12px] leading-relaxed text-parchment">
          “Operator prefers short answers, decision first.”
        </p>
        <div className="mt-2.5 flex items-center gap-1.5 font-mono text-[10px] text-sand">
          <span className="h-1 w-1 rounded-full bg-ember" />
          ws_serai · cited
        </div>
      </GlassChip>
    )
  },
  {
    index: "05",
    kicker: "Mission control",
    title: "The Hub",
    line: "One keeper. Every caravan.",
    copy: "Claude Code, Codex, Hermes, and MCP clients today; Cursor is on the roadmap. Watch the crossing in real time, route the work, hold the line. The substrate that makes the swarm yours.",
    points: ["Agent-neutral by design", "Live war-room view", "Tool routing + policy"],
    icon: Radio,
    still: "/landing/hub.jpg",
    shot: "The Hub — pull back to the whole caravanserai",
    shotCaption: "Seedance — wide aerial, the caravanserai alight at night, many caravans, one keeper at the center.",
    callout: (
      <GlassChip className="w-[15rem]">
        <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-ember">
          War room · live
        </span>
        <ul className="mt-2.5 space-y-2">
          {[
            { name: "Claude Code", state: "shipping wire.ts", live: true },
            { name: "Codex", state: "idle", live: false },
            { name: "Hermes", state: "reading receipts", live: true }
          ].map((agent) => (
            <li key={agent.name} className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 text-[12px] text-parchment">
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    agent.live ? "bg-ember shadow-[0_0_8px_rgba(214,133,47,0.7)]" : "bg-ash"
                  )}
                />
                {agent.name}
              </span>
              <span className="font-mono text-[10px] text-sand">{agent.state}</span>
            </li>
          ))}
        </ul>
      </GlassChip>
    )
  }
];

export function ProductBeats() {
  return (
    <section id="beats" className="relative border-t border-parchment/10 bg-night">
      {BEATS.map((beat, i) => {
        const flip = i % 2 === 1;
        const Icon = beat.icon;
        return (
          <div
            key={beat.index}
            className="border-b border-parchment/5 py-24 last:border-b-0 lg:py-32"
          >
            <div className="mx-auto grid max-w-7xl items-center gap-12 px-6 lg:grid-cols-2 lg:gap-20 lg:px-10">
              <div className={cn("relative isolate order-1", flip && "lg:order-2")}>
                {/* Ghost numeral — the editorial section index, faint behind the content. */}
                <span
                  aria-hidden
                  className="pointer-events-none absolute -left-2 -top-12 -z-10 select-none font-serif text-[7rem] leading-none text-parchment/[0.05] sm:text-[9rem] lg:text-[12rem]"
                >
                  {beat.index}
                </span>
                <Reveal>
                  <SectionLabel index={beat.index}>{beat.kicker}</SectionLabel>
                </Reveal>
                <Reveal delay={0.06}>
                  <div className="mt-7 flex items-center gap-4">
                    <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-ember/30 bg-ember/10 text-ember">
                      <Icon className="h-5 w-5" />
                    </span>
                    <MaskReveal
                      as="h2"
                      className="font-serif text-4xl tracking-tight text-parchment lg:text-5xl"
                      lines={[beat.title]}
                    />
                  </div>
                </Reveal>
                <ScrollIgniteText
                  as="p"
                  className="mt-6 font-serif text-xl italic"
                  from="#6E4A2E"
                  via="#D6852F"
                  to="#E6A14E"
                >
                  {beat.line}
                </ScrollIgniteText>
                <Reveal delay={0.14}>
                  <p className="mt-5 max-w-lg text-lg leading-relaxed text-sand">{beat.copy}</p>
                </Reveal>
                <Reveal delay={0.18}>
                  <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-3">
                    {beat.points.map((p) => (
                      <li key={p} className="flex items-center gap-2 text-sm text-parchment/75">
                        <span className="h-1 w-1 rounded-full bg-ember" />
                        {p}
                      </li>
                    ))}
                  </ul>
                </Reveal>
              </div>

              <Reveal delay={0.1} className={cn("order-2", flip && "lg:order-1")}>
                <BeatMedia
                  still={beat.still}
                  label={beat.shot}
                  caption={beat.shotCaption}
                  callout={beat.callout}
                />
              </Reveal>
            </div>
          </div>
        );
      })}
    </section>
  );
}
