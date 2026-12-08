import { cn } from "@/lib/utils";
import { getAgentLogoForSurface } from "@/lib/agent-logos";

const SURFACE_META: Record<string, { label: string; classes: string }> = {
  codex: { label: ">_", classes: "bg-zinc-900 text-zinc-100" },
  "claude-code": { label: "CC", classes: "bg-orange-100 text-orange-900 dark:bg-orange-950/60 dark:text-orange-200" },
  hermes: { label: "H", classes: "bg-violet-100 text-violet-900 dark:bg-violet-950/60 dark:text-violet-200" },
  flowly: { label: "F", classes: "bg-teal-100 text-teal-900 dark:bg-teal-950/60 dark:text-teal-200" },
  "chatgpt-desktop": { label: "GPT", classes: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200" },
  "claude-desktop": { label: "CD", classes: "bg-orange-100 text-orange-900 dark:bg-orange-950/60 dark:text-orange-200" },
  cursor: { label: "Cu", classes: "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200" },
  openclaw: { label: "OC", classes: "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200" },
  mcp: { label: "MCP", classes: "bg-blue-100 text-blue-900 dark:bg-blue-950/60 dark:text-blue-200" },
  cli: { label: "CLI", classes: "bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-200" },
  skill: { label: "S", classes: "bg-pink-100 text-pink-900 dark:bg-pink-950/60 dark:text-pink-200" },
  web: { label: "W", classes: "bg-cyan-100 text-cyan-900 dark:bg-cyan-950/60 dark:text-cyan-200" }
};

const SIZE_MAP = {
  sm: { box: "h-6 w-6 text-[10px]", image: "h-[18px] w-[18px]" },
  md: { box: "h-8 w-8 text-[11px]", image: "h-6 w-6" },
  lg: { box: "h-10 w-10 text-xs", image: "h-8 w-8" }
} as const;

export function AgentIcon({
  surface,
  size = "md",
  className
}: {
  surface: string;
  size?: keyof typeof SIZE_MAP;
  className?: string;
}) {
  const logo = getAgentLogoForSurface(surface);
  const sizeClass = SIZE_MAP[size];
  if (logo) {
    return (
      <span
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-white/10 bg-zinc-950",
          sizeClass.box,
          className
        )}
        role="img"
        aria-label={`${logo.name} logo`}
        title={logo.name}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={logo.squareIcon}
          alt=""
          aria-hidden
          className={cn("object-contain", sizeClass.image)}
        />
      </span>
    );
  }

  const meta = SURFACE_META[surface] ?? {
    label: (surface[0] ?? "?").toUpperCase(),
    classes: "bg-muted text-foreground"
  };
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md font-semibold",
        sizeClass.box,
        meta.classes,
        className
      )}
      role="img"
      aria-label={`${surface} agent`}
    >
      {meta.label}
    </div>
  );
}
