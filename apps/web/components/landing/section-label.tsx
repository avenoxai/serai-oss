import { cn } from "@/lib/utils";

/** Mono kicker with an ember tick — the operational label that heads each cold scroll section. */
export function SectionLabel({
  children,
  index,
  className
}: {
  children: React.ReactNode;
  index?: string;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center gap-3", className)}>
      <span className="h-1.5 w-1.5 rounded-full bg-ember shadow-[0_0_12px_2px_rgba(214,133,47,0.6)]" />
      {index ? <span className="font-mono text-[11px] tracking-[0.3em] text-ash">{index}</span> : null}
      <span className="font-mono text-[11px] uppercase tracking-[0.3em] text-sand">{children}</span>
    </div>
  );
}
